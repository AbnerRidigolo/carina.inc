# Design: exclusão dos dados de um cliente final (LGPD)

Data: 2026-12-24. Aprovado em 2026-12-24. Origem: primeiro item dos próximos passos em
[DECISOES-E-GARANTIAS](../../DECISOES-E-GARANTIAS.md), e requisito para receber dados reais.

## 1. Intenção

Quando um investidor pede a exclusão dos dados dele, a empresa (tenant) apaga tudo o que o CARINA guarda
sobre essa pessoa com uma chamada, e fica com a prova de que apagou.

## 2. Situação de hoje

Apagar a linha de `client` já leva quase tudo por `ON DELETE CASCADE`. Fica para trás:

- as conversas (`langgraph.*`: sem FK, ligadas só pelo prefixo `tenant:cliente:` do `thread_id`);
- o texto da auditoria, que é append-only para a aplicação;
- o código do cliente nas entregas de notificação e nas listas dos AOPs.

## 3. Decisões

| Tema | Decisão |
| --- | --- |
| Rota | `DELETE /api/clients/{código}`, escopo `admin`. 200 com o id interno e a data; 404 se não existe (ou é de outro tenant); 409 `client_busy` com ação em execução |
| Atomicidade | Tudo na função `erase_client` (SECURITY DEFINER), numa transação |
| Auditoria | O texto e o digest saem; data, canal, agentes e flags ficam, sem ligação com a pessoa |
| Cobrança | `usage_record` e faturas ficam, desligados da pessoa: a fatura não muda |
| Conversa em andamento | As tabelas com FK recusam a gravação tardia; os checkpoints são varridos a cada 10 min |
| Prova | `client_erasure`: tenant, id interno, chave que pediu e data |
| Restauração | `restaurar.sh` refaz na cópia, antes de colocá-la em uso, as exclusões que o banco em uso conhece |

Descartado: marcar como apagado (o dado continuaria lá); dar DELETE ou UPDATE na auditoria à aplicação
(a trilha deixaria de ser append-only); apagar o uso (mudaria a fatura já devida).

## 4. Limites

- Backups guardam os dados até vencerem (14 dias por padrão). As cópias externas e os bancos
  `carina_antes_<data>` são responsabilidade do operador.
- Restaurar em outro servidor não refaz as exclusões: elas estão no banco que se perdeu.
- O que já foi enviado ao provedor de IA, ao webhook, ao e-mail ou ao WhatsApp não volta.
- Texto livre que cite a pessoa sem ligação com ela (nome de AOP, conversa de outro cliente) não é achado.
- Os streams do Redis guardam o id interno, que deixa de apontar para alguém.
- Só pela API, sem tela. Um chat ou uma importação posterior com o mesmo código cria um cliente novo.
- Guardas legais (CVM, fiscal) são do tenant: ele exporta o que precisar antes de pedir a exclusão.
