const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const fs = require('fs');
const DB_FILE = process.env.DB_PATH || path.join(__dirname, 'data.db');
const UPLOAD_DIR = path.join(path.dirname(DB_FILE), 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT UNIQUE NOT NULL,
  name TEXT DEFAULT '',
  status TEXT DEFAULT 'entrada',          -- entrada | esperando | finalizado
  stage TEXT DEFAULT 'em_atendimento',
  ai_enabled INTEGER DEFAULT 1,
  unread INTEGER DEFAULT 0,
  opt_out INTEGER DEFAULT 0,
  last_message_at TEXT,
  last_inbound_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL,
  direction TEXT NOT NULL,                -- in | out
  sender TEXT NOT NULL,                   -- cliente | clara | atendente | sistema
  text TEXT NOT NULL,
  wa_id TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_msg_contact ON messages(contact_id, id);
CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  category TEXT DEFAULT 'Pratos',
  price REAL DEFAULT 0,
  available INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL,
  items TEXT NOT NULL,
  total REAL DEFAULT 0,
  address TEXT DEFAULT '',
  payment TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT, content TEXT, total INTEGER, sent INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
`);

const STAGES = [
  ['em_atendimento', 'Em atendimento'],
  ['dados_coletados', 'Dados coletados'],
  ['preparando', 'Pedido sendo preparado'],
  ['saiu_entrega', 'Pedido saiu para entrega'],
  ['entregue', 'Entregue'],
  ['cancelamento', 'Cliente deseja cancelar'],
];

// Migrações simples
try { db.exec('ALTER TABLE orders ADD COLUMN printed INTEGER DEFAULT 0'); db.exec('UPDATE orders SET printed = 1'); } catch {}
try { db.exec('ALTER TABLE orders ADD COLUMN delivery_fee REAL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE broadcasts ADD COLUMN image TEXT'); } catch {}
try { db.exec('ALTER TABLE contacts ADD COLUMN jid TEXT'); } catch {}
try { db.exec('ALTER TABLE menu_items ADD COLUMN half_price REAL'); } catch {}
try { db.exec('ALTER TABLE contacts ADD COLUMN alert_at TEXT'); } catch {}
try { db.exec('ALTER TABLE contacts ADD COLUMN alert_msg TEXT'); } catch {} // aviso para a equipe sem pausar a Anni (ex: pedido corrigido) // hora em que o cliente passou a esperar uma pessoa // preço do meio espeto
try { db.exec('ALTER TABLE orders ADD COLUMN vias_ok INTEGER DEFAULT 0'); } catch {} // 1 = via restaurante, 2 = via motoboy

const DEFAULT_SETTINGS = {
  menu_photo: '',
  menu_caption: 'Cardápio de hoje 😋 É só responder aqui para pedir!',
  restaurant_name: 'Meu Restaurante',
  hours: 'Segunda a sábado, das 11h às 14h',
  delivery_fee: '5',
  // Taxa de entrega por dia da semana (0 = domingo ... 6 = sábado)
  fee_0: '12', fee_1: '0', fee_2: '0', fee_3: '0', fee_4: '0', fee_5: '0', fee_6: '6',
  payment_methods: 'Pix, dinheiro, cartão na entrega',
  pix_key: '',
  instagram: '',
  status_caption: 'Cardápio de hoje 😋 Peça pelo WhatsApp!',
  status_text: 'Já estamos aceitando encomendas! 📲 Faça a sua pelo WhatsApp.',
  weekday_prices: '- Marmita c/1 carne: R$ 22,90\n- Marmita c/2 carnes: R$ 27,90\n- Almoço (buffet livre) c/1 carne: R$ 24,90\n- Almoço (buffet livre) c/2 carnes: R$ 29,90\n- Buffet livre com carne à vontade (segunda a sexta): R$ 38,90\n- Sábado: buffet livre com churrasco: R$ 36,90 por pessoa\n- Buffet por kg: R$ 82,90',
  sunday_prices: '- Marmita c/1 carne: R$ 25,90\n- Marmita c/2 carnes: R$ 30,90\n- Almoço c/1 carne: R$ 27,90\n- Almoço c/2 carnes: R$ 32,90\n- Buffet livre com churrasco: R$ 36,90 por pessoa',
  pause_on_phone: '0',
  delivery_area: '',
  extra_instructions: '',
  ai_global: '1',
  delivery_start: '11',
  close_hour: '', // depois desta hora a cozinha fecha (vazio = usa o fim do horário de funcionamento) // hora em que as entregas começam; antes disso é encomenda
  msg_preparando: 'Seu pedido já está sendo preparado! 🍽️',
  msg_saiu_entrega: 'Seu pedido saiu para entrega! 🛵 Logo chega aí.',
  msg_entregue: '',
};
const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);

// Cadastra o cardápio inicial uma única vez (não duplica itens que já existem com o mesmo nome)
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'seed_menu_v1'").get()) {
  const exists = db.prepare('SELECT 1 FROM menu_items WHERE lower(name) = lower(?)');
  const add = db.prepare('INSERT INTO menu_items (category, name, price, description, available) VALUES (?, ?, ?, ?, 1)');
  for (const [cat, name, price, desc] of require('./seed-menu')) if (!exists.get(name)) add.run(cat, name, price, desc);
  db.prepare("INSERT INTO settings (key, value) VALUES ('seed_menu_v1', '1')").run();
}

// Imagens fixas dos status (cartões fidelidade): copiadas uma vez para a pasta de fotos
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'seed_status_v1'").get()) {
  const dir = path.join(__dirname, 'status-padrao');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort() : [];
  for (const f of files) fs.copyFileSync(path.join(dir, f), path.join(UPLOAD_DIR, 'status-' + f));
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('status_extras', ?)").run(JSON.stringify(files.map((f) => 'status-' + f)));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seed_status_v1', '1')").run();
}

// v2: imagem de preços de fim de semana (vai na frente dos cartões fidelidade)
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'seed_status_v2'").get()) {
  const src = path.join(__dirname, 'status-padrao', 'precos-fim-de-semana.jpg');
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(UPLOAD_DIR, 'status-precos-fim-de-semana.jpg'));
    let list = []; try { list = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'status_extras'").get()?.value || '[]'); } catch {}
    list = ['status-precos-fim-de-semana.jpg', ...list.filter((f) => f !== 'status-precos-fim-de-semana.jpg')];
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('status_extras', ?)").run(JSON.stringify(list));
  }
  db.prepare("INSERT INTO settings (key, value) VALUES ('seed_status_v2', '1')").run();
}

// v5: versão da imagem de preços (igual ao cartaz)
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'seed_status_v5'").get()) {
  const src = path.join(__dirname, 'status-padrao', 'precos-fim-de-semana.jpg');
  const dst = path.join(UPLOAD_DIR, 'status-precos-fim-de-semana.jpg');
  if (fs.existsSync(src) && fs.existsSync(dst)) fs.copyFileSync(src, dst);
  db.prepare("INSERT INTO settings (key, value) VALUES ('seed_status_v5', '1')").run();
}

// Preços conforme as placas do restaurante
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'seed_prices_v2'").get()) {
  const up = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  up.run('weekday_prices', '- Marmita c/1 carne: R$ 22,90\n- Marmita c/2 carnes: R$ 27,90\n- Almoço (buffet livre) c/1 carne: R$ 24,90\n- Almoço (buffet livre) c/2 carnes: R$ 29,90\n- Buffet livre com carne à vontade (segunda a sexta): R$ 38,90\n- Sábado: buffet livre com churrasco: R$ 36,90 por pessoa\n- Buffet por kg: R$ 82,90');
  up.run('sunday_prices', '- Marmita c/1 carne: R$ 25,90\n- Marmita c/2 carnes: R$ 30,90\n- Almoço c/1 carne: R$ 27,90\n- Almoço c/2 carnes: R$ 32,90\n- Buffet livre com churrasco: R$ 36,90 por pessoa');
  up.run('seed_prices_v2', '1');
}

// Preços dos assados conforme a placa da churrasqueira
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'seed_assados_v2'").get()) {
  const up = db.prepare('UPDATE menu_items SET price = ?, half_price = ? WHERE lower(name) = lower(?)');
  for (const [n, p, h] of [
    ['Vazio', 72.9, 37.9], ['Maminha', 75.9, 39.9], ['Alcatra', 75.9, 39.9], ['Entrecôt', 75.9, 39.9],
    ['Picanha', 99.9, 52.9], ['Cordeiro', 54.9, 27.9], ['Costela bovina desossada', 59.9, 29.9],
    ['Costela suína', 44.9, 22.9], ['Lombo suíno', 39.9, 22.9], ['Coração', 27.9, null],
    ['½ frango assado com porção de polenta', 29.9, null], ['Queijo coalho', 5.9, null],
  ]) up.run(p, h, n);
  db.prepare("UPDATE menu_items SET description = 'espeto' WHERE name = 'Coração'").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('seed_assados_v2', '1')").run();
}
// Filé com bacon é vendido por unidade (não tem meio espeto)
db.prepare("UPDATE menu_items SET category = 'Por unidade', description = 'unidade' WHERE name = 'Filé com bacon' AND category = 'Espetos'").run();

// Remove o horário da Anni (ela volta a atender 24h)
db.prepare("DELETE FROM settings WHERE key IN ('ai_start', 'ai_end')").run();

function getSettings() {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}

function upsertContact(phone, name, jid) {
  db.prepare('INSERT OR IGNORE INTO contacts (phone, name) VALUES (?, ?)').run(phone, name || '');
  const c = db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone);
  if (name && !c.name) db.prepare('UPDATE contacts SET name = ? WHERE id = ?').run(name, c.id);
  if (jid && jid !== c.jid) db.prepare('UPDATE contacts SET jid = ? WHERE id = ?').run(jid, c.id);
  return db.prepare('SELECT * FROM contacts WHERE id = ?').get(c.id);
}

function addMessage(contactId, direction, sender, text, waId = null) {
  db.prepare('INSERT INTO messages (contact_id, direction, sender, text, wa_id) VALUES (?, ?, ?, ?, ?)')
    .run(contactId, direction, sender, text, waId);
  if (sender === 'atendente') db.prepare('UPDATE contacts SET alert_at = NULL, alert_msg = NULL WHERE id = ?').run(contactId); // alguém respondeu: para o alarme
  if (direction === 'in') {
    db.prepare(`UPDATE contacts SET last_message_at = datetime('now'), last_inbound_at = datetime('now'),
      unread = unread + 1, status = CASE WHEN status = 'finalizado' THEN 'entrada' ELSE status END WHERE id = ?`).run(contactId);
  } else {
    db.prepare(`UPDATE contacts SET last_message_at = datetime('now') WHERE id = ?`).run(contactId);
  }
}

module.exports = { UPLOAD_DIR, db, STAGES, getSettings, upsertContact, addMessage };
