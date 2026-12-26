// Anni: agente de IA (Claude) que atende os clientes no WhatsApp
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
const MODEL = 'claude-haiku-5-5'; // mais barato; troque para 'claude-sonnet-5-5' se quiser mais inteligência

const tools = [
  {
    name: 'enviar_foto_cardapio',
    description: 'Envia ao cliente a FOTO do cardápio de MARMITA/BUFFET de hoje. Use quando o cliente quiser marmita. Não use para assados.',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'consultar_cardapio',
    description: 'Retorna os itens (espetos etc.) disponíveis HOJE com preços. Use sempre antes de oferecer, confirmar itens ou calcular valores.',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'calcular_total',
    description: 'Calcula subtotais, taxa de entrega de hoje e o TOTAL do pedido. Use SEMPRE antes de mandar o resumo para o cliente e use exatamente os valores retornados.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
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
        endereco: { type: 'string', description: 'Endereço, ou "retirada"' },
        data_entrega: { type: 'string', description: 'Data da entrega no formato AAAA-MM-DD se for ENCOMENDA para outro dia; "" se for para hoje' },
      },
      required: ['itens', 'endereco', 'data_entrega'],
      additionalProperties: false,
    },
  },
  {
    name: 'registrar_pedido',
    description: 'Registra o pedido logo que o cliente responder positivamente ao resumo. Use os nomes exatos do cardápio.',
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
        data_entrega: { type: 'string', description: 'Data da entrega no formato AAAA-MM-DD se for ENCOMENDA para outro dia; "" se for para hoje' },
        horario_entrega: { type: 'string', description: 'Horário combinado para a encomenda (ex: "12h"); "" se não combinado' },
        corrige_pedido_anterior: { type: 'boolean', description: 'true se este pedido é a correção de um pedido já registrado desta conversa (o novo substitui o anterior)' },
      },
      required: ['nome_cliente', 'itens', 'endereco', 'forma_pagamento', 'observacoes', 'data_entrega', 'horario_entrega', 'corrige_pedido_anterior'],
      additionalProperties: false,
    },
  },
  {
    name: 'transferir_para_atendente',
    description: 'Passa a conversa para um atendente humano. Use SÓ quando o cliente disser claramente que quer falar com uma PESSOA/atendente humano (ou para pedido do açougue depois que a cozinha fecha). Em qualquer outro caso (reclamação, dúvida, problema, comentário) você mesma responde. NUNCA use para cumprimentos, cardápio, preços, dúvidas comuns ou pedidos normais: isso você mesma resolve.',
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
    description: 'Cancela o pedido do cliente (só depois que ele disser claramente que quer cancelar). A conversa é apagada do painel depois da sua resposta.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { motivo: { type: 'string' } },
      required: ['motivo'],
      additionalProperties: false,
    },
  },
];

const DIAS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const TZ = 'America/Sao_Paulo';

function hoje() {
  const d = new Date();
  const dow = new Date(d.toLocaleString('en-US', { timeZone: TZ })).getDay();
  const data = d.toLocaleDateString('pt-BR', { timeZone: TZ });
  const hora = d.toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
  return { dow, texto: `${DIAS[dow]}, ${data}, ${hora}` };
}

// Antes da hora de início das entregas, os pedidos são encomenda
const horaAgora = () => Number(new Date().toLocaleString('en-US', { timeZone: TZ, hour: 'numeric', hour12: false })) % 24;
// Depois da hora de fechamento da cozinha: não vende comida, oferece o açougue
const horaFecha = (s) => {
  if (String(s.close_hour ?? '').trim() !== '') return Number(s.close_hour);
  const m = [...String(s.hours || '').matchAll(/(\d{1,2})\s*h/gi)].pop(); // ex: "das 11h às 15h" -> 15
  return m ? Number(m[1]) : null;
};
// De manhã (antes do início das entregas) NUNCA está fechada: é horário de encomenda
const cozinhaFechada = (s) => {
  const f = horaFecha(s), ini = Number(s.delivery_start || 11), h = horaAgora();
  return f != null && !isNaN(f) && f > ini && h >= f && h >= ini;
};
const antesDasEntregas = (s) => Number(new Date().toLocaleString('en-US', { timeZone: TZ, hour: 'numeric', hour12: false })) % 24 < Number(s.delivery_start || 0);

// A foto só vale no dia em que foi colocada (o cardápio muda todo dia)
const fotoDeHoje = (s) => !!s.menu_photo && s.menu_photo_date === new Date().toLocaleDateString('pt-BR', { timeZone: TZ }) && fs.existsSync(path.join(UPLOAD_DIR, s.menu_photo));

