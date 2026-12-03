require('dotenv').config();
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
  timers.set(contactId, setTimeout(() => runClara(contactId), 6000));
}
async function runClara(contactId) {
  timers.delete(contactId);
  if (busy.has(contactId)) return scheduleClara(contactId);
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contactId);
  if (!contact || !contact.ai_enabled || getSettings().ai_global !== '1') return;
  if (!process.env.ANTHROPIC_API_KEY) {
    addMessage(contactId, 'out', 'sistema', 'Clara desligada: falta colocar ANTHROPIC_API_KEY nas Variables do Railway.');
    return;
  }
  busy.add(contactId);
  try {
    const text = await clara.reply(contact);
    if (text) await sendToContact(contact, text, 'clara');
  } catch (e) {
    console.error('Erro na Clara:', e.message);
    addMessage(contactId, 'out', 'sistema', `Erro da IA: ${e.message}`);
  } finally {
    busy.delete(contactId);
  }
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

// ---------- API do painel ----------
const api = express.Router();
api.use(auth);
api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

api.get('/meta', (_req, res) => res.json({ stages: STAGES, whatsapp: wa.status(), ai: !!process.env.ANTHROPIC_API_KEY }));
api.get('/whatsapp', (_req, res) => res.json(wa.status()));
api.post('/whatsapp/logout', async (_req, res) => { await wa.logout(); res.json({ ok: true }); });

api.get('/conversations', (req, res) => {
  const q = `%${req.query.q || ''}%`;
  res.json(db.prepare(`SELECT c.*, (SELECT text FROM messages WHERE contact_id = c.id ORDER BY id DESC LIMIT 1) AS last_text
    FROM contacts c WHERE c.status = ? AND (c.name LIKE ? OR c.phone LIKE ?) AND c.last_message_at IS NOT NULL
    ORDER BY c.last_message_at DESC`).all(req.query.status || 'entrada', q, q));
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

api.patch('/conversations/:id', async (req, res) => {
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
  if (!contact) return res.sendStatus(404);
  const { status, ai_enabled, stage, name } = req.body;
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

// Simulador: testa a Clara sem WhatsApp
api.post('/simulate', (req, res) => {
  const { phone, name, text } = req.body;
  if (!phone || !text) return res.sendStatus(400);
  handleInbound(String(phone).replace(/\D/g, ''), name, text, null);
  res.json({ ok: true });
});

api.get('/pipeline', (_req, res) => {
  res.json(db.prepare(`SELECT c.id, c.name, c.phone, c.stage, c.ai_enabled, c.last_message_at,
    (SELECT total FROM orders WHERE contact_id = c.id ORDER BY id DESC LIMIT 1) AS total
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
  const { name, description, category, price, available } = req.body;
  db.prepare('UPDATE menu_items SET name = ?, description = ?, category = ?, price = ?, available = ? WHERE id = ?')
    .run(name, description || '', category || 'Espetos', Number(price) || 0, available ? 1 : 0, req.params.id);
  res.json({ ok: true });
});
api.delete('/menu/:id', (req, res) => { db.prepare('DELETE FROM menu_items WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
api.post('/menu/all', (req, res) => {
  db.prepare('UPDATE menu_items SET available = ?').run(req.body.available ? 1 : 0);
  res.json({ ok: true });
});
api.get('/menu/text', (_req, res) => res.json({ text: clara.menuText() }));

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

// Impressão de pedidos
const orderSql = `SELECT o.*, c.name, c.phone FROM orders o JOIN contacts c ON c.id = o.contact_id`;
api.get('/orders/to-print', (_req, res) => res.json(db.prepare(`${orderSql} WHERE o.printed = 0 ORDER BY o.id`).all()));
api.get('/orders/:id', (req, res) => res.json(db.prepare(`${orderSql} WHERE o.id = ?`).get(req.params.id) || null));
api.post('/orders/:id/printed', (req, res) => { db.prepare('UPDATE orders SET printed = 1 WHERE id = ?').run(req.params.id); res.json({ ok: true }); });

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

app.use('/api', api);

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Painel em http://localhost:${port}`);
  if (!process.env.ADMIN_PASSWORD) console.warn('Defina ADMIN_PASSWORD no arquivo .env para conseguir entrar.');
  console.log('WhatsApp:', wa.mode() === 'meta' ? 'API oficial da Meta' : 'QR code (abra o menu WhatsApp no painel)');
  wa.start(path.dirname(UPLOAD_DIR), (m) => {
    if (!m.fromMe) return handleInbound(m.phone, m.name, m.text, m.id, m.jid);
    // Alguém respondeu pelo celular: registra e pausa a Clara nessa conversa para não responder em dobro
    if (db.prepare('SELECT 1 FROM messages WHERE wa_id = ?').get(m.id)) return;
    const contact = upsertContact(m.phone, '', m.jid);
    addMessage(contact.id, 'out', 'atendente', m.text, m.id);
    if (contact.ai_enabled) {
      db.prepare('UPDATE contacts SET ai_enabled = 0 WHERE id = ?').run(contact.id);
      addMessage(contact.id, 'out', 'sistema', 'Resposta enviada pelo celular: Clara pausada nesta conversa.');
    }
  });
});
