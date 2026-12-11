// WhatsApp pelo QR code (como o WhatsApp Web), usando a biblioteca Baileys.
// Não é a API oficial: o número continua funcionando no celular, sem custo da Meta.
const fs = require('fs');
const QRCode = require('qrcode');
const pino = require('pino');
const { transcribe } = require('./transcribe');

const state = { status: 'iniciando', qr: null, me: null, erro: null };
const sentIds = new Set();
let sock = null;
let B = null;
let lastDir = null;
// Todos os contatos do celular (para os status chegarem em todo mundo), guardados num arquivo
let agenda = new Set(), agendaFile = null, agendaTimer = null;
function addAgenda(id) {
  if (!id || !id.endsWith('@s.whatsapp.net')) return;
  const p = id.split('@')[0].split(':')[0];
  if (!/^\d{10,15}$/.test(p) || agenda.has(p)) return;
  agenda.add(p);
  clearTimeout(agendaTimer);
  agendaTimer = setTimeout(() => { try { fs.writeFileSync(agendaFile, JSON.stringify([...agenda])); } catch {} }, 3000);
}
function contatosCelular() { return [...agenda]; }

function unwrap(msg) {
  return msg?.ephemeralMessage?.message || msg?.viewOnceMessage?.message || msg?.viewOnceMessageV2?.message || msg?.documentWithCaptionMessage?.message || msg;
}

function extractText(msg) {
  if (!msg) return null;
  if (msg.protocolMessage || msg.reactionMessage || msg.senderKeyDistributionMessage && Object.keys(msg).length === 1) return null;
  if (msg.conversation) return msg.conversation;
  if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text;
  if (msg.imageMessage) return `[cliente enviou uma foto]${msg.imageMessage.caption ? ' ' + msg.imageMessage.caption : ''}`;
  if (msg.videoMessage) return `[cliente enviou um vídeo]${msg.videoMessage.caption ? ' ' + msg.videoMessage.caption : ''}`;
  if (msg.audioMessage) return '[cliente enviou um áudio — peça para escrever, você não consegue ouvir]';
  if (msg.locationMessage) {
    const l = msg.locationMessage;
    return `[localização] ${l.address || l.name || ''} https://maps.google.com/?q=${l.degreesLatitude},${l.degreesLongitude}`;
  }
  if (msg.contactMessage) return `[cliente enviou um contato] ${msg.contactMessage.displayName || ''}`;
  if (msg.documentMessage) return '[cliente enviou um arquivo]';
  if (msg.stickerMessage) return '[cliente enviou uma figurinha]';
  if (msg.buttonsResponseMessage) return msg.buttonsResponseMessage.selectedDisplayText;
  if (msg.listResponseMessage) return msg.listResponseMessage.title;
  return null;
}

async function start(authDir, onMessage) {
  B = B || (await import('@whiskeysockets/baileys'));
  lastDir = authDir;
  agendaFile = require('path').join(authDir, '..', 'contatos-agenda.json');
  try { for (const p of JSON.parse(fs.readFileSync(agendaFile, 'utf8'))) agenda.add(p); } catch {}
  const makeWASocket = B.makeWASocket || B.default;
  const { state: auth, saveCreds } = await B.useMultiFileAuthState(authDir);
  let version;
  // Versão atual do WhatsApp Web (versão velha faz o celular dizer "verifique sua conexão" ao ler o QR)
  try { const r = await B.fetchLatestWaWebVersion(); if (r?.version?.[2]) version = r.version; } catch {}
  if (!version) try { ({ version } = await B.fetchLatestBaileysVersion()); } catch {}
  console.log('WhatsApp Web versão', version?.join('.'));

  sock = makeWASocket({
    auth, version,
    logger: pino({ level: 'silent' }),
    browser: B.Browsers.macOS('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    if (u.qr) { state.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 300 }); state.status = 'aguardando_qr'; }
    if (u.connection === 'open') {
      state.status = 'conectado'; state.qr = null; state.erro = null;
      state.me = (sock.user?.id || '').split(':')[0].split('@')[0];
      console.log('WhatsApp conectado:', state.me);
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === B.DisconnectReason.loggedOut;
      state.status = 'desconectado';
      if (code !== 515 && code !== 408) state.erro = `${code || ''} ${u.lastDisconnect?.error?.message || ''}`.trim();
      console.log('WhatsApp desconectado, código', code, u.lastDisconnect?.error?.message || '');
      if (loggedOut) { fs.rmSync(authDir, { recursive: true, force: true }); state.me = null; }
      setTimeout(() => start(authDir, onMessage).catch((e) => console.error('Erro ao reconectar:', e.message)), loggedOut ? 1000 : 5000);
    }
  });

  // Nomes dos contatos (nome que a pessoa colocou no WhatsApp)
  const onContacts = (list) => {
    for (const c of list || []) {
      const name = c.notify || c.verifiedName || c.name;
      const id = (c.id || '').endsWith('@lid') ? c.phoneNumber : c.id;
      if (c.name) addAgenda(id); // c.name = salvo na agenda do celular
      if (!name || !id || !id.endsWith('@s.whatsapp.net')) continue;
      onMessage({ nameUpdate: true, phone: id.split('@')[0].split(':')[0], name });
    }
  };
  sock.ev.on('contacts.upsert', onContacts);
  sock.ev.on('contacts.update', onContacts);
  sock.ev.on('messaging-history.set', ({ contacts }) => onContacts(contacts));

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try {
        const jid = m.key?.remoteJid;
        if (!jid || B.isJidGroup(jid) || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue;
        const content = unwrap(m.message);
        let text = extractText(content);
        if (content?.audioMessage && !m.key.fromMe) {
          let motivo = '';
          if (!process.env.GROQ_API_KEY) motivo = 'falta a variável GROQ_API_KEY no Railway';
          else {
            try {
              const buf = await B.downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
              const t = await transcribe(buf, content.audioMessage.mimetype || 'audio/ogg');
              if (t) text = `🎤 [áudio transcrito] ${t}`;
              else motivo = 'áudio vazio ou sem fala';
            } catch (e) {
              motivo = e.message;
              console.error('Erro ao transcrever áudio:', e.message);
            }
          }
          if (motivo) text = `[cliente enviou um áudio que não foi transcrito (${motivo}) — peça para escrever]`;
        }
        if (!text) continue;
        const phoneJid = jid.endsWith('@lid') ? (m.key.remoteJidAlt || jid) : jid;
        const phone = phoneJid.split('@')[0].split(':')[0];
        if (m.key.fromMe) {
          if (sentIds.has(m.key.id)) continue; // mensagem enviada pelo próprio sistema
          onMessage({ fromMe: true, phone, jid, text, id: m.key.id });
        } else {
          onMessage({ fromMe: false, phone, jid, name: m.pushName || m.verifiedBizName || '', text, id: m.key.id });
        }
      } catch (e) {
        console.error('Erro ao ler mensagem:', e.message);
      }
    }
  });
}