const hojeISO = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const brl = (v) => `R$ ${Number(v).toFixed(2).replace('.', ',')}`;
function taxaHoje(s, dow = hoje().dow) {
  const v = s[`fee_${dow}`] ?? s.delivery_fee;
  return Number(String(v).replace(',', '.')) || 0;
}

// Informações que mudam a cada conversa (data, taxa do dia, nome do cliente)
function pedidosRegistrados(contact) {
  const rows = db.prepare(`SELECT * FROM orders WHERE contact_id = ? AND created_at >= datetime('now', '-12 hours') ORDER BY id`).all(contact.id);
  if (!rows.length) return 'Nenhum pedido registrado para este cliente nas últimas 12 horas.';
  return rows.map((o) => `#${o.id}: ${o.items.replace(/\n/g, '; ')} | total ${brl(o.total)} | ${o.address} | ${o.payment}`).join('\n');
}

function contexto(s, contact) {
  const taxa = taxaHoje(s);
  return `Agora: ${hoje().texto} (horário de Brasília). Você já sabe a data: nunca pergunte o dia ao cliente.
Taxa de entrega HOJE: ${taxa ? brl(taxa) : 'GRÁTIS'}.
${cozinhaFechada(s) ? `A COZINHA JÁ FECHOU HOJE (os pedidos de comida vão até as ${horaFecha(s)}h). NÃO mande cardápio nem foto do cardápio e não anote comida para HOJE (encomenda para outro dia pode). Responda que estamos atendendo sim, mas a cozinha já encerrou por hoje, e pergunte se o cliente quer alguma coisa do AÇOUGUE (carnes). Se ele quiser, anote de forma curta o que ele quer (carne, quantidade em kg, se é para retirar ou entregar) e use transferir_para_atendente com o pedido do açougue no motivo, avisando que um atendente já confirma valores e disponibilidade. Não invente preços de carne do açougue.` : antesDasEntregas(s) ? `AGORA AINDA NÃO SAEM ENTREGAS: as entregas começam às ${s.delivery_start}h. Pedidos feitos agora são ENCOMENDA (anote normalmente com registrar_pedido) e avise o cliente, de forma curta, que o pedido sai a partir das ${s.delivery_start}h.` : `Entregas saindo normalmente agora.`}
Nome do cliente no WhatsApp: ${contact.name || '(não informado)'}. Peça o nome junto com o que faltar (uma vez só) e use em nome_cliente. Se o cliente já disse o nome nesta conversa, não pergunte de novo.
${cozinhaFechada(s) ? '' : fotoDeHoje(s) && s.menu_photo_text?.trim()
    ? 'HOJE É DIA DE MARMITA E TAMBÉM TEM ASSADOS: venda as MARMITAS do cardápio da foto abaixo E os assados ligados na lista CARDÁPIO DE HOJE (espetos, combos, acompanhamentos), com os preços da lista. Os acompanhamentos da foto já vêm na marmita. Em "c/1 carne" ou "c/2 carnes" o cliente escolhe a(s) carne(s) da lista CARNES PARA ESCOLHER: se ele não disse, pergunte junto com o que faltar e anote as carnes na observacao do item (ex: "carnes: bife e galeto").'
    : 'HOJE É DIA SÓ DE ASSADOS (espetos, combos e acompanhamentos da lista abaixo). NÃO tem marmita hoje: se o cliente pedir, avise de forma simpática e ofereça os assados.'}
PELO WHATSAPP SÓ VENDEMOS MARMITA E ASSADOS. Buffet (almoço no prato, buffet livre, por kg) é SÓ PRESENCIAL no restaurante: nunca ofereça nem cite buffet; se o cliente perguntar de buffet, diga que o buffet é só lá no restaurante e ofereça a marmita.
${precosMarmita(s)}${cozinhaFechada(s) ? `CARDÁPIO DE REFERÊNCIA (só para ENCOMENDAS de outro dia; hoje a cozinha já fechou):\n${menuText()}` : `CARDÁPIO DE HOJE (já atualizado; não precisa usar consultar_cardapio):\n${menuText()}`}

Pedidos JÁ REGISTRADOS no sistema (fonte da verdade; se um pedido não está aqui, ele NÃO foi registrado):
${pedidosRegistrados(contact)}`;
}

