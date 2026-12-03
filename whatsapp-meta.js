// WhatsApp Cloud API (oficial da Meta) - usado só se WHATSAPP_TOKEN estiver preenchido
const GRAPH = 'https://graph.facebook.com/v21.0';

function configured() {
  return !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
}

async function call(body) {
  if (!configured()) {
    console.log('[whatsapp simulado]', JSON.stringify(body));
    return { simulated: true };
  }
  const res = await fetch(`${GRAPH}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `WhatsApp HTTP ${res.status}`);
  return data;
}

async function sendText(to, text) {
  const r = await call({ to, type: 'text', text: { body: text, preview_url: false } });
  return r?.messages?.[0]?.id || null;
}

// Envia uma imagem por link público (a Meta baixa a imagem desse endereço)
async function sendImage(to, link, caption = '') {
  const r = await call({ to, type: 'image', image: caption ? { link, caption } : { link } });
  return r?.messages?.[0]?.id || null;
}

// Templates precisam ser aprovados no Meta Business (necessário para falar com quem não mandou mensagem nas últimas 24h)
async function sendTemplate(to, name, language, params = [], imageLink = null) {
  const template = { name, language: { code: language || 'pt_BR' }, components: [] };
  if (imageLink) template.components.push({ type: 'header', parameters: [{ type: 'image', image: { link: imageLink } }] });
  if (params.length) template.components.push({ type: 'body', parameters: params.map((t) => ({ type: 'text', text: t })) });
  if (!template.components.length) delete template.components;
  const r = await call({ to, type: 'template', template });
  return r?.messages?.[0]?.id || null;
}

module.exports = { sendText, sendImage, sendTemplate, configured };
