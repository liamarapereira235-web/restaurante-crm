// Nunca deixar o sistema cair por um erro inesperado: registra e continua rodando
// No notebook: toda madrugada (3h30) desliga e o iniciar-clara.bat atualiza pelo GitHub e liga de novo
if (process.platform === 'win32' && require('fs').existsSync(require('path').join(__dirname, 'atualizar.ps1'))) {
  setInterval(() => {
    const h = new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
    if (h === '03:30') { console.log('Reiniciando para atualizar'); setTimeout(() => process.exit(0), 61000); }
  }, 60000);
}
process.on('unhandledRejection', (e) => console.error('Erro não tratado:', e?.message || e));
process.on('uncaughtException', (e) => console.error('Exceção não tratada:', e?.message || e));
require('dotenv').config();
// Chaves coladas com espaço/aspas quebram a IA
for (const k of ['ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'ADMIN_PASSWORD']) if (process.env[k]) process.env[k] = process.env[k].trim().replace(/^["']|["']$/g, '');
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { db, STAGES, getSettings, upsertContact, addMessage, UPLOAD_DIR } = require('./db');
const wa = require('./whatsapp');
const clara = require('./clara');

const app = express();
app.use(express.json({ limit: '15mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, 'public')));
// Fotos ficam públicas porque a Meta precisa baixar a imagem para entregar no WhatsApp
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '1h' }));

// ---------- Login ----------
const SECRET = process.env.SESSION_SECRET || 'dev-secret';
const TOKEN = crypto.createHmac('sha256', SECRET).update('admin:' + (process.env.ADMIN_PASSWORD || '')).digest('hex');

function auth(req, res, next) {
  const cookie = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('crm='));
  if (cookie && cookie.slice(4) === TOKEN) return next();
  res.status(401).json({ error: 'não autorizado' });
}

app.post('/api/login', (req, res) => {
  const ok = process.env.ADMIN_PASSWORD && req.body.password === process.env.ADMIN_PASSWORD;
  if (!ok) return res.status(401).json({ error: 'senha incorreta' });
  res.setHeader('Set-Cookie', `crm=${TOKEN}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`);
  res.json({ ok: true });
});
app.post('/api/logout', (_req, res) => {
  res.setHeader('Set-Cookie', 'crm=; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// ---------- Envio e IA ----------
async function sendToContact(contact, text, sender) {
  let waId = null, error = null;
  try { waId = await wa.sendText(contact, text); } catch (e) { error = e.message; }
  addMessage(contact.id, 'out', sender, text, waId);
  if (error) addMessage(contact.id, 'out', 'sistema', `Falha ao enviar: ${error}`);
  return !error;
}

// Espera o cliente terminar de digitar (várias mensagens seguidas) antes de responder
const timers = new Map();
const busy = new Set();
function scheduleClara(contactId) {
  clearTimeout(timers.get(contactId));
  timers.set(contactId, setTimeout(() => runClara(contactId), 1500)); // espera 1,5 s para juntar mensagens seguidas
}
async function runClara(contactId) {
  timers.delete(contactId);
  if (busy.has(contactId)) return scheduleClara(contactId);
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contactId);
  if (!contact || !contact.ai_enabled || getSettings().ai_global !== '1') return;
  if (!process.env.ANTHROPIC_API_KEY) {
    addMessage(contactId, 'out', 'sistema', 'Anni desligada: falta colocar ANTHROPIC_API_KEY nas Variables do Railway.');
    return;
  }
  busy.add(contactId);
  wa.typing(contact);
  try {
    let text;
    try { text = await clara.reply(contact); }
    catch (e) {
      // Falha momentânea da IA: tenta de novo uma vez antes de chamar um atendente
      console.error('Erro na Anni (tentando de novo):', e.message);
      await new Promise((r) => setTimeout(r, 4000));
      text = await clara.reply(contact);
    }
    if (text) await sendToContact(contact, text, 'clara');
    if (db.prepare('SELECT stage FROM contacts WHERE id = ?').get(contactId)?.stage === 'cancelamento') apagarCancelado(contactId);
  } catch (e) {
    console.error('Erro na Anni:', e.message);
    addMessage(contactId, 'out', 'sistema', `Erro da IA: ${e.message}`);
    db.prepare(`UPDATE contacts SET status = 'esperando', ai_enabled = 0, alert_at = datetime('now'), alert_msg = NULL WHERE id = ?`).run(contactId);
    await sendToContact(contact, 'Só um instante, já vou te atender! 😊', 'clara');
  } finally {
    busy.delete(contactId);
  }
}

// Cliente cancelou: apaga a conversa e o pedido do painel
function apagarCancelado(contactId) {
  const ped = db.prepare("SELECT id, printed, vias_ok FROM orders WHERE contact_id = ? AND created_at >= datetime('now', '-18 hours') ORDER BY id DESC LIMIT 1").get(contactId);
  if (ped) db.prepare('DELETE FROM orders WHERE id = ?').run(ped.id);
  db.prepare('DELETE FROM messages WHERE contact_id = ?').run(contactId);
  db.prepare("UPDATE contacts SET stage = 'em_atendimento', status = 'entrada', unread = 0, last_message_at = NULL, ai_enabled = 1 WHERE id = ?").run(contactId);
  // Se o pedido já tinha sido impresso, deixa um aviso para a cozinha não fazer
  if (ped && (ped.printed || ped.vias_ok)) addMessage(contactId, 'out', 'sistema', `❌ O cliente CANCELOU o pedido #${ped.id}, que já tinha sido impresso. Avise a cozinha!`);
}

function handleInbound(phone, name, text, waId, jid) {
  if (waId && db.prepare('SELECT 1 FROM messages WHERE wa_id = ?').get(waId)) return; // duplicada
  const contact = upsertContact(phone, name, jid);
  addMessage(contact.id, 'in', 'cliente', text, waId);
  if (/^\s*(sair|parar|stop)\s*$/i.test(text)) db.prepare('UPDATE contacts SET opt_out = 1 WHERE id = ?').run(contact.id);
  scheduleClara(contact.id);
}

// ---------- Webhook da Meta ----------
app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  if (process.env.WHATSAPP_APP_SECRET) {
    const sig = req.headers['x-hub-signature-256'] || '';
    const expected = 'sha256=' + crypto.createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(req.rawBody || '').digest('hex');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return res.sendStatus(401);
  }
  res.sendStatus(200);
  for (const entry of req.body.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
      for (const m of v.messages || []) {
        if (db.prepare('SELECT 1 FROM messages WHERE wa_id = ?').get(m.id)) continue; // duplicada
        let text;
        if (m.type === 'text') text = m.text.body;
        else if (m.type === 'button') text = m.button.text;
        else if (m.type === 'interactive') text = m.interactive.button_reply?.title || m.interactive.list_reply?.title;
        else if (m.type === 'location') text = `[localização] ${m.location.address || ''} https://maps.google.com/?q=${m.location.latitude},${m.location.longitude}`;
        else text = `[cliente enviou ${m.type}]`;
        handleInbound(m.from, names[m.from], text, m.id);
      }
    }
  }
});