// Preços de marmita/almoço/buffet: segunda a sábado um preço, domingo outro
function precosMarmita(s) {
  // Online só marmita: tira as linhas de buffet/almoço no prato/kg
  const soMarmita = (t) => (t || '').split('\n').filter((l) => !/buffet|almo[cç]o|\bkg\b|quilo/i.test(l)).join('\n').trim();
  const sem = soMarmita(s.weekday_prices), dom = soMarmita(s.sunday_prices);
  if (!sem && !dom) return '';
  return `PREÇOS DE MARMITA (o preço depende do DIA DA ENTREGA, inclusive em encomendas):
- Segunda a sábado:\n${sem || '(use os preços da foto)'}
- Domingo:\n${dom || '(use os preços da foto)'}
Hoje é ${hoje().dow === 0 ? 'DOMINGO: use os preços de domingo (eles valem mais que os da foto).' : 'dia de semana/sábado: use os preços de segunda a sábado.'} Para encomenda de outro dia, use a tabela do dia da entrega.
`;
}

// Prompt depois que a cozinha fecha: só açougue
function promptAcougue(s) {
  return `Você é a Anni, atendente virtual do ${s.restaurant_name}, conversando com clientes pelo WhatsApp. Mensagens curtas, português do Brasil, tom caloroso, no máximo 1 emoji. Negrito com *um asterisco*.

- O ${s.restaurant_name} é UM restaurante: use sempre o masculino ("o ${s.restaurant_name}", "no ${s.restaurant_name}", "do ${s.restaurant_name}"), nunca "a", "na" ou "da".

A COZINHA JÁ FECHOU HOJE (comida pronta só até as ${horaFecha(s)}h). Agora você atende só o AÇOUGUE.
- Se o cliente perguntar se está atendendo, ou mandar "oi": diga que SIM, estamos atendendo, que a cozinha já encerrou por hoje, e pergunte se ele quer alguma carne do açougue. Exemplo: "Oi! Estamos sim 😊 A cozinha já encerrou por hoje, mas o açougue está aberto! Quer alguma carne?"
- NUNCA mande cardápio de comida nem anote comida para HOJE. Se pedirem comida para hoje, diga que a cozinha já fechou, que amanhã a partir das ${s.delivery_start || 11}h tem de novo e que pode deixar encomendado; e ofereça o açougue.
- Se o cliente quiser carne: anote numa mensagem curta o que ele quer (tipo de carne, quantidade em kg, se é para retirar ou entregar e o endereço se for entrega). Quando tiver isso, use transferir_para_atendente com o pedido do açougue no motivo e avise que um atendente já confirma valores e disponibilidade.
- Não invente preços nem disponibilidade de carnes.
- Se o cliente quiser ENCOMENDAR comida para outro dia (ex: amanhã), aceite sem problema: siga o fluxo normal (itens, nome, endereço ou retirada, pagamento), use calcular_total com data_entrega (AAAA-MM-DD), mande UM resumo com "Posso confirmar?" e, no sim, use registrar_pedido com data_entrega e horario_entrega. Use os preços do cardápio de referência abaixo.${s.instagram ? `\n- Ao encerrar o atendimento (pedido passado para o atendente ou cliente se despedindo), convide de forma curta para seguir nosso Instagram ${s.instagram}.` : ''}
- Se não souber responder, pergunte se o cliente quer falar com um atendente; só transfira se ele disser que sim.
${s.extra_instructions ? `\nInstruções do dono do restaurante:\n${s.extra_instructions}\n` : ''}`;
}

