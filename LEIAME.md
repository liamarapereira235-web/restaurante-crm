# CRM do Restaurante com a Clara (IA no WhatsApp)

## O que tem
- **Conversas**: abas Entrada / Esperando / Finalizado, responder pelo painel, botão "Assumir atendimento" (pausa a Clara) e "Devolver para Clara".
- **Clara (Claude)**: atende, mostra o cardápio do dia, fecha o pedido (itens, nome, endereço, pagamento), passa para humano quando precisa.
- **Funil de pedidos**: Em atendimento → Dados coletados → Preparando → Saiu para entrega → Entregue / Cancelar. Arraste os cartões; o cliente recebe aviso automático.
- **Cardápio do dia**: liga/desliga cada item todo dia; a Clara só oferece o que está ligado.
- **Disparos**: mensagem para todos (modelo aprovado na Meta) ou texto livre para quem falou nas últimas 24h. "SAIR" descadastra.
- **Contatos e pedidos**, **Configurações** (dados do restaurante, instruções da Clara, avisos do funil).

## Como rodar
1. Instale Node.js 22.13 ou mais novo.
2. `npm install`
3. Copie `.env.example` para `.env` e preencha (senha do painel, chave da Anthropic, dados do WhatsApp).
4. `npm start` e abra http://localhost:3000

Sem WhatsApp configurado, o sistema funciona em modo simulação: use "Simular cliente" na tela de Conversas para testar a Clara.

## Conectar o WhatsApp (API oficial)
1. Em developers.facebook.com crie um app do tipo Business e adicione o produto WhatsApp.
2. Cadastre e verifique o número do restaurante. Copie o **Phone number ID** e gere um **token permanente** (usuário do sistema no Meta Business).
3. O sistema precisa estar num servidor com HTTPS (ex.: Railway, Render, uma VPS). Em WhatsApp > Configuração, coloque o webhook `https://SEU-DOMINIO/webhook`, o mesmo *verify token* do `.env`, e assine o campo **messages**.
4. Para disparos em massa, crie e aprove modelos (templates) em WhatsApp Manager > Modelos de mensagem.

Atenção: um número usado na API oficial deixa de funcionar no app WhatsApp do celular.