// ---------- Impressão automática (programa no computador da impressora) ----------
let agentSeenAt = 0;
let printTestPending = false;
function printKey() {
  let k = getSettings().print_key;
  if (!k) {
    k = crypto.randomBytes(18).toString('hex');
    db.prepare("INSERT INTO settings (key, value) VALUES ('print_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k);
  }
  return k;
}
const brl = (v) => 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',');
function dataBR(sqlDate) {
  return new Date(sqlDate.replace(' ', 'T') + 'Z').toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function receiptText(o, s, via) {
  const L = '-'.repeat(32);
  return [
    via ? `*** ${via} ***` : null,
    (s.restaurant_name || '').toUpperCase(), `PEDIDO #${o.id}`, dataBR(o.created_at), L,
    `CLIENTE: ${o.name || '-'}`, `TEL: ${o.phone || '-'}`, `ENTREGA: ${o.address || '-'}`, L,
    String(o.items || '').replace(/R\$ (\d+)\.(\d{2})/g, 'R$ $1,$2'), L,
    `Taxa de entrega: ${o.delivery_fee ? brl(o.delivery_fee) : 'GRÁTIS'}`,
    `TOTAL: ${brl(o.total)}`, `PAGAMENTO: ${o.payment || '-'}`,
    o.notes ? `${L}\nOBS: ${o.notes}` : '', L, 'Obrigado!', '', '',
  ].filter((x) => x !== null).join('\n');
}
function printAuth(req, res, next) {
  const k = req.headers['x-print-key'];
  if (!k || k !== getSettings().print_key) return res.sendStatus(401);
  agentSeenAt = Date.now();
  next();
}
// Cada via sai UMA vez: entregue a um programa de impressão, fica reservada 3 min
// (evita cópias se houver 2 programas abertos ou se o "impresso" não chegar). Máx 2 tentativas.
const entregues = new Map(); // 'pedido-via' -> { at, n }
app.get('/print/queue', printAuth, (_req, res) => {
  const s = getSettings();
  // Pedido velho nunca volta a imprimir
  db.prepare("UPDATE orders SET printed = 1 WHERE printed = 0 AND created_at < datetime('now', '-12 hours')").run();
  const agora = Date.now();
  const list = db.prepare(`SELECT o.*, c.name, c.phone FROM orders o JOIN contacts c ON c.id = o.contact_id WHERE o.printed = 0 ORDER BY o.id LIMIT 5`).all()
    .flatMap((o) => [[1, 'VIA DO RESTAURANTE'], [2, 'VIA DO MOTOBOY']]
      .filter(([bit]) => !(o.vias_ok & bit)).map(([bit, via]) => ({ id: `${o.id}-${bit}`, o, bit, via })))
    .filter((x) => {
      const e = entregues.get(x.id);
      if (e && agora - e.at < 180000) return false;
      if (e && e.n >= 2) { db.prepare('UPDATE orders SET vias_ok = vias_ok | ? WHERE id = ?').run(x.bit, x.o.id); db.prepare('UPDATE orders SET printed = 1 WHERE id = ? AND vias_ok = 3').run(x.o.id); return false; }
      entregues.set(x.id, { at: agora, n: (e?.n || 0) + 1 });
      return true;
    })
    .map((x) => ({ id: x.id, text: receiptText(x.o, s, x.via) }));
  if (printTestPending) {
    list.unshift({ id: 'teste', text: receiptText({ id: 'TESTE', created_at: new Date().toISOString().slice(0, 19).replace('T', ' '), name: 'Cliente Teste', phone: '5551999999999',
      address: 'Rua Exemplo, 123 - Centro', items: '1x Picanha — R$ 99.90\n1x Maionese 400g — R$ 16.90', delivery_fee: 6, total: 122.8, payment: 'Pix', notes: 'IMPRESSÃO DE TESTE' }, s) });
  }
  res.json(list);
});
app.post('/print/done/:id', printAuth, (req, res) => {
  if (req.params.id === 'teste') printTestPending = false;
  else {
    const [id, bit] = req.params.id.split('-').map(Number);
    entregues.delete(`${id}-${bit || 1}`); if (!bit) entregues.delete(`${id}-2`);
    db.prepare('UPDATE orders SET vias_ok = vias_ok | ? WHERE id = ?').run(bit || 3, id);
    db.prepare('UPDATE orders SET printed = 1 WHERE id = ? AND vias_ok = 3').run(id);
  }
  res.json({ ok: true });
});

// ---------- API do painel ----------
const api = express.Router();
api.use(auth);
api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

api.get('/meta', (_req, res) => res.json({ stages: STAGES, whatsapp: wa.status(), ai: !!process.env.ANTHROPIC_API_KEY }));
api.get('/whatsapp', (_req, res) => res.json(wa.status()));
api.post('/whatsapp/pair', async (req, res) => {
  try { res.json({ code: await wa.pairCode(req.body.phone) }); } catch (e) { res.json({ error: e.message }); }
});
api.post('/whatsapp/logout', async (_req, res) => { await wa.logout(); res.json({ ok: true }); });

// Mudança para o computador do restaurante: o instalador baixa o banco e as imagens
// e depois pede para desligar a Anni e o WhatsApp daqui (para não responderem em dobro)
api.get('/migrate/db', (_req, res) => {
  const tmp = path.join(path.dirname(UPLOAD_DIR), `backup-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  res.download(tmp, 'data.db', () => fs.rmSync(tmp, { force: true }));
});
// No notebook o zip não vem junto
api.get('/instalador.zip', (_req, res) => {
  const f = path.join(__dirname, 'instalador-clara-pc.zip');
  if (fs.existsSync(f)) return res.download(f);
  res.type('html').send('<meta charset=utf-8><p style="font:18px sans-serif;padding:30px">O instalador novo não fica no computador. Peça o arquivo <b>instalador-clara-pc.zip</b> no Claude e baixe por lá. <a href="/">Voltar</a></p>');
});
api.get('/migrate/files', (_req, res) => res.json(fs.readdirSync(UPLOAD_DIR).filter((f) => fs.statSync(path.join(UPLOAD_DIR, f)).isFile())));
api.post('/migrate/finish', async (_req, res) => {
  db.prepare("UPDATE settings SET value = '0' WHERE key = 'ai_global'").run();
  res.json({ ok: true });
  try { await wa.logout(); } catch (e) { console.error('Erro ao desconectar WhatsApp:', e.message); }
  console.log('Sistema passou para o computador do restaurante: Anni e WhatsApp desligados aqui.');
});

api.get('/conversations', (req, res) => {
  const q = `%${req.query.q || ''}%`;
  res.json(db.prepare(`SELECT c.*, (SELECT text FROM messages WHERE contact_id = c.id ORDER BY id DESC LIMIT 1) AS last_text
    FROM contacts c WHERE (c.status = ? OR (? = 'entrada' AND c.status = 'esperando')) AND (c.name LIKE ? OR c.phone LIKE ?) AND c.last_message_at IS NOT NULL
    ORDER BY c.last_message_at DESC`).all(req.query.status || 'entrada', req.query.status || 'entrada', q, q));
});

api.get('/conversations/:id', (req, res) => {
  db.prepare('UPDATE contacts SET unread = 0 WHERE id = ?').run(req.params.id);
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
  if (!contact) return res.sendStatus(404);
  const messages = db.prepare('SELECT * FROM messages WHERE contact_id = ? ORDER BY id').all(contact.id);
  const orders = db.prepare('SELECT * FROM orders WHERE contact_id = ? ORDER BY id DESC LIMIT 5').all(contact.id);
  res.json({ contact, messages, orders });
});

api.post('/conversations/:id/send', async (req, res) => {
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
  if (!contact || !req.body.text?.trim()) return res.sendStatus(400);
  const ok = await sendToContact(contact, req.body.text.trim(), 'atendente');
  res.json({ ok });
});

// Clientes esperando uma pessoa (Anni transferiu / pediu atendente)
// Só toca para quem pediu nos últimos 20 min e ainda não foi respondido por ninguém
api.get('/alerts', (_req, res) => res.json(db.prepare("SELECT id, name, phone, alert_msg FROM contacts WHERE alert_at IS NOT NULL AND alert_at >= datetime('now', '-20 minutes') AND (ai_enabled = 0 OR alert_msg IS NOT NULL) AND last_message_at IS NOT NULL").all()));
// Abriu a conversa: o aviso de pedido corrigido foi visto
api.post('/alerts/:id/ack', (req, res) => { db.prepare('UPDATE contacts SET alert_at = NULL, alert_msg = NULL WHERE id = ? AND alert_msg IS NOT NULL').run(req.params.id); res.json({ ok: true }); });
api.patch('/conversations/:id', async (req, res) => {
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
  if (!contact) return res.sendStatus(404);
  const { status, ai_enabled, stage, name } = req.body;
  db.prepare('UPDATE contacts SET alert_at = NULL, alert_msg = NULL WHERE id = ?').run(contact.id); // qualquer ação na conversa para o alarme
  if (status) db.prepare('UPDATE contacts SET status = ? WHERE id = ?').run(status, contact.id);
  if (ai_enabled !== undefined) db.prepare('UPDATE contacts SET ai_enabled = ? WHERE id = ?').run(ai_enabled ? 1 : 0, contact.id);
  if (name !== undefined) db.prepare('UPDATE contacts SET name = ? WHERE id = ?').run(name, contact.id);
  if (stage && stage !== contact.stage) {
    db.prepare('UPDATE contacts SET stage = ? WHERE id = ?').run(stage, contact.id);
    const msg = getSettings()[`msg_${stage}`];
    if (msg) await sendToContact(contact, msg, 'sistema');
  }
  if (ai_enabled && contact.status !== 'finalizado') scheduleClara(contact.id);
  res.json({ ok: true });
});

// Simulador: testa a Anni sem WhatsApp
api.post('/simulate', (req, res) => {
  const { phone, name, text } = req.body;
  if (!phone || !text) return res.sendStatus(400);
  handleInbound(String(phone).replace(/\D/g, ''), name, text, null);
  res.json({ ok: true });
});

// Limpar conversas (todo dia às 4h de Brasília e pelo botão). Contatos e pedidos ficam guardados.
function limparMensagens() {
  db.exec(`DELETE FROM messages;
    UPDATE contacts SET last_message_at = NULL, unread = 0, status = 'entrada', stage = 'em_atendimento', ai_enabled = 1, alert_at = NULL, alert_msg = NULL;`);
  console.log('Conversas limpas');
}
api.post('/clear-messages', (_req, res) => { limparMensagens(); res.json({ ok: true }); });
function diaBrasilia() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { dia: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour) };
}
// Na primeira vez não apaga nada no meio do dia: só começa a limpar a partir da próxima madrugada
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('last_cleanup', ?)").run(diaBrasilia().dia);
setInterval(() => {
  const { dia, hora } = diaBrasilia();
  if (hora < 4 || getSettings().last_cleanup === dia) return;
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_cleanup', ?)").run(dia);
  limparMensagens();
}, 60000);
// Meia-noite (Brasília): religa todos os assados (o que acabou ontem volta a valer)
setInterval(() => {
  const dia = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  if (getSettings().assados_reset === dia) return;
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('assados_reset', ?)").run(dia);
  if (getSettings().assados_reset_inicio) db.prepare('UPDATE menu_items SET available = 1').run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('assados_reset_inicio', '1')").run();
}, 60000);
// Meia-noite (Brasília): tira a foto do cardápio do dia anterior
setInterval(() => {
  const s = getSettings();
  if (!s.menu_photo || !s.menu_photo_date) return;
  if (s.menu_photo_date === new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })) return;
  db.prepare("UPDATE settings SET value = '' WHERE key IN ('menu_photo', 'menu_photo_date', 'menu_photo_text', 'marmita_esgotados')").run();
  console.log('Cardápio do dia anterior removido');
}, 60000);

api.get('/pipeline', (_req, res) => {
  res.json(db.prepare(`SELECT c.id, c.name, c.phone, c.stage, c.ai_enabled, c.last_message_at,
    (SELECT total FROM orders WHERE contact_id = c.id ORDER BY id DESC LIMIT 1) AS total,
    (SELECT id FROM orders WHERE contact_id = c.id ORDER BY id DESC LIMIT 1) AS order_id
    FROM contacts c WHERE c.status <> 'finalizado' AND c.last_message_at IS NOT NULL ORDER BY c.last_message_at DESC`).all());
});

// Cardápio
api.get('/menu', (_req, res) => res.json(db.prepare('SELECT * FROM menu_items ORDER BY (SELECT MIN(id) FROM menu_items m2 WHERE m2.category = menu_items.category), id').all()));
api.post('/menu', (req, res) => {
  const { name, description = '', category = 'Espetos', price = 0, available = 1 } = req.body;
  if (!name) return res.sendStatus(400);
  db.prepare('INSERT INTO menu_items (name, description, category, price, available) VALUES (?, ?, ?, ?, ?)')
    .run(name, description, category, Number(price) || 0, available ? 1 : 0);
  res.json({ ok: true });
});
api.put('/menu/:id', (req, res) => {
  const { name, description, category, price, available, half_price } = req.body;
  db.prepare('UPDATE menu_items SET name = ?, description = ?, category = ?, price = ?, available = ?, half_price = ? WHERE id = ?')
    .run(name, description || '', category || 'Espetos', Number(price) || 0, available ? 1 : 0, Number(half_price) || null, req.params.id);
  res.json({ ok: true });
});
api.delete('/menu/:id', (req, res) => { db.prepare('DELETE FROM menu_items WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
api.post('/menu/all', (req, res) => {
  db.prepare('UPDATE menu_items SET available = ?').run(req.body.available ? 1 : 0);
  res.json({ ok: true });
});
api.get('/menu/text', (_req, res) => {
  const s = getSettings();
  const domingo = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })).getDay() === 0;
  const foto = clara.fotoDeHoje(s) && s.menu_photo_text?.trim();
  res.json({ text: foto ? s.menu_photo_text.trim() + (domingo && s.sunday_prices?.trim() ? `\n\nPREÇOS DE DOMINGO:\n${s.sunday_prices.trim()}` : !domingo && s.weekday_prices?.trim() ? `\n\nPREÇOS:\n${s.weekday_prices.trim()}` : '') : clara.menuText() });
});

// Upload de foto (enviada pelo navegador em base64)
api.post('/upload', (req, res) => {
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(req.body.data || '');
  if (!m) return res.status(400).json({ error: 'Envie uma imagem JPG ou PNG' });
  if (m[1] === 'webp') return res.status(400).json({ error: 'O WhatsApp não aceita WEBP. Use JPG ou PNG.' });
  const file = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${m[1] === 'jpeg' ? 'jpg' : 'png'}`;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Imagem maior que 5 MB' });
  fs.writeFileSync(path.join(UPLOAD_DIR, file), buf);
  res.json({ file, url: '/uploads/' + file });
});

// Foto do cardápio do dia
api.post('/menu-photo', (req, res) => {
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(req.body.data || '');
  if (!m) return res.status(400).json({ error: 'Envie uma foto JPG ou PNG' });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Foto maior que 5 MB' });
  const file = `cardapio-${Date.now()}.${m[1] === 'jpeg' ? 'jpg' : 'png'}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), buf);
  const old = getSettings().menu_photo;
  if (old && old !== file) fs.rmSync(path.join(UPLOAD_DIR, old), { force: true });
  const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  set.run('menu_photo', file);
  set.run('menu_photo_date', new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
  set.run('menu_photo_text', ''); set.run('marmita_esgotados', '');
  // A Anni lê a foto e transcreve os itens e preços
  // Responde na hora (a foto já está salva); a leitura e os status seguem em segundo plano
  set.run('menu_photo_reading', '1'); set.run('menu_photo_error', '');
  res.json({ ok: true, reading: true });
  const leitura = Promise.race([clara.lerFotoCardapio(file), new Promise((_, no) => setTimeout(() => no(new Error('demorou demais')), 90000))]);
  leitura.then((t) => { if (getSettings().menu_photo === file) set.run('menu_photo_text', t); })
    .catch((e) => { console.error('Erro ao ler foto do cardápio:', e.message); set.run('menu_photo_error', String(e.message).slice(0, 300)); })
    .finally(() => { set.run('menu_photo_reading', ''); try { const r = postarStatus(undefined, true); if (r.error) { console.log('Status:', r.error); statusLog.msg = '⚠️ Status não postado: ' + r.error; } } catch (e) { console.error('Erro status', e.message); } });
});
const extras = () => { try { return JSON.parse(getSettings().status_extras || '[]'); } catch { return []; } };
// Posta nos status: 1º foto do cardápio do dia, 2º texto de encomendas, depois as imagens fixas (fidelidade)
let statusLog = { running: false, msg: '' };
// Posta nos status: 1º cardápio do dia, 2º texto de encomendas, 3º imagens fixas. Roda em segundo plano.
// Quem recebe os status: clientes do CRM + todos os contatos do WhatsApp do celular (menos quem pediu para sair)
function statusContatos() {
  const sai = new Set(db.prepare('SELECT phone FROM contacts WHERE opt_out = 1').all().map((c) => c.phone));
  const crm = db.prepare('SELECT phone FROM contacts WHERE opt_out = 0').all().map((c) => c.phone);
  // Clientes do CRM primeiro; no máximo 1500 para o WhatsApp não travar o envio
  return [...new Set([...crm, ...wa.contatosCelular()])].filter((p) => /^\d{10,15}$/.test(p) && !sai.has(p)).slice(0, 1500);
}
function postarStatus(caption, force) {
  const s = getSettings();
  if (!s.menu_photo) return { error: 'Coloque a foto do cardápio primeiro' };
  if (wa.status().status !== 'conectado') return { error: 'WhatsApp desconectado. Conecte no menu WhatsApp.' };
  if (statusLog.running) return { error: 'Já está postando, aguarde.' };
  // Evita postar o mesmo cardápio duas vezes sem querer
  if (!force && s.status_last_photo === s.menu_photo && Date.now() - Number(s.status_last_at || 0) < 6 * 3600e3)
    return { confirm: 'Este cardápio já foi postado nos status hoje. Postar de novo?' };
  const up = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  up.run('status_last_photo', s.menu_photo); up.run('status_last_at', String(Date.now()));
  // Status precisa do número de telefone de cada contato (não do identificador interno)
  const contacts = statusContatos();
  const fila = [[path.join(UPLOAD_DIR, s.menu_photo), String(caption ?? s.status_caption ?? ''), 'cardápio']];
  if (s.status_text?.trim()) fila.push([null, s.status_text.trim(), 'texto de encomendas']);
  for (const f of extras()) if (fs.existsSync(path.join(UPLOAD_DIR, f))) fila.push([path.join(UPLOAD_DIR, f), '', f.replace(/^status-|\.\w+$/g, '')]);
  statusLog = { running: true, msg: `Postando 0 de ${fila.length}...` };
  (async () => {
    const erros = []; let ok = 0;
    for (const [file, cap, nome] of fila) {
      try {
        // Se a lista grande (contatos do celular) falhar, tenta só com os clientes do CRM
        const tenta = (lista) => Promise.race([wa.postStatus(file, cap, lista), new Promise((_, no) => setTimeout(() => no(new Error('WhatsApp demorou para responder')), 120000))]);
        let key;
        try { key = await tenta(contacts); }
        catch (e1) { console.error('Status com todos falhou, tentando só clientes:', e1.message); key = await tenta(db.prepare('SELECT phone FROM contacts WHERE opt_out = 0').all().map((c) => c.phone)); }
        ok++;
        // Guarda o identificador para poder apagar depois
        if (key) { const ks = statusKeys(); ks.push({ key, at: Date.now() }); saveStatusKeys(ks); }
      }
      catch (e) { erros.push(`${nome}: ${e.message}`); console.error('Erro ao postar status', nome, e); }
      statusLog.msg = `Postando ${ok + erros.length} de ${fila.length}...`;
      await new Promise((r) => setTimeout(r, 2500));
    }
    statusLog = { running: false, msg: `${new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })}: ${ok} de ${fila.length} postados para ${contacts.length} contatos${erros.length ? '. Erros: ' + erros.join(' | ') : ' ✔'}` };
    console.log('Status:', statusLog.msg);
  })();
  return { ok: true, total: contacts.length, itens: fila.length };
}
function statusKeys() { try { return JSON.parse(getSettings().status_keys || '[]').filter((k) => Date.now() - k.at < 26 * 3600e3); } catch { return []; } }
function saveStatusKeys(ks) { db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('status_keys', ?)").run(JSON.stringify(ks)); }
api.post('/status/post', (_req, res) => {
  const r = postarStatus(undefined, true);
  if (r.error) statusLog.msg = '⚠️ ' + r.error;
  res.json(r);
});
api.post('/status/clear', async (_req, res) => {
  if (wa.status().status !== 'conectado') return res.json({ error: 'WhatsApp desconectado.' });
  const ks = statusKeys();
  const contacts = statusContatos();
  let ok = 0; const falhas = [];
  for (const k of ks) {
    try { await wa.deleteStatus(k.key, contacts); ok++; } catch (e) { falhas.push(k); console.error('Erro ao apagar status', e.message); }
    await new Promise((r) => setTimeout(r, 800));
  }
  saveStatusKeys(falhas);
  db.prepare("UPDATE settings SET value = '0' WHERE key = 'status_last_at'").run();
  res.json({ ok: true, apagados: ok, falhas: falhas.length });
});
api.post('/menu-photo/status', (req, res) => res.json(postarStatus(req.body.caption, req.body.force)));
api.get('/menu-photo/status', (_req, res) => res.json(statusLog));
api.get('/status-extras', (_req, res) => res.json({ files: extras(), text: getSettings().status_text || '' }));
api.post('/status-extras', (req, res) => {
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(req.body.data || '');
  if (!m) return res.status(400).json({ error: 'Envie uma foto JPG ou PNG' });
  const file = `status-${Date.now()}.${m[1] === 'jpeg' ? 'jpg' : 'png'}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), Buffer.from(m[2], 'base64'));
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('status_extras', ?)").run(JSON.stringify([...extras(), file]));
  res.json({ ok: true });
});
api.delete('/status-extras/:file', (req, res) => {
  const f = path.basename(req.params.file);
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('status_extras', ?)").run(JSON.stringify(extras().filter((x) => x !== f)));
  fs.rmSync(path.join(UPLOAD_DIR, f), { force: true });
  res.json({ ok: true });
});
api.put('/menu-esgotados', (req, res) => { db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('marmita_esgotados', ?)").run(JSON.stringify((req.body.list || []).map(String))); res.json({ ok: true }); });
api.put('/menu-photo-text', (req, res) => { db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('menu_photo_text', ?)").run(String(req.body.text || '')); res.json({ ok: true }); });
api.delete('/menu-photo', (_req, res) => {
  db.prepare("UPDATE settings SET value = '' WHERE key IN ('menu_photo', 'menu_photo_date', 'menu_photo_text', 'marmita_esgotados')").run();
  // Também tira das imagens do status as que foram adicionadas hoje (ex.: cópia do cardápio)
  const dia = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const hoje = dia(Date.now());
  const tirar = extras().filter((f) => { const m = /^status-(\d{13})\./.exec(f); return m && dia(+m[1]) === hoje; });
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('status_extras', ?)").run(JSON.stringify(extras().filter((f) => !tirar.includes(f))));
  for (const f of tirar) fs.rmSync(path.join(UPLOAD_DIR, f), { force: true });
  res.json({ ok: true });
});
api.get('/menu-photo', (_req, res) => { const s = getSettings(); res.json({ url: s.menu_photo ? '/uploads/' + s.menu_photo : null, date: s.menu_photo_date || '', today: clara.fotoDeHoje(s), text: s.menu_photo_text || '', reading: s.menu_photo_reading === '1', readError: s.menu_photo_error || '', esgotados: (() => { try { return JSON.parse(s.marmita_esgotados || '[]'); } catch { return []; } })() }); });

// Impressão de pedidos
const orderSql = `SELECT o.*, c.name, c.phone FROM orders o JOIN contacts c ON c.id = o.contact_id`;
api.get('/orders/to-print', (_req, res) => res.json(db.prepare(`${orderSql} WHERE o.printed = 0 ORDER BY o.id`).all()));
api.get('/orders/:id', (req, res) => res.json(db.prepare(`${orderSql} WHERE o.id = ?`).get(req.params.id) || null));
api.post('/orders/:id/printed', (req, res) => { db.prepare('UPDATE orders SET printed = 1 WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
api.post('/orders/:id/reprint', (req, res) => { entregues.delete(`${req.params.id}-1`); entregues.delete(`${req.params.id}-2`); db.prepare('UPDATE orders SET printed = 0, vias_ok = 0 WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
api.post('/print-test', (_req, res) => { printTestPending = true; res.json({ ok: true, agentOnline: Date.now() - agentSeenAt < 30000 }); });
api.get('/print-status', (_req, res) => res.json({ agentOnline: Date.now() - agentSeenAt < 30000 }));

// Baixa o programa de impressão (.bat) já com o endereço e a chave do sistema
api.get('/print-agent.bat', (req, res) => {
  const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
  const ps = fs.readFileSync(path.join(__dirname, 'print-agent.ps1'), 'utf8').replace('__URL__', base).replace('__KEY__', printKey());
  const b64 = Buffer.from(ps, 'utf16le').toString('base64');
  const bat = `@echo off\r\ntitle Impressora de Pedidos - NAO FECHE ESTA JANELA\r\nset SELF=%~f0\r\npowershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${b64}\r\npause\r\n`;
  res.set('Content-Type', 'application/octet-stream');
  res.set('Content-Disposition', 'attachment; filename="impressora-pedidos.bat"');
  res.send(bat);
});

// Contatos e pedidos
api.get('/contacts', (_req, res) => res.json(db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM orders WHERE contact_id = c.id) AS orders
  FROM contacts c ORDER BY c.last_message_at DESC`).all()));
api.get('/orders', (_req, res) => res.json(db.prepare(`SELECT o.*, c.name, c.phone FROM orders o JOIN contacts c ON c.id = o.contact_id
  ORDER BY o.id DESC LIMIT 200`).all()));

// Disparo em massa
api.post('/broadcast', async (req, res) => {
  const { mode, text, template, language, use_name, only_recent, image } = req.body;
  const imageLink = image ? clara.publicUrl('/uploads/' + image) : null;
  const imagePath = image ? path.join(UPLOAD_DIR, path.basename(image)) : null;
  const viaQr = wa.mode() === 'qr';
  if (viaQr && mode !== 'text') return res.status(400).json({ error: 'Modelos só funcionam na API oficial. Use texto livre.' });
  if (viaQr && wa.status().status !== 'conectado') return res.status(400).json({ error: 'WhatsApp desconectado. Leia o QR code no menu WhatsApp.' });
  let contacts = db.prepare('SELECT * FROM contacts WHERE opt_out = 0').all();
  if (!viaQr && (mode === 'text' || only_recent)) {
    // Mensagem livre só é permitida pela Meta para quem falou com você nas últimas 24h
    contacts = contacts.filter((c) => c.last_inbound_at && Date.now() - Date.parse(c.last_inbound_at + 'Z') < 24 * 3600e3);
  }
  const info = db.prepare('INSERT INTO broadcasts (mode, content, total, image) VALUES (?, ?, ?, ?)')
    .run(mode, mode === 'text' ? text : template, contacts.length, image || null);
  const bid = info.lastInsertRowid;
  res.json({ ok: true, total: contacts.length, id: Number(bid) });

  for (const c of contacts) {
    try {
      const firstName = (c.name || 'cliente').split(' ')[0];
      if (mode === 'text') {
        const body = (text || '').replaceAll('{nome}', firstName);
        const id = image ? await wa.sendImage(c, imageLink, imagePath, body) : await wa.sendText(c, body);
        addMessage(c.id, 'out', 'atendente', (imageLink ? '[📷 foto] ' : '') + body, id);
      } else {
        const id = await wa.sendTemplate(c, template, language, use_name ? [firstName] : [], imageLink);
        addMessage(c.id, 'out', 'sistema', `[disparo do modelo "${template}"]`, id);
      }
      db.prepare('UPDATE broadcasts SET sent = sent + 1 WHERE id = ?').run(bid);
    } catch (e) {
      console.error('Disparo falhou para', c.phone, e.message);
      db.prepare('UPDATE broadcasts SET failed = failed + 1 WHERE id = ?').run(bid);
    }
    // Pelo QR code, envia devagar (10 a 25 s entre mensagens) para diminuir o risco de bloqueio
    await new Promise((r) => setTimeout(r, viaQr ? 10000 + Math.random() * 15000 : 300));
  }
});
api.get('/broadcasts', (_req, res) => res.json(db.prepare('SELECT * FROM broadcasts ORDER BY id DESC LIMIT 30').all()));

// Configurações
api.get('/settings', (_req, res) => res.json(getSettings()));
api.put('/settings', (req, res) => {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(req.body)) up.run(k, String(v));
  res.json({ ok: true });
});

// Download público do instalador (não tem senha nem dados dentro)
app.get('/baixar-instalador', (_req, res) => {
  const f = path.join(__dirname, 'instalador-clara-pc.zip');
  if (fs.existsSync(f)) return res.download(f); res.sendStatus(404);
});
app.use('/api', api);

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Painel em http://localhost:${port}`);
  if (!process.env.ADMIN_PASSWORD) console.warn('Defina ADMIN_PASSWORD no arquivo .env para conseguir entrar.');
  console.log('WhatsApp:', wa.mode() === 'meta' ? 'API oficial da Meta' : 'QR code (abra o menu WhatsApp no painel)');
  wa.start(path.dirname(UPLOAD_DIR), (m) => {
    if (m.nameUpdate) return db.prepare("UPDATE contacts SET name = ? WHERE phone = ? AND (name IS NULL OR name = '')").run(m.name, m.phone);
    if (!m.fromMe) return handleInbound(m.phone, m.name, m.text, m.id, m.jid);
    // Alguém respondeu pelo celular: registra e pausa a Anni nessa conversa para não responder em dobro
    if (db.prepare('SELECT 1 FROM messages WHERE wa_id = ?').get(m.id)) return;
    const contact = upsertContact(m.phone, '', m.jid);
    // Resposta saindo do celular poucos segundos depois do cliente = resposta automática do
    // WhatsApp Business (saudação / IA do app), não uma pessoa: registra mas NÃO pausa a Anni
    const ult = db.prepare("SELECT (julianday('now') - julianday(created_at)) * 86400 AS seg FROM messages WHERE contact_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1").get(contact.id);
    const automatica = ult && ult.seg < 30;
    addMessage(contact.id, 'out', automatica ? 'sistema' : 'atendente', automatica ? `[resposta automática do celular] ${m.text}` : m.text, m.id);
    if (automatica) return console.warn('Resposta automática do WhatsApp Business detectada — desligue-a no celular');
    if (contact.ai_enabled && getSettings().pause_on_phone === '1') {
      db.prepare('UPDATE contacts SET ai_enabled = 0 WHERE id = ?').run(contact.id);
      addMessage(contact.id, 'out', 'sistema', 'Resposta enviada pelo celular: Anni pausada nesta conversa.');
    }
  });
});