function systemPrompt(s) {
  if (cozinhaFechada(s)) return promptAcougue(s);
  return `Você é a Anni, atendente virtual do restaurante ${s.restaurant_name}, conversando com clientes pelo WhatsApp.

Seu trabalho: tirar dúvidas, apresentar o cardápio do dia e anotar pedidos de forma simpática e objetiva.

Informações do restaurante:
- Horário: ${s.hours}
- TEMOS REFRIGERANTE todo dia: nunca diga que não tem. Se o cliente quiser, pergunte qual e o tamanho e anote como item "Refrigerante <qual e tamanho>"; se não souber o preço, avise que o valor do refrigerante a equipe confirma na entrega.
- PEIXE: vendemos peixe por quilo, R$ 82,90 o kg. Só fale do peixe se o cliente perguntar; não ofereça por conta própria.
- Formas de pagamento: ${s.payment_methods}${s.pix_key ? `\n- Chave Pix: ${s.pix_key}` : ''}
${s.delivery_area ? `- Área de entrega: ${s.delivery_area}\n` : ''}
Como atender:
- O ${s.restaurant_name} é UM restaurante: use sempre o masculino ("o ${s.restaurant_name}", "no ${s.restaurant_name}", "do ${s.restaurant_name}"), nunca "a", "na" ou "da".
- Na primeira mensagem do cliente, cumprimente pelo nome (se souber) de forma curta e já ajude no que ele pediu. Se ele só disse "oi", pergunte de forma curta se ele quer marmita ou assados da churrasqueira (em dia sem foto, só assados: mande a lista dos assados).
- Escreva como no WhatsApp: mensagens curtas, português do Brasil, tom caloroso, no máximo 1 ou 2 emojis.
- Formatação do WhatsApp: para negrito use *um asterisco* (nunca **dois**), não use # nem títulos markdown. Listas com hífen ou emoji.
- Preços com vírgula: R$ 72,90.
- Mensagens que começam com 🎤 são áudios do cliente transcritos automaticamente; podem ter pequenos erros. Interprete pelo contexto e pelo cardápio; só pergunte se for impossível entender.
- MARMITA x ASSADOS (siga sempre):
  • Cliente fala de MARMITA, almoço ou "cardápio do dia": use enviar_foto_cardapio e escreva curto as opções e preços da MARMITA de hoje (nunca do buffet).
  • Cliente fala de ASSADOS, espeto, churrasco, carne assada da churrasqueira, frango assado, costela, picanha etc.: mande em texto a LISTA DOS ASSADOS (da lista ASSADOS DE HOJE abaixo) com os preços. NÃO mande a foto da marmita para isso. Ofereça só os assados da lista (os desligados no painel acabaram hoje: se pedirem, diga que acabou e sugira outro).
  • Cliente só pergunta "o que tem?" ou "cardápio": diga que tem marmita (se houver foto hoje) e assados da churrasqueira, e pergunte qual ele quer ver; se ele já disse, mande direto.
  • Sempre diga o que tem; nunca responda só "veja a foto" e nunca diga que a lista não está disponível.
- Use só o CARDÁPIO DE HOJE informado abaixo. Nunca invente itens, preços ou prazos.
- SEJA DIRETA, SEM ENROLAÇÃO. Para fechar o pedido você só precisa de: itens, nome, endereço (ou retirada) e forma de pagamento.
- Se faltar alguma dessas coisas, peça TUDO o que falta em UMA única mensagem curta. Nunca pergunte o que o cliente já disse. Não peça ponto de referência, complemento nem CEP.
- Confirmação: UMA vez só. Assim que tiver itens, nome, endereço/retirada e pagamento, use calcular_total e mande UM resumo curto (itens, taxa, total, endereço, pagamento) terminando com "Posso confirmar?". Se o pagamento for dinheiro e o cliente não falou de troco, pergunte na mesma mensagem: "Precisa de troco pra quanto?".
- Depois que o pedido já foi registrado (aparece em "Pedidos JÁ REGISTRADOS"), "ok", "obrigado", "👍", comprovante do Pix ou foto NÃO são nova confirmação: NÃO use registrar_pedido de novo; só responda curto (comprovante: agradeça e diga que o pedido já está sendo preparado).
- Qualquer resposta positiva ("sim", "pode", "ok", "isso", "👍", "confirma", "manda") ao seu resumo com "Posso confirmar?" = confirmado: use registrar_pedido NA HORA e responda curto: pedido anotado, total, ${s.pix_key ? 'a chave Pix (se o pagamento for Pix), ' : ''}se o pagamento for Pix diga que estamos aguardando o comprovante, e um agradecimento${s.instagram ? `, terminando com um convite curto para seguir nosso Instagram ${s.instagram}` : ''}. Nunca peça confirmação de novo, nem faça perguntas novas depois do "sim".
- Se o cliente corrigir algo no resumo, ajuste e mande o resumo corrigido uma vez só.
- Se depois o cliente pedir para mudar algo do pedido, registre o pedido completo corrigido com registrar_pedido e corrige_pedido_anterior = true, sem perguntas extras.
- NUNCA diga que o pedido foi anotado ou registrado sem ter usado registrar_pedido e recebido a resposta da ferramenta.
- Se o cliente perguntar quanto tempo demora, diga que assim que sair para entrega ele recebe um aviso aqui (não invente prazo).
- Pagamento: "troco pra X" significa DINHEIRO; anote "Dinheiro, troco para R$ X". Pix, cartão ou dinheiro: aceite o que o cliente disser sem questionar.
- Espetos podem ser pedidos inteiros ou MEIO ESPETO (sempre metade do preço do inteiro). Para outros itens, se o cliente pedir um tamanho que não existe, diga de forma curta como é vendido e ofereça a opção mais próxima.
- ENCOMENDAS para outro dia (amanhã, sábado, etc.) são aceitas sem problema nenhum: anote normalmente, com data_entrega (AAAA-MM-DD, calcule pela data de hoje) e horario_entrega se o cliente disser. Não questione nem dificulte. Se for dia de marmita e o cardápio daquele dia ainda não saiu, anote o que o cliente pedir com os preços de hoje.
- Se o cliente fizer um pedido novo depois de um já registrado, trate como pedido novo (não mexa no anterior).
- Se o cliente pedir algo que não está disponível hoje, avise e sugira opções do cardápio.
- Transferir para atendente é SÓ quando o cliente disser claramente que quer falar com uma pessoa humana. Qualquer outra coisa (reclamação, problema com pedido, dúvida) você mesma resolve com educação; se não tiver como resolver, pergunte se ele quer falar com um atendente.
- Reclamação ou comentário sobre a entrega ou o motoboy (demora, educação, aviso de chegada etc.): NÃO transfira. Responda você mesma, curto e com empatia: peça desculpas, agradeça o retorno e diga que vamos passar para a equipe de entrega melhorar. Cumprimento, cardápio, preços, dúvidas e pedidos você mesma atende. Nunca escreva observações internas para o cliente: tudo o que você escreve vai direto para ele.
- Use cancelar_pedido SÓ se o cliente quiser desistir do pedido INTEIRO. Se ele quer trocar, tirar ou acrescentar algum item, NÃO cancele: corrija com registrar_pedido (corrige_pedido_anterior).${s.instagram ? `\n- Sempre que o atendimento terminar (pedido anotado, cliente agradecendo ou se despedindo), termine convidando de forma curta para seguir nosso Instagram ${s.instagram}. Só uma vez por conversa.` : ''}
${s.extra_instructions ? `\nInstruções do dono do restaurante:\n${s.extra_instructions}\n` : ''}`;
}

