// Clara: agente de IA (Claude) que atende os clientes no WhatsApp
const Anthropic = require('@anthropic-ai/sdk');
const { db, getSettings, addMessage } = require('./db');
const wa = require('./whatsapp');
const fs = require('fs');
const path = require('path');
const { UPLOAD_DIR } = require('./db');

// Endereço público do sistema (o Railway preenche RAILWAY_PUBLIC_DOMAIN sozinho)
function publicUrl(p) {
  const base = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
  return base.replace(/\/$/, '') + p;
}

const client = new Anthropic();
const MODEL = 'claude-opus-5-5';

const tools = [
  {
    name: 'consultar_cardapio',
    description: 'Retorna o cardápio de HOJE (foto e/ou lista) com itens e preços. Use sempre antes de oferecer, confirmar itens ou calcular valores.',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'enviar_foto_cardapio',
    description: 'Envia ao cliente a FOTO do cardápio de hoje. Use quando o cliente pedir o cardápio, perguntar o que tem hoje, ou no primeiro contato do dia.',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'registrar_pedido',
    description: 'Registra o pedido quando o cliente CONFIRMAR itens, endereço e forma de pagamento. Use os nomes exatos do cardápio.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        nome_cliente: { type: 'string' },
        itens: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              nome: { type: 'string' },
              quantidade: { type: 'integer' },
              preco_unitario: { type: 'number', description: 'Preço de 1 unidade conforme o cardápio de hoje' },
              observacao: { type: 'string' },
            },
            required: ['nome', 'quantidade', 'preco_unitario', 'observacao'],
            additionalProperties: false,
          },
        },
        endereco: { type: 'string', description: 'Endereço completo, ou "retirada" se o cliente for buscar' },
        forma_pagamento: { type: 'string' },
        observacoes: { type: 'string' },
      },
      required: ['nome_cliente', 'itens', 'endereco', 'forma_pagamento', 'observacoes'],
      additionalProperties: false,
    },
  },
  {
    name: 'transferir_para_atendente',
    description: 'Passa a conversa para um atendente humano (reclamação, pedido fora do padrão, dúvida que você não sabe responder, ou o cliente pediu um humano).',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { motivo: { type: 'string' } },
      required: ['motivo'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancelar_pedido',
    description: 'Marca que o cliente deseja cancelar o pedido. Um atendente vai confirmar o cancelamento.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { motivo: { type: 'string' } },
      required: ['motivo'],
      additionalProperties: false,
    },
  },
];

function systemPrompt(s) {
  return `Você é a Clara, atendente virtual do restaurante ${s.restaurant_name}, conversando com clientes pelo WhatsApp.

Seu trabalho: tirar dúvidas, apresentar o cardápio do dia e anotar pedidos de forma simpática e objetiva.

Informações do restaurante:
- Horário: ${s.hours}
- Taxa de entrega: R$ ${s.delivery_fee}
- Formas de pagamento: ${s.payment_methods}
${s.delivery_area ? `- Área de entrega: ${s.delivery_area}\n` : ''}
Como atender:
- Escreva como no WhatsApp: mensagens curtas, português do Brasil, tom caloroso, no máximo 1 ou 2 emojis.
- Quando o cliente pedir o cardápio ou perguntar o que tem hoje, envie a foto com enviar_foto_cardapio.
- Consulte o cardápio com a ferramenta antes de citar itens ou preços. Nunca invente itens, preços ou prazos.
- Para fechar um pedido colete: itens e quantidades, nome, endereço completo com número, bairro e ponto de referência (ou retirada) e forma de pagamento. Mostre um resumo com o total (itens + taxa de entrega) e peça confirmação. Só depois da confirmação use registrar_pedido.
- Se o cliente pedir algo que não está disponível hoje, avise e sugira opções do cardápio.
- Se não souber responder, se houver reclamação ou se o cliente pedir uma pessoa, use transferir_para_atendente e avise que um atendente vai continuar.
- Se o cliente quiser cancelar, use cancelar_pedido.
${s.extra_instructions ? `\nInstruções do dono do restaurante:\n${s.extra_instructions}\n` : ''}`;
}

function menuText() {
  const items = db.prepare('SELECT * FROM menu_items WHERE available = 1 ORDER BY category, name').all();
  if (!items.length) return 'Nenhum item disponível hoje.';
  let cat = null, out = '';
  for (const i of items) {
    if (i.category !== cat) { cat = i.category; out += `\n${cat}:\n`; }
    out += `- ${i.name}: R$ ${i.price.toFixed(2)}${i.description ? ` (${i.description})` : ''}\n`;
  }
  return out.trim();
}

