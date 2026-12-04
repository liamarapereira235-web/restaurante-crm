// Escolhe como falar com o WhatsApp:
// - API oficial da Meta, se WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID estiverem preenchidos
// - senão, conexão por QR code (o número continua funcionando no celular)
const path = require('path');
const meta = require('./whatsapp-meta');
const qr = require('./whatsapp-qr');

const mode = () => (meta.configured() ? 'meta' : 'qr');
const jidOf = (c) => c.jid || `${c.phone}@s.whatsapp.net`;

function status() {
  if (mode() === 'meta') return { mode: 'meta', status: 'conectado' };
  return { mode: 'qr', ...qr.state };
}

async function sendText(contact, text) {
  return mode() === 'meta' ? meta.sendText(contact.phone, text) : qr.sendText(jidOf(contact), text);
}

// link = endereço público da foto (Meta baixa por ele); localPath = arquivo no servidor (QR envia direto)
async function sendImage(contact, link, localPath, caption) {
  return mode() === 'meta' ? meta.sendImage(contact.phone, link, caption) : qr.sendImage(jidOf(contact), localPath, caption);
}

async function sendTemplate(contact, name, language, params, imageLink) {
  if (mode() !== 'meta') throw new Error('Modelos só existem na API oficial da Meta');
  return meta.sendTemplate(contact.phone, name, language, params, imageLink);
}

function start(dataDir, onMessage) {
  if (mode() !== 'qr') return;
  qr.start(path.join(dataDir, 'whatsapp-sessao'), onMessage).catch((e) => console.error('Erro ao iniciar WhatsApp:', e.message));
}

const typing = (contact) => { if (mode() === 'qr') qr.typing(jidOf(contact)); };

async function postStatus(localPath, caption, contacts) {
  if (mode() !== 'qr') throw new Error('Status só funciona com a conexão por QR code');
  return qr.postStatus(localPath, caption, contacts.map((c) => `${c.phone}@s.whatsapp.net`));
}

async function deleteStatus(key, contacts) {
  if (mode() !== 'qr') throw new Error('Status só funciona com a conexão por QR code');
  return qr.deleteStatus(key, contacts.map((c) => `${c.phone}@s.whatsapp.net`));
}

module.exports = { deleteStatus, postStatus, typing, mode, status, sendText, sendImage, sendTemplate, start, logout: qr.logout, pairCode: qr.pairCode };