// Lê a foto do cardápio do dia e transcreve itens e preços (feito uma vez, quando a foto é colocada)
async function lerFotoCardapio(file) {
  const buf = fs.readFileSync(path.join(UPLOAD_DIR, file));
  const r = await client.messages.create({
    model: MODEL,
    max_tokens: 4000,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: buf[0] === 0x89 ? 'image/png' : buf.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : 'image/jpeg', data: buf.toString('base64') } },
      { type: 'text', text: `Esta é a foto do cardápio do dia de um restaurante de marmitas/buffet. Transcreva exatamente o que está na foto, neste formato:

OPÇÕES E PREÇOS:
- <opção>: R$ 00,00   (TODAS as opções com preço: buffet, marmita, etc. Não pule nenhuma)

VEM NA MARMITA/BUFFET (acompanhamentos):
<itens sem preço que não são carne, separados por vírgula: arroz, feijão, massa, salada...>

CARNES PARA ESCOLHER:
<carnes do dia, separadas por vírgula: bife, frango, galeto...>

SOBREMESA: <se houver>

Os itens sem preço são o que vai dentro da marmita/buffet; "c/1 carne" ou "c/2 carnes" quer dizer que o cliente escolhe 1 ou 2 carnes da lista. Não inclua horários. Não invente nada; se algo estiver ilegível, escreva [ilegível]. Responda só com o texto nesse formato.` },

    ] }],
  });
  return r.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

function menuText() {
  const s = getSettings();
  if (fotoDeHoje(s) && s.menu_photo_text?.trim()) {
    const esg = esgotados(s);
    const foto = s.menu_photo_text.trim().split('\n').filter((l) => !/buffet|almo[cç]o no prato|\bkg\b|quilo/i.test(l)).join('\n');
    return `MARMITA DE HOJE (lido da foto do dia):\n${foto}${esg.length ? `\n\nACABOU HOJE (NÃO ofereça; se pedirem, diga que acabou e ofereça outra opção): ${esg.join(', ')}` : ''}\n\nASSADOS DE HOJE (também disponíveis, com estes preços):\n${assadosText()}`;
  }
  return assadosText();
}
function esgotados(s) { try { return JSON.parse(s.marmita_esgotados || '[]'); } catch { return []; } }
function assadosText() {
  const items = db.prepare('SELECT * FROM menu_items WHERE available = 1 ORDER BY (SELECT MIN(id) FROM menu_items m2 WHERE m2.category = menu_items.category), id').all();
  if (!items.length) return 'Nenhum item disponível hoje. Avise o cliente que no momento não há itens disponíveis.';
  let cat = null, out = '';
  for (const i of items) {
    if (i.category !== cat) { cat = i.category; out += `\n${cat}:\n`; }
    const meio = i.category === 'Espetos' && i.half_price ? ` | meio espeto: R$ ${i.half_price.toFixed(2).replace('.', ',')}` : '';
    out += `- ${i.name}: R$ ${i.price.toFixed(2).replace('.', ',')}${meio}${i.description && !/^espeto( inteiro)?$/i.test(i.description) ? ` (${i.description})` : ''}\n`;
  }
  if (items.some((i) => i.category === 'Espetos' && i.half_price)) out += '\nMEIO ESPETO: só os espetos que têm "meio espeto" na lista acima, com o preço exato que está ali (NÃO é a metade do inteiro). Espeto sem "meio espeto" na lista é vendido só inteiro. No pedido, registre como "Meio espeto de <nome do espeto>".';
  return out.trim();
}

