// Clara: agente de IA (Claude) que atende os clientes no WhatsApp
const Anthropic = require('@anthropic-ai/sdk');
const { db, getSettings } = require('./db');

const client = new Anthropic();
const MODEL = 'claude-opus-5-5';

const tools = [
  {
    name: 'consultar_cardapio',
    description: 'Retorna o cardápio de HOJE com os itens disponíveis e preços. Use sempre antes de oferecer ou confirmar itens.',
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
              observacao: { type: 'string' },
            },
            required: ['nome', 'quantidade', 'observacao'],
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
- Consulte o cardápio com a ferramenta antes de citar itens ou preços. Nunca invente itens, preços ou prazos.
- Para fechar um pedido colete: itens e quantidades, nome, endereço (ou retirada) e forma de pagamento. Mostre um resumo com o total (itens + taxa de entrega) e peça confirmação. Só depois da confirmação use registrar_pedido.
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

function runTool(name, input, contact) {
  const s = getSettings();
  switch (name) {
    case 'consultar_cardapio':
      return menuText();
    case 'registrar_pedido': {
      const menu = db.prepare('SELECT name, price FROM menu_items WHERE available = 1').all();
      let total = 0;
      const lines = input.itens.map((it) => {
        const m = menu.find((x) => x.name.toLowerCase() === it.nome.toLowerCase());
        const sub = m ? m.price * it.quantidade : 0;
        total += sub;
        return `${it.quantidade}x ${it.nome}${it.observacao ? ` (${it.observacao})` : ''}${m ? '' : ' [item não encontrado no cardápio]'}`;
      });
      const isPickup = /retir/i.test(input.endereco);
      if (!isPickup) total += Number(s.delivery_fee) || 0;
      db.prepare('INSERT INTO orders (contact_id, items, total, address, payment, notes) VALUES (?, ?, ?, ?, ?, ?)')
        .run(contact.id, lines.join('\n'), total, input.endereco, input.forma_pagamento, input.observacoes);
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
      runTool('transferir_para_atendente', { motivo: 'IA não conseguiu responder' }, contact);
      return 'Um momento, vou chamar um atendente para te ajudar. 😊';
    }

    const toolUses = response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || !toolUses.length) {
      return response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() || null;
    }

    messages.push({ role: 'assistant', content: response.content });
    messages.push({
      role: 'user',
      content: toolUses.map((t) => {
        try {
          return { type: 'tool_result', tool_use_id: t.id, content: runTool(t.name, t.input, contact) };
        } catch (e) {
          return { type: 'tool_result', tool_use_id: t.id, content: `Erro: ${e.message}`, is_error: true };
        }
      }),
    });
  }
  return null;
}

module.exports = { reply, menuText };