function ensure() {
  if (!sock || state.status !== 'conectado') throw new Error('WhatsApp desconectado. Abra o menu "WhatsApp" no painel e leia o QR code.');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendText(jid, text) {
  ensure();
  // "digitando..." já aparece desde que a mensagem do cliente chega (typing); aqui só uma pausa curta
  await sock.sendPresenceUpdate('composing', jid).catch(() => {});
  await sleep(400);
  await sock.sendPresenceUpdate('paused', jid).catch(() => {});
  const r = await sock.sendMessage(jid, { text });
  sentIds.add(r.key.id);
  return r.key.id;
}

async function sendImage(jid, localPath, caption = '') {
  ensure();
  const r = await sock.sendMessage(jid, { image: fs.readFileSync(localPath), caption });
  sentIds.add(r.key.id);
  return r.key.id;
}

// Posta uma foto no status do WhatsApp, visível para os contatos da lista
// localPath = foto (ou null para status só de texto)
// Aceita número, {phone} ou jid e devolve sempre "numero@s.whatsapp.net"
function paraJids(list) {
  const out = new Set();
  for (const x of list || []) {
    const p = String(typeof x === 'object' && x ? x.phone : x).split('@')[0].split(':')[0].replace(/\D/g, '');
    if (/^\d{10,15}$/.test(p)) out.add(p + '@s.whatsapp.net');
  }
  return [...out];
}
async function postStatus(localPath, caption, jids) {
  ensure();
  const content = localPath ? { image: fs.readFileSync(localPath), caption } : { text: caption };
  // Sem o próprio número na lista: o WhatsApp já mostra o status no celular do restaurante (incluir duplicava)
  const meNum = (sock.user?.id || '').split(':')[0].split('@')[0];
  const opts = { statusJidList: paraJids(jids).filter((j) => !j.startsWith(meNum + '@')), broadcast: true };
  if (!localPath) { opts.backgroundColor = '#e8590c'; opts.font = 1; }
  const r = await sock.sendMessage('status@broadcast', content, opts);
  return r.key;
}

// Apaga um status já postado
async function deleteStatus(key, jids) {
  ensure();
  await sock.sendMessage('status@broadcast', { delete: key }, { statusJidList: paraJids(jids), broadcast: true });
}

// Desconecta e apaga a sessão salva: o sistema gera um QR code novo em seguida
async function logout() {
  if (state.status === 'conectado' && sock) return sock.logout().catch(() => {});
  if (lastDir) fs.rmSync(lastDir, { recursive: true, force: true });
  state.qr = null; state.status = 'iniciando';
  try { sock?.end(new Error('novo QR')); } catch {}
}

// Conectar pelo número: o celular digita um código de 8 letras em vez de ler o QR
async function pairCode(phone) {
  const n = String(phone || '').replace(/\D/g, '');
  if (n.length < 12) throw new Error('Digite o número com DDI e DDD, ex: 5511999999999');
  if (!sock || state.status === 'conectado') throw new Error('Já está conectado');
  if (sock.authState?.creds?.registered) throw new Error('Clique em "Gerar novo QR code" antes');
  if (state.status !== 'aguardando_qr') throw new Error('Espere o QR code aparecer na tela e tente de novo');
  let code;
  try { code = await sock.requestPairingCode(n); } catch { throw new Error('O WhatsApp está reconectando, espere alguns segundos e tente de novo'); }
  return code.match(/.{1,4}/g).join('-');
}

// Mostra "digitando..." para o cliente enquanto a Anni pensa
function typing(jid) { if (sock && state.status === 'conectado') sock.sendPresenceUpdate('composing', jid).catch(() => {}); }

module.exports = { contatosCelular, deleteStatus, postStatus, typing, start, sendText, sendImage, logout, pairCode, state };