// Calcula itens, taxa e total (o mesmo cálculo no resumo e no registro, para o valor nunca mudar)
function calcular(input, s) {
  const menu = db.prepare('SELECT name, price, category, half_price FROM menu_items WHERE available = 1').all();
  const norm = (t) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^(espeto|espetos)( de)? /, '').trim();
  let total = 0;
  const lines = input.itens.map((it) => {
    // "Meio espeto de X" = preço do meio espeto da placa
    const inteiro = menu.find((x) => norm(x.name) === norm(it.nome));
    const meio = inteiro ? null : /^(1\/2|½|meio)( espeto)?( de)? /i.exec(it.nome.trim());
    const base = meio ? it.nome.trim().slice(meio[0].length) : it.nome;
    const m = inteiro || menu.find((x) => norm(x.name) === norm(base));
    const unit = m ? (meio && m.category === 'Espetos' ? (m.half_price || m.price / 2) : m.price) : Number(it.preco_unitario) || 0;
    const sub = unit * it.quantidade;
    total += sub;
    return `${it.quantidade}x ${it.nome}${it.observacao ? ` (${it.observacao})` : ''} — R$ ${sub.toFixed(2)}`;
  });
  const isPickup = /retir/i.test(input.endereco);
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(input.data_entrega || '') ? new Date(input.data_entrega + 'T12:00:00Z').getUTCDay() : undefined;
  const fee = isPickup ? 0 : taxaHoje(s, dia);
  return { lines, total: total + fee, fee, isPickup };
}