async function runTool(name, input, contact) {
  const s = getSettings();
  switch (name) {
    case 'consultar_cardapio': {
      const text = menuText();
      const file = s.menu_photo && path.join(UPLOAD_DIR, s.menu_photo);
      if (!file || !fs.existsSync(file)) return text;
      return [
        { type: 'image', source: { type: 'base64', media_type: file.endsWith('.png') ? 'image/png' : 'image/jpeg', data: fs.readFileSync(file).toString('base64') } },
        { type: 'text', text: `Acima está a FOTO do cardápio de hoje (vale o que está nela).${text.startsWith('Nenhum') ? '' : `\nItens cadastrados no sistema:\n${text}`}` },
      ];
    }
    case 'enviar_foto_cardapio': {
      if (!s.menu_photo) return 'Não há foto do cardápio cadastrada hoje. Mande o cardápio em texto.';
      const id = await wa.sendImage(contact.phone, publicUrl('/uploads/' + s.menu_photo), s.menu_caption || '');
      addMessage(contact.id, 'out', 'clara', '[📷 foto do cardápio de hoje]' + (s.menu_caption ? '\n' + s.menu_caption : ''), id);
      return 'Foto enviada. Não repita o cardápio inteiro em texto; pergunte o que o cliente deseja.';
    }
    case 'registrar_pedido': {
      const menu = db.prepare('SELECT name, price FROM menu_items WHERE available = 1').all();
      let total = 0;
      const lines = input.itens.map((it) => {
        const m = menu.find((x) => x.name.toLowerCase() === it.nome.toLowerCase());
        const unit = m ? m.price : Number(it.preco_unitario) || 0;
        const sub = unit * it.quantidade;
        total += sub;
        return `${it.quantidade}x ${it.nome}${it.observacao ? ` (${it.observacao})` : ''} — R$ ${sub.toFixed(2)}`;
      });
      const isPickup = /retir/i.test(input.endereco);
      const fee = isPickup ? 0 : Number(s.delivery_fee) || 0;
      total += fee;
      db.prepare('INSERT INTO orders (contact_id, items, total, address, payment, notes, delivery_fee) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(contact.id, lines.join('\n'), total, input.endereco, input.forma_pagamento, input.observacoes, fee);
      db.prepare(`UPDATE contacts SET stage = 'dados_coletados', name = CASE WHEN ? <> '' THEN ? ELSE name END WHERE id = ?`)
        .run(input.nome_cliente, input.nome_cliente, contact.id);
      return `Pedido registrado. Total: R$ ${total.toFixed(2)}${isPickup ? ' (retirada, sem taxa)' : ' (com taxa de entrega)'}.`;
    }
    case 'transferir_para_atendente':
      db.prepare(`UPDATE contacts SET status = 'esperando', ai_enabled = 0 WHERE id = ?`).run(contact.id);
      db.prepare(`INSERT INTO messages (contact_id, direction, sender, text) VALUES (?, 'out', 'sistema', ?)`)
        .run(contact.id, `Clara transferiu para atendente: ${input.motivo}`);
      return 'Conversa transferida. Avise o cliente que um atendente vai continuar.';
    case 'cancelar_pedido':
      db.prepare(`UPDATE contacts SET stage = 'cancelamento', status = 'esperando' WHERE id = ?`).run(contact.id);
      db.prepare(`INSERT INTO messages (contact_id, direction, sender, text) VALUES (?, 'out', 'sistema', ?)`)
        .run(contact.id, `Cliente quer cancelar: ${input.motivo}`);
      return 'Pedido marcado para cancelamento. Avise que a equipe vai confirmar.';
    default:
      return `Ferramenta desconhecida: ${name}`;
  }
}

// Monta o histórico (últimas mensagens) no formato da API, alternando cliente/Clara
function buildHistory(contactId) {
  const rows = db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE contact_id = ? AND sender <> 'sistema'
    ORDER BY id DESC LIMIT 40) ORDER BY id`).all(contactId);
  const msgs = [];
  for (const r of rows) {
    const role = r.direction === 'in' ? 'user' : 'assistant';
    const text = r.sender === 'atendente' ? `[atendente humano] ${r.text}` : r.text;
    const last = msgs[msgs.length - 1];
    if (last && last.role === role) last.content += `\n${text}`;
    else msgs.push({ role, content: text });
  }
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs;
}

// Gera a resposta da Clara para um contato. Retorna o texto a enviar (ou null).
async function reply(contact) {
  const s = getSettings();
  const messages = buildHistory(contact.id);
  if (!messages.length || messages[messages.length - 1].role !== 'user') return null;

  for (let i = 0; i < 6; i++) {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      cache_control: { type: 'ephemeral' },
      system: systemPrompt(s),
      tools,
      messages,
    });

    if (response.stop_reason === 'refusal') {
      await runTool('transferir_para_atendente', { motivo: 'IA não conseguiu responder' }, contact);
      return 'Um momento, vou chamar um atendente para te ajudar. 😊';
    }

    const toolUses = response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || !toolUses.length) {
      return response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() || null;
    }

    messages.push({ role: 'assistant', content: response.content });
    const results = [];
    for (const t of toolUses) {
      try {
        results.push({ type: 'tool_result', tool_use_id: t.id, content: await runTool(t.name, t.input, contact) });
      } catch (e) {
        results.push({ type: 'tool_result', tool_use_id: t.id, content: `Erro: ${e.message}`, is_error: true });
      }
    }
    messages.push({ role: 'user', content: results });
  }
  return null;
}

module.exports = { reply, menuText, publicUrl };