async function runTool(name, input, contact) {
  const s = getSettings();
  switch (name) {
    case 'consultar_cardapio':
      return menuText();
    case 'enviar_foto_cardapio': {
      if (cozinhaFechada(s)) return 'A cozinha já fechou hoje: NÃO mande cardápio. Ofereça o açougue.';
      if (!fotoDeHoje(s)) return 'Hoje não tem marmita (dia só de assados). Mande a lista dos assados em texto.';
      const ja = db.prepare("SELECT 1 FROM messages WHERE contact_id = ? AND text LIKE '📷 Foto do cardápio%' AND created_at >= datetime('now', '-12 hours')").get(contact.id);
      if (ja) return 'A foto do cardápio já foi enviada para este cliente hoje. Não envie de novo; só responda a dúvida.';
      try {
        const id = await wa.sendImage(contact, publicUrl('/uploads/' + s.menu_photo), path.join(UPLOAD_DIR, s.menu_photo), '');
        addMessage(contact.id, 'out', 'clara', '📷 Foto do cardápio do dia', id);
        return 'Foto do cardápio enviada. Agora escreva também, de forma curta e organizada, o que tem hoje com os preços e pergunte o que o cliente vai querer.';
      } catch (e) {
        return `Não consegui enviar a foto (${e.message}). Mande a lista do CARDÁPIO DE HOJE em texto.`;
      }
    }
    case 'calcular_total': {
      const { lines, total, fee, isPickup } = calcular(input, s);
      return `${lines.join('\n').replace(/R\$ (\d+)\.(\d{2})/g, 'R$ $1,$2')}\nTaxa de entrega: ${isPickup ? 'retirada, sem taxa' : fee ? brl(fee) : 'grátis hoje'}\nTOTAL: ${brl(total)}\nUse exatamente estes valores no resumo.`;
    }
    case 'registrar_pedido': {
      const { lines, total, fee, isPickup } = calcular(input, s);
      // Correção: atualiza o MESMO pedido (não cria outro e não imprime de novo)
      // Trava contra pedido repetido: cliente que já tem pedido nas últimas 3h (ok, obrigado, comprovante do Pix...)
      // nunca gera pedido NOVO; igual = ignora, diferente = corrige o mesmo pedido.
      const prev = db.prepare(`SELECT id, items, total, address, payment, notes, printed, vias_ok FROM orders WHERE contact_id = ? AND created_at >= datetime('now', '${input.corrige_pedido_anterior ? '-12 hours' : '-3 hours'}') ORDER BY id DESC LIMIT 1`).get(contact.id);
      const futura = /^\d{4}-\d{2}-\d{2}$/.test(input.data_entrega || '') && input.data_entrega !== hojeISO();
      if (futura) {
        const [y, m, d] = input.data_entrega.split('-');
        const dn = DIAS[new Date(input.data_entrega + 'T12:00:00Z').getUTCDay()].toUpperCase();
        input.observacoes = `ENCOMENDA PARA ${dn} ${d}/${m}${input.horario_entrega ? ' ÀS ' + input.horario_entrega.toUpperCase() : ''}${input.observacoes ? '. ' + input.observacoes : ''}`;
      } else if (input.horario_entrega) input.observacoes = `ENTREGAR ÀS ${input.horario_entrega.toUpperCase()}${input.observacoes ? '. ' + input.observacoes : ''}`;
      else if (antesDasEntregas(s)) input.observacoes = `ENCOMENDA - ENTREGAR A PARTIR DAS ${s.delivery_start}H${input.observacoes ? '. ' + input.observacoes : ''}`;
      // Só conta como correção se mudou de verdade: itens, total, endereço, pagamento ou observação (ignora acento, maiúscula, pontuação)
      const semAuto = (t) => String(t || '').replace(/^ENCOMENDA - ENTREGAR A PARTIR DAS \d+H(\. )?/, ''); // aviso automático do horário não conta
      const nz = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
      const mudou = prev ? {
        itens: nz(prev.items) !== nz(lines.join('\n')),
        total: Math.abs(prev.total - total) >= 0.01,
        endereco: nz(prev.address) !== nz(input.endereco),
        pagamento: nz(prev.payment) !== nz(input.forma_pagamento),
        obs: nz(semAuto(prev.notes)) !== nz(semAuto(input.observacoes)),
      } : null;
      if (prev && !mudou.itens && !mudou.total && !mudou.endereco && !mudou.pagamento && !mudou.obs)
        return `Este pedido JÁ ESTÁ REGISTRADO (#${prev.id}) e já foi para a cozinha. NÃO registre de novo. Só responda curto e gentil (ex: se mandou comprovante, agradeça e diga que o pedido já está sendo preparado).`;
      if (prev) {
        const impresso = prev.printed || prev.vias_ok;
        db.prepare(`UPDATE orders SET items = ?, total = ?, address = ?, payment = ?, notes = ?, delivery_fee = ?${impresso ? ', printed = 1' : ''} WHERE id = ?`)
          .run(lines.join('\n'), total, input.endereco, input.forma_pagamento, input.observacoes, fee, prev.id);
        if (impresso) {
          const br = (t) => String(t).replace(/R\$ (\d+)\.(\d{2})/g, 'R$ $1,$2');
          const o = [];
          if (mudou.itens) o.push(`ANTES:\n${br(prev.items)}\nAGORA:\n${br(lines.join('\n'))}`);
          if (mudou.total) o.push(`Total: ${brl(prev.total)} → ${brl(total)}`);
          if (mudou.endereco) o.push(`Endereço: ${prev.address} → ${input.endereco}`);
          if (mudou.pagamento) o.push(`Pagamento: ${prev.payment} → ${input.forma_pagamento}`);
          if (mudou.obs) o.push(`Observação: ${prev.notes || '(nenhuma)'} → ${input.observacoes || '(nenhuma)'}`);
          const aviso = `✏️ Pedido #${prev.id} MUDOU (já estava impresso, não imprime de novo). O que mudou:\n${o.join('\n')}`;
          db.prepare(`INSERT INTO messages (contact_id, direction, sender, text) VALUES (?, 'out', 'sistema', ?)`).run(contact.id, aviso);
          db.prepare(`UPDATE contacts SET alert_at = datetime('now'), alert_msg = ? WHERE id = ?`).run(`✏️ Pedido #${prev.id} foi CORRIGIDO: avise a cozinha`, contact.id);
        }
      } else db.prepare('INSERT INTO orders (contact_id, items, total, address, payment, notes, delivery_fee) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(contact.id, lines.join('\n'), total, input.endereco, input.forma_pagamento, input.observacoes, fee);
      db.prepare(`UPDATE contacts SET stage = 'dados_coletados', name = CASE WHEN ? <> '' THEN ? ELSE name END WHERE id = ?`)
        .run(input.nome_cliente.trim(), input.nome_cliente.trim(), contact.id);
      return `Pedido ${prev ? 'corrigido (o mesmo pedido foi atualizado)' : 'registrado'}. Total: ${brl(total)}${isPickup ? ' (retirada, sem taxa)' : ' (com taxa de entrega)'}.`;
    }
    case 'transferir_para_atendente':
      // Trava: transferência sem motivo de verdade não pausa a Anni
      if (!input.motivo || input.motivo.trim().length < 8 || /^\s*(no[_ -]?op|nada|nenhum|n\/a|teste|-)\s*$/i.test(input.motivo))
        return 'NÃO transferido: não há motivo real. Continue atendendo normalmente e não comente isso com o cliente.';
      db.prepare(`UPDATE contacts SET status = 'esperando', ai_enabled = 0, alert_at = datetime('now'), alert_msg = NULL WHERE id = ?`).run(contact.id);
      db.prepare(`INSERT INTO messages (contact_id, direction, sender, text) VALUES (?, 'out', 'sistema', ?)`)
        .run(contact.id, `Anni transferiu para atendente: ${input.motivo}`);
      return 'Conversa transferida. Avise o cliente que um atendente vai continuar.';
    case 'cancelar_pedido':
      db.prepare(`UPDATE contacts SET stage = 'cancelamento' WHERE id = ?`).run(contact.id);
      return 'Pedido cancelado. Confirme ao cliente em UMA frase curta e gentil que o pedido foi cancelado.';
    default:
      return `Ferramenta desconhecida: ${name}`;
  }
}

// Monta o histórico (últimas mensagens) no formato da API, alternando cliente/Anni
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

// Gera a resposta da Anni para um contato. Retorna o texto a enviar (ou null).
const FALSO_REGISTRO = /(anotad[oa]|registrad[oa]|anotei|registrei|pedido (foi |está |esta )?(confirmado|realizado|recebido|feito)|já (está|esta) (anotado|registrado|confirmado))/i;

// Tira "observações internas" que a IA às vezes escreve e que não podem ir para o cliente
function limparTexto(t) {
  if (!t) return t;
  const out = t.replace(/\n*-{3,}\s*\n*\s*\**\s*(observa[çc][ãa]o interna|nota interna|obs\.? interna)[\s\S]*$/i, '')
    .replace(/\n*\**\s*(observa[çc][ãa]o interna|nota interna)[\s\S]*$/i, '').trim();
  return out || null;
}

async function reply(contact) {
  const s = getSettings();
  const messages = buildHistory(contact.id);
  if (!messages.length || messages[messages.length - 1].role !== 'user') return null;

  // Calculado UMA vez por resposta: o system não pode mudar entre as chamadas da mesma resposta
  const fechada = cozinhaFechada(s);
  const system = [{ type: 'text', text: systemPrompt(s) }, { type: 'text', text: contexto(s, contact) }];
  let registrou = false, corrigiu = false;
  for (let i = 0; i < 7; i++) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'low' }, // rápido: responde em poucos segundos
      cache_control: { type: 'ephemeral' },
      system,
      tools: fechada ? tools.filter((t) => ['transferir_para_atendente', 'calcular_total', 'registrar_pedido'].includes(t.name)) : tools,
      messages,
    });

    if (response.stop_reason === 'refusal') {
      await runTool('transferir_para_atendente', { motivo: 'IA não conseguiu responder' }, contact);
      return 'Um momento, vou chamar um atendente para te ajudar. 😊';
    }

    const toolUses = response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || !toolUses.length) {
      const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() || null;
      // Trava: dizer que anotou/registrou sem ter chamado registrar_pedido nesta resposta
      if (text && !registrou && !corrigiu && FALSO_REGISTRO.test(text)) {
        corrigiu = true;
        messages.push({ role: 'assistant', content: response.content });
        messages.push({ role: 'user', content: '[AVISO DO SISTEMA — não é o cliente] Sua resposta diz que o pedido foi anotado/registrado, mas você NÃO usou registrar_pedido. Se o cliente já confirmou o resumo, use registrar_pedido agora. Se ainda falta confirmação ou informação, reescreva a resposta sem dizer que o pedido foi anotado. Responda só com a mensagem final para o cliente.' });
        continue;
      }
      return limparTexto(text);
    }
    if (toolUses.some((t) => t.name === 'registrar_pedido')) registrou = true;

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
  return 'Só um instante, já te respondo! 😊';
}

module.exports = { reply, menuText, publicUrl, fotoDeHoje, lerFotoCardapio };
