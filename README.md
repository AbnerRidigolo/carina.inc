# CARINA — núcleo multiagente de gestão patrimonial em TypeScript

O CARINA é uma API B2B multi-tenant de inteligência financeira para bancos, fintechs e gestoras.
O cliente final faz uma pergunta sobre a própria carteira, um orquestrador aciona agentes
especialistas em paralelo e responde com streaming. Quando o pedido é uma **ação irreversível**
(por exemplo, uma ordem de compra), o grafo pausa até que uma pessoa com o escopo certo aprove. A
execução acontece **no máximo uma vez** e fica cobrada e auditada. O tenant paga uma
**mensalidade com franquia de créditos**, excedente até um teto que ele controla e uma fatura mensal
calculada pelo próprio CARINA ([Cobrança](#cobrança-mensalidade-créditos-e-fatura)).

O CARINA nasceu em Python e foi migrado para TypeScript/Node.js. A migração terminou e a versão antiga
foi removida; ela continua no [histórico do Git](https://github.com/AbnerRidigolo/carina.inc/tree/cb08dcd/legacy/python).

**Stack:** NestJS 12 · React + Vite · PostgreSQL 17 + pgvector + Prisma 7 (isolamento por RLS) ·
Redis (limites atômicos, Streams) · LangGraph.js / LangChain.js · Zod compartilhado entre API e web
· Vitest contra Postgres e Redis reais.

- [Produção](#produção)
- [Demo local](#demo-local)
- [Importação de arquivos](#importação-de-arquivos)
- [Monitor de carteira](#monitor-de-carteira)
- [Procedimentos agendados (AOPs)](#procedimentos-agendados-aops)
- [Notificações (webhook, e-mail e WhatsApp)](#notificações-webhook-e-mail-e-whatsapp)
- [Cobrança: mensalidade, créditos e fatura](#cobrança-mensalidade-créditos-e-fatura)
- [Arquitetura](#arquitetura)
- [Garantias provadas por testes](#garantias-provadas-por-testes)
- [Como rodar os testes](#como-rodar-os-testes)
- [Limitações e segurança](#limitações-e-segurança)
- [Roadmap](#roadmap)

## Produção

Para colocar no ar num servidor, com HTTPS, cadastro de clientes e backup, siga
[docs/IMPLANTACAO.md](docs/IMPLANTACAO.md).

## Demo local

Pré-requisito: Docker com Compose v2. **Nenhuma chave de API é necessária**: a demo roda com
`LLM_MODE=mock`, em que modelos determinísticos substituem os provedores.

```bash
docker compose up --build
```

Abra http://localhost:5173 (web). A API responde em http://localhost:3000/api/health e
`/api/ready`. Todas as portas são publicadas só em `127.0.0.1`. Ordem de subida: `postgres` e
`redis` → `migrate` → `seed` → `api` → `web`; o `worker` (sync, retomada de aprovações,
reconciliação e monitor de carteira) sobe depois do `migrate`.

Se você já tinha subido a demo antes de o tenant de demo ganhar id fixo, apague os volumes antigos
com `docker compose down -v` antes de subir de novo. Sem isso, o seed falha com
"DEMO_APP_KEY já pertence a outro tenant".

O seed cria o tenant `demo`, três clientes sintéticos já sincronizados com a base de conhecimento
(`cliente-conservador`, `cliente-moderado` e `cliente-arrojado`) e duas chaves:

| Variável            | Valor padrão                               | Escopos                                                           |
| ------------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| `DEMO_APP_KEY`      | `sk-live-demoapp0000000000000000000000000` | `chat`, `data:write`, `market:read`, `eval:run`, `builder:run`, `aops:manage`, `notifications:manage` |
| `DEMO_APPROVER_KEY` | `sk-live-demoapprover00000000000000000000` | `chat`, `inbox:decide`                                            |

> **Essas chaves são públicas (estão neste repositório) e servem só para a demo local.** Com
> `NODE_ENV=production` o seed recusa as chaves fixas, a menos que `SEED_ALLOW_DEMO_KEYS=true`.
> Só o compose de demo liga essa opção. Fora da demo, defina `DEMO_APP_KEY` e
> `DEMO_APPROVER_KEY` com chaves novas. Todas as variáveis estão em [.env.example](.env.example).

### Roteiro de 2 minutos

1. Conecte com a `DEMO_APPROVER_KEY` e pergunte "Como está minha carteira?". O Insight roda e o
   Navigator responde em streaming, com o custo do turno.
2. Peça "compre 100 ações de PETR4". O executor cota PETR4 no servidor (R$ 30,00 na tabela do mock),
   propõe a ordem de R$ 3.000,00, o grafo pausa e a aprovação aparece no painel.
3. Aprove e confirme. O `worker` retoma o grafo e executa a ordem simulada uma vez. O painel recebe
   `approval_executed` pelo WebSocket. A fatura do mês aberta mostra a execução: 20 créditos da
   franquia mais a taxa de R$ 15,00 (0,5% de R$ 3.000,00), cobrada sempre à parte. O resumo antigo
   (`/api/usage`) continua mostrando o preço de tabela por resolução: R$ 90,00 (R$ 75,00 + a taxa).
   A cobrança começa no mês seguinte ao da migração: numa demo nova, a fatura do mês corrente é 404;
   suba com `BILLING_START_MONTH=$(date +%Y-%m) docker compose up --build` para vê-la (só para
   demo: em produção, antecipar o início cobra e põe teto no mês da implantação, com o histórico de
   antes do deploy; a API avisa no log quando o valor é anterior a `billing_config.start_month`).

O mesmo roteiro pela API:

```bash
APP="Authorization: Bearer sk-live-demoapp0000000000000000000000000"
APPROVER="Authorization: Bearer sk-live-demoapprover00000000000000000000"
curl -s -X POST localhost:3000/api/chat -H "$APP" -H 'Content-Type: application/json' \
  -d '{"clientId":"cliente-moderado","message":"compre 100 ações de PETR4"}'   # → awaiting_approval
curl -s -X POST localhost:3000/api/inbox/<approval.id>/decision -H "$APPROVER" \
  -H 'Content-Type: application/json' -d '{"approved":true}'                  # → approved
curl -s localhost:3000/api/billing/invoice -H "$APP"                          # → execution: 20 créditos, fee 15.00
curl -s localhost:3000/api/usage -H "$APP"                                    # → execution: 90.00 (tabela)
```

Com a chave app, a decisão devolve **403**: ela não tem `inbox:decide`. Esse roteiro roda no CI
(job `compose-smoke`) e no teste
[`full-flow.e2e.spec.ts`](apps/api/test/flow/full-flow.e2e.spec.ts).

Dados de mercado (escopo `market:read`, que a chave app da demo tem):

```bash
curl -s "localhost:3000/api/market/quotes?symbols=PETR4,VALE3" -H "$APP"
# → {"quotes":[{"symbol":"PETR4","price":"30.00",...,"source":"mock"}, ...],"usage":{"workType":"data_query","priceBrl":"0.05"}}
curl -s localhost:3000/api/market/macro -H "$APP"
```

`GET /api/market/history/:symbol?range=` completa as três rotas. No CI, o `compose-smoke` só
consulta a cotação de PETR4; as três rotas são cobertas por
[`market.e2e.spec.ts`](apps/api/test/market/market.e2e.spec.ts). Cada
chamada bem-sucedida registra um `data_query` (0 crédito: dados não pesam na fatura nem são
bloqueados pelo teto; R$ 0,05 é o preço de tabela do `/api/usage`), inclusive quando a resposta vem
do cache; provedor fora (502) ou orçamento de chamadas ao provedor esgotado (503) não registra uso. Por padrão (`MARKET_MODE=mock`) os preços vêm de uma tabela fixa: PETR4, VALE3, ITUB4,
BBDC4, BBAS3, MGLU3, WEGE3, PRIO3, HGLG11, KNRI11, MXRF11, XPML11, IVVB11 e BOVA11. Qualquer outro
ticker é `unknown_asset` na demo. Com `MARKET_MODE=live` as cotações vêm da brapi.dev
(`BRAPI_TOKEN` opcional) e os indicadores do BCB SGS; para conferir os provedores reais uma vez,
com rede, rode `pnpm build` e `pnpm --filter @carina/api market:smoke` (manual, fora do CI).

Com `LLM_MODE=live` e `OPENROUTER_API_KEY` os agentes usam os modelos de
[`apps/api/config/models.yaml`](apps/api/config/models.yaml). Os modos live de LLM e de mercado
**não são exercitados pelo CI**; leia [Limitações e segurança](#limitações-e-segurança) antes de ligá-lo.

## Importação de arquivos

O tenant (ou o investidor, pelo painel "Importar arquivo" da web) sobe um arquivo que já tem e os
dados entram na carteira sem custo de agregador: **OFX** (extrato bancário e de cartão), **CSV**
(com mapeamento de colunas ou preset) e **XLSX da Área do Investidor B3**. Escopo `data:write`
para enviar e `chat` para consultar. O upload responde 202 com um job; um worker faz o parse numa
thread isolada (limites de 30 s e 512 MB de heap, ajustável por `IMPORT_PARSE_MAX_HEAP_MB`), grava pelo mesmo caminho da ingestão (upsert idempotente,
`source: "import"`, cada lote de até 1.000 itens registrado como `data_ingestion`, 0 crédito) e o
progresso chega pelo WebSocket. Os bytes do arquivo saem do banco na mesma transação que fecha o
job.

```bash
APP="Authorization: Bearer sk-live-demoapp0000000000000000000000000"   # a chave da demo tem data:write
curl -s -X POST localhost:3000/api/clients/cliente-moderado/imports -H "$APP" \
  -F file=@extrato.ofx -F format=ofx                                    # → 202 {"id":…,"status":"queued"}
curl -s -X POST localhost:3000/api/clients/cliente-moderado/imports -H "$APP" \
  -F file=@extrato.csv -F format=csv -F csvPreset=nubank_conta \
  -F institution=Nubank -F account=conta-corrente
curl -s -X POST localhost:3000/api/clients/cliente-moderado/imports -H "$APP" \
  -F file=@posicao-b3.xlsx -F format=b3_xlsx -F asOf=2026-11-10         # data da fotografia
curl -s localhost:3000/api/clients/cliente-moderado/imports/<job.id> -H "$APP"   # status, contagens e erros por linha
```

`format` é opcional (detectado pelo conteúdo, nunca pela extensão; `format=csv` vale mesmo quando a
detecção não reconhece o CSV, que precisa usar `;` ou `,`). No CSV, `csvPreset`
(`nubank_conta` ou `generico_br`) ou `csvMapping` (JSON) é obrigatório, e `account` também. Limites:
10 MB por arquivo (413) e 5 importações ativas por cliente (429 com `Retry-After`). O mesmo arquivo
enviado de novo devolve o job existente (200, sem cobrar); um job `failed` é reenfileirado.

Limitações: os formatos foram **reconstruídos da documentação pública**, sem nenhum arquivo real
(as fixtures são sintéticas); a nota de corretagem em PDF (SINACOR) fica para a entrega 2; o extrato
de investimentos do OFX (`INVSTMTRS`) não é suportado; reenviar um job falho reprocessa o arquivo
(e cobra de novo os lotes regravados). Decisões, garantias e o restante das limitações estão em
[Importação de arquivos](docs/DECISOES-E-GARANTIAS.md#importação-de-arquivos-fase-2-entrega-1).

## Monitor de carteira

Com o pregão aberto, um job do worker cota os ativos das posições de investimento (cache de 60 s e
orçamento próprio de chamadas) e registra um alerta quando a variação do dia chega a
`MONITOR_MOVE_THRESHOLD_PCT` (padrão 5%): no máximo um por cliente, ativo, dia e sentido. É
determinístico, sem LLM e sem cobrança. O alerta é lido em `GET /api/clients/:clientId/alerts`
(escopo `chat`), chega ao vivo pelo WebSocket (`portfolio_alert`) e aparece no painel "Alertas da
carteira" da web. O tenant também pode recebê-lo por webhook ou e-mail
([Notificações](#notificações-webhook-e-mail-e-whatsapp)). Não há notícias nem volume anômalo; detalhes em
[ARQUITETURA](docs/ARCHITECTURE.md#15-monitor-de-carteira-monitor) e
[limitações](docs/DECISOES-E-GARANTIAS.md#limitações-do-monitor-de-carteira).

## Benchmark SEAL BR

Uma bateria de 42 perguntas sobre tributação, CVM, Open Finance, produtos e macro, portada do
Python, para medir um assistente financeiro. É determinística: a correção confere a presença de
fatos esperados na resposta (texto normalizado, sem acento e com vírgula decimal), reprova
afirmações proibidas e roda as checagens de compliance do Watchtower; não há LLM-judge. Escopo
`eval:run` (a chave app da demo tem):

```bash
curl -s "localhost:3000/api/eval/cases?category=tributacao" -H "$APP"          # catálogo, sem gabarito
curl -s -X POST localhost:3000/api/eval/submit -H "$APP" -H 'Content-Type: application/json' \
  -d '{"answers":{"acoes-isencao-20k":"É isento: vendas até R$ 20.000 por mês."}}'
# → {"answered":1,"passed":1,"passRate":1,...,"usage":{"workType":"evaluation","priceBrl":"5.00"}}
```

O catálogo é grátis. Cada submissão corrigida consome 2 créditos (`evaluation`; R$ 5,00 é o preço de
tabela do `/api/usage`), cobrados uma vez e só depois de corrigir. Teto de excedente atingido: 429
`overage_cap_reached` com `Retry-After`, sem cobrança (o 429 por quantidade só existe se o tenant
tiver `monthly_quota` > 0); entrada inválida (422: caso inexistente, id fora de
`^[a-z0-9-]{1,64}$`, mais de 42 respostas, resposta com mais de 20 000 caracteres) não cobra nem
reserva créditos. O relatório traz, por
caso, só contagens (`factsTotal`, `factsMatched`, `forbiddenHits`), nunca o texto dos fatos
esperados: assim o benchmark não pode ser colhido submetendo respostas erradas (o Python devolvia
as descrições). Respostas e gabarito nunca vão para log. Não há tela na web nem histórico salvo;
detalhes em
[ARQUITETURA](docs/ARCHITECTURE.md#16-benchmark-seal-br-evaluation) e
[decisões](docs/DECISOES-E-GARANTIAS.md#benchmark-seal-br-fase-2-entrega-3).

## Estratégias e backtest

O `builder` guarda estratégias **declarativas** (nunca código do cliente) e roda um backtest
determinístico sobre o histórico diário do mercado. Duas estratégias: `buy_hold` e `sma_cross`
(média móvel rápida contra lenta). Escopo `builder:run` (a chave app da demo tem):

```bash
curl -s -X POST localhost:3000/api/builder/strategies -H "$APP" -H 'Content-Type: application/json' \
  -d '{"name":"Cruzamento 10/50","spec":{"kind":"sma_cross","symbol":"PETR4","fast":10,"slow":50}}'
# → 201 {"id":"<uuid>","name":"Cruzamento 10/50","spec":{...},"createdAt":"..."}
curl -s localhost:3000/api/builder/strategies -H "$APP"                       # as do tenant, mais novas primeiro
curl -s localhost:3000/api/builder/strategies/<uuid> -H "$APP"                # 404 se não for do tenant
curl -s -X POST "localhost:3000/api/builder/strategies/<uuid>/backtest?range=1y" -H "$APP"
# → {"symbol":"PETR4","kind":"sma_cross","bars":252,"totalReturnPct":...,"equityCurve":[...],
#    "usage":{"workType":"backtest","priceBrl":"7.50"}}
```

Criar, listar e ler são grátis. Cada backtest bem-sucedido consome 3 créditos (`backtest`; R$ 7,50
de preço de tabela). A ordem é: `range` válido (`5d` a `5y`, padrão `1y`), estratégia do tenant
(404), histórico pelo `MarketService` (orçamento esgotado: 503 com `Retry-After`; provedor fora:
502), motor (histórico insuficiente ou fechamento menor ou igual a zero: 422) e só então a reserva
dos créditos (teto de excedente atingido: 429 `overage_cap_reached` com `Retry-After`) e a cobrança.
Qualquer erro anterior não reserva créditos nem cobra. Cada tenant guarda no máximo 100 estratégias (a 101ª é 422). O sinal do `sma_cross` é
exato e um empate entre as médias significa fora da posição. Limitações: só duas estratégias, sem
custos de transação nem slippage, sem edição ou remoção de estratégias e sem tela na web; detalhes em
[ARQUITETURA](docs/ARCHITECTURE.md#17-estratégias-e-backtest-builder) e
[decisões](docs/DECISOES-E-GARANTIAS.md#estratégias-e-backtest-fase-2-entrega-4).

## Procedimentos agendados (AOPs)

Um AOP é um procedimento descrito em linguagem natural ("toda sexta às 9h, analise o risco da
carteira dos clientes premium") que o worker executa sozinho na agenda, para até 20 clientes, com
até 3 dos agentes de chat (o Executor nunca é usado: AOP não opera). Escopo `aops:manage` (a chave
app da demo tem):

```bash
curl -s -X POST localhost:3000/api/aops -H "$APP" -H 'Content-Type: application/json' \
  -d '{"description":"Toda sexta às 9h, faça a análise do portfólio e do risco","clientIds":["c-1","c-2"]}'
# → 201 {"id":"<uuid>","name":"...","agents":["insight","risk"],
#        "schedule":{"frequency":"weekly","weekday":4,"day":1,"hour":9},"enabled":true,
#        "unknownClientIds":[],...}   # primeiro disparo agendado: a PRÓXIMA sexta às 9h
curl -s localhost:3000/api/aops -H "$APP"                                  # os do tenant, mais novos primeiro
curl -s localhost:3000/api/aops/<uuid> -H "$APP"                           # 404 se não for do tenant
curl -s -X PATCH localhost:3000/api/aops/<uuid> -H "$APP" -H 'Content-Type: application/json' -d '{"enabled":false}'
curl -s -X POST localhost:3000/api/aops/<uuid>/run -H "$APP"               # 202 {"fireAt":"..."}; roda já, no worker
curl -s "localhost:3000/api/aops/<uuid>/runs?limit=20&cursor=" -H "$APP"   # execuções, mais novas primeiro
```

Criar compila a descrição (LLM, com a heurística como contingência) e **não cobra**; o freio da
compilação é o limite global de requisições (no teto de 50 AOPs, o 422 vem antes do LLM).
`clientIds` (1 a 20, sem repetição) são os `externalId` do tenant; um id que ainda não existe é
aceito, volta em `unknownClientIds` e vira `client_not_found` na execução. Criar ou religar **não
roda na hora**: o primeiro disparo é o próximo horário da agenda (para rodar já, use `/run`). A hora
da agenda é a de **São Paulo** (o Python usava UTC). A execução é assíncrona: o worker reserva 6
créditos **por cliente** (teto de excedente atingido: aquele cliente e os seguintes ficam
`skipped/quota_exceeded`, sem cobrança), roda os agentes, cobra o tipo de trabalho como o chat e
audita no Watchtower. O disparo agendado é idempotente (`claimFire`); o disparo manual (`/run`, 1 por AOP por
minuto, senão 409; desligado também é 409) nunca consome o disparo agendado. Limitações: sem edição
nem remoção (só ligar e desligar), sem tela na web, a notificação `aop.finished` leva só as
contagens (não o resultado dos agentes), `client_not_found` não entra no histórico de execuções (só no log do worker) e a heurística é só a
contingência do LLM, com detecção aproximada de dia da semana; detalhes em
[ARQUITETURA](docs/ARCHITECTURE.md#18-procedimentos-agendados-aops) e
[decisões](docs/DECISOES-E-GARANTIAS.md#procedimentos-agendados-aops-fase-2-entrega-5).

## Notificações (webhook, e-mail e WhatsApp)

O tenant cadastra **destinos** e recebe, de forma assíncrona e com novas tentativas, três tipos de
evento: `monitor.alert` (alerta do monitor), `aop.finished` (fim de um disparo de AOP, com as
contagens) e `action.executed` (ação reversível executada, só o nome da ação). Quem recebe é o
**tenant**, nunca o cliente final: nenhum e-mail ou telefone de investidor é guardado. Escopo
`notifications:manage` (a chave app da demo tem; chaves já existentes não o ganham sozinhas):

```bash
curl -s -X POST localhost:3000/api/notifications/destinations -H "$APP" -H 'Content-Type: application/json' \
  -d '{"kind":"webhook","name":"Sistema interno","url":"https://exemplo.com.br/carina","events":["monitor.alert","aop.finished"]}'
# → 201 {"id":"<uuid>","kind":"webhook",...,"enabled":true,"secret":"whsec_..."}   # o segredo aparece SÓ aqui
curl -s -X POST localhost:3000/api/notifications/destinations -H "$APP" -H 'Content-Type: application/json' \
  -d '{"kind":"email","name":"Equipe","emails":["ops@exemplo.com.br"],"events":["aop.finished"]}'   # 201, sem secret
curl -s -X POST localhost:3000/api/notifications/destinations -H "$APP" -H 'Content-Type: application/json' \
  -d '{"kind":"whatsapp","name":"Plantão","phone":"+5511988887777","optIn":true,"events":["monitor.alert"]}'   # 201, sem secret
curl -s localhost:3000/api/notifications/destinations -H "$APP"            # os do tenant (nunca o segredo)
curl -s localhost:3000/api/notifications/destinations/<uuid> -H "$APP"     # 404 se não for do tenant
curl -s -X PATCH localhost:3000/api/notifications/destinations/<uuid> -H "$APP" -H 'Content-Type: application/json' \
  -d '{"enabled":false}'                                                    # só enabled, events e name
curl -s -X DELETE localhost:3000/api/notifications/destinations/<uuid> -H "$APP"           # 204 (as entregas vão junto)
curl -s -X POST localhost:3000/api/notifications/destinations/<uuid>/rotate-secret -H "$APP"  # 200 {"secret":"whsec_..."} (só webhook)
curl -s -X POST localhost:3000/api/notifications/destinations/<uuid>/test -H "$APP"           # 202: envia um ping
curl -s "localhost:3000/api/notifications/deliveries?destinationId=&status=failed&limit=20&cursor=" -H "$APP"
# → {"items":[{"id":"...","destinationId":"...","eventId":"...","eventType":"ping","status":"sent",
#              "attempts":1,"lastError":null,"lastStatusCode":204,"createdAt":"...","sentAt":"..."}],"nextCursor":null}
```

Até 10 destinos por tenant; `events` de 1 a 3 tipos; webhook com URL `https:` (`http:` só fora de
produção), sem usuário e senha, e um host que resolva só para endereços públicos (endereço interno
ou host que não resolve → 422); e-mail com 1 a 5 endereços; WhatsApp com um número
(`+` e só dígitos) e `optIn: true`, a declaração do tenant de que a pessoa aceitou receber (exigência
da Meta). URL, e-mails e número não mudam depois de criados (crie outro destino). O teste grava direto uma entrega `ping` para aquele destino, mesmo
que ele não a assine; no máximo 1 por destino por minuto (409 `test_too_soon` com `Retry-After`).
Nada disso é cobrado.

O corpo do webhook é este (o e-mail o formata em texto puro; o WhatsApp usa os
[templates](#whatsapp-configuração-na-meta) abaixo). Sem `tenantId`, e com o
`externalId` do cliente (nulo em `aop.finished` e `ping`):

```json
{
  "eventId": "6f1c2b0e-3a51-4c8e-9a43-2f6f4b7d1e20",
  "type": "monitor.alert",
  "occurredAt": "2026-11-27T14:05:00.000Z",
  "clientExternalId": "cliente-arrojado",
  "data": {
    "alert": {
      "id": "0b8e8f0a-6d0e-4b8f-9a0e-1c2d3e4f5a6b",
      "assetCode": "PETR4",
      "direction": "down",
      "changePct": "-5.20",
      "price": "28.44",
      "tradingDay": "2026-11-27",
      "createdAt": "2026-11-27T14:05:00.000Z"
    }
  }
}
```

`aop.finished` traz `data = { aopId, fireAt, trigger, ok, failed, skipped }`; `action.executed`,
`data = { action }`; `ping`, `data = {}`. Cada POST do webhook leva `X-Carina-Event-Id`,
`X-Carina-Timestamp` (unix, segundos) e `X-Carina-Signature: v1=<hex>`, o HMAC-SHA256 com o
segredo de `"<timestamp>.<corpo>"`. Verifique sobre o corpo **cru** (antes de qualquer
`JSON.parse`), em tempo constante e com uma janela de 5 minutos, e deduplique pelo `eventId` (uma
falha de rede pode reenviar o mesmo evento). O `rotate-secret` vale na hora, sem período com os dois
segredos: uma entrega que já estava em andamento pode chegar assinada com o segredo antigo. Um
exemplo de verificação:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyCarina(secret, headers, rawBody) {
  const ts = String(headers["x-carina-timestamp"] ?? "");
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = Buffer.from(
    "v1=" + createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex"),
  );
  const got = Buffer.from(String(headers["x-carina-signature"] ?? ""));
  return got.length === expected.length && timingSafeEqual(got, expected);
}
```

A entrega roda no worker (`NotificationJob`, a cada `NOTIFY_TICK_MS`): 2xx é `sent`; timeout, rede,
5xx, 408 e 429 tentam de novo depois de 1 min, 5 min, 30 min e 2 h (a 5ª falha é `failed`); outro
4xx, 3xx (redirecionamento não é seguido) e endereço bloqueado falham na hora. Variáveis:
`NOTIFY_MODE` (`mock` padrão fora de produção, que não envia nada; obrigatória em produção),
`NOTIFICATIONS_ENCRYPTION_KEY` (cifra do segredo; obrigatória em produção, e com `NOTIFY_MODE=live`
a chave de dev e a pública da demo são recusadas), `SMTP_*` (sem
`SMTP_HOST`, o e-mail falha com `config_missing`), `WHATSAPP_*` (abaixo), `NOTIFY_TICK_MS` e
`NOTIFY_ALLOW_PRIVATE_NETWORKS` (só dev e testes); todas em [.env.example](.env.example).
Limitações: sem edição de URL, e-mails ou número, sem reenvio manual de uma
entrega que falhou, sem tela na web, e um evento pode se perder entre o COMMIT do produtor e a
publicação no stream (a mesma perda possível do WebSocket). Detalhes em
[ARQUITETURA](docs/ARCHITECTURE.md#19-notificações-ao-tenant-notifications) e
[decisões](docs/DECISOES-E-GARANTIAS.md#notificações-ao-tenant-fase-3).

### WhatsApp: configuração na Meta

Um único número da CARINA envia para todos os tenants, pela WhatsApp Cloud API. Antes de ligar:

1. crie uma conta do WhatsApp Business verificada na Meta, com um número dedicado, e um token
   permanente com a permissão `whatsapp_business_messaging`;
2. cadastre os quatro templates, na categoria **Utility**, idioma **pt_BR**, com variáveis
   **nomeadas** e EXATAMENTE estes textos (o nome começa pelo `WHATSAPP_TEMPLATE_PREFIX`), e espere a
   aprovação:

   | Template | Evento | Texto |
   | --- | --- | --- |
   | `carina_alerta_carteira` | `monitor.alert` | Alerta de {{direcao}} na carteira do cliente {{cliente}}: {{ativo}} variou {{variacao}}% no pregão de {{pregao}}, a R$ {{preco}}. Consulte os detalhes na CARINA. |
   | `carina_rotina_concluida` | `aop.finished` | A rotina {{rotina}} terminou: {{concluidos}} concluídos, {{falhas}} com falha e {{ignorados}} ignorados. Consulte os detalhes na CARINA. |
   | `carina_acao_executada` | `action.executed` | A ação {{acao}} foi executada para o cliente {{cliente}}. Consulte os detalhes na CARINA. |
   | `carina_teste` | `ping` | Teste de notificação da CARINA para o destino {{destino}}. Nenhuma ação é necessária. |

3. defina `WHATSAPP_TOKEN` e `WHATSAPP_PHONE_NUMBER_ID` (o id da Meta, não o telefone; um sem o outro
   é recusado no boot) com `NOTIFY_MODE=live`, cadastre um destino com o seu número e dispare o
   `test`. Esse envio real pela Meta **não é coberto pelos testes**, que usam um receptor local.

A Meta cobra por mensagem: cada destino recebe até `WHATSAPP_DAILY_LIMIT` (padrão 50) em 24 h corridas;
acima disso a entrega falha com `daily_limit`. Erros próprios do canal: `provider_auth` (token; tenta de
novo), `template_rejected` (template ausente, pausado ou com texto diferente) e `recipient_rejected`
(número sem WhatsApp ou que recusou). `sent` significa que a Meta **aceitou** a mensagem, não que ela
chegou.

**Privacidade:** a mensagem leva o `externalId` do cliente e passa pela Meta. Se o seu `externalId` é um
CPF ou outro dado pessoal, não cadastre esse canal.

## Cobrança: mensalidade, créditos e fatura

O tenant paga uma **mensalidade** com uma franquia de **créditos**; o que passar dela é **excedente**,
cobrado por crédito até um **teto** que o próprio tenant ajusta. O plano é comercial (definido por
seed/SQL, não pela API):

| Plano (`plan`) | Mensalidade | Créditos incluídos | Excedente por crédito | Teto de excedente padrão |
|---|---|---|---|---|
| `essencial` | R$ 990,00 | 500 | R$ 2,50 | R$ 990,00 |
| `profissional` | R$ 2.990,00 | 2.000 | R$ 2,00 | R$ 2.990,00 |
| `enterprise` | `contract_fee_brl` | `contract_credits` | `contract_overage_brl` | a mensalidade do contrato |

Créditos por tipo de trabalho: `query` 1, `analysis` 3, `multi_agent_analysis` 6, `optimization` 6,
`evaluation` 2, `backtest` 3, `execution` 20 e `data_query`/`data_ingestion` 0. A taxa de execução
(`EXECUTION_FEE_PCT`, 0,5% do valor) é sempre cobrada à parte e não entra no teto. O tenant `demo`
do seed é `profissional`.

```bash
ADMIN="Authorization: Bearer <chave com escopo admin>"            # as chaves da demo não têm admin
curl -s localhost:3000/api/billing/plan -H "$APP"
# → {"plan":"profissional","monthlyFeeBrl":"2990.00","includedCredits":2000,"overagePriceBrl":"2.00","overageCapBrl":"2990.00"}
curl -s "localhost:3000/api/billing/invoice?month=2026-12" -H "$APP"   # padrão: o mês corrente
curl -s "localhost:3000/api/billing/invoices?limit=12" -H "$APP"   # fechadas, mais novas primeiro (nextCursor)
curl -s -X PATCH localhost:3000/api/billing/overage-cap -H "$ADMIN" \
  -H 'Content-Type: application/json' -d '{"capBrl":"500.00"}'         # → o plano com o teto novo
```

- **Teto e bloqueio.** Antes de cada trabalho cobrável o CARINA reserva, num só script atômico no
  Redis, o pior caso do ponto de entrada (chat e AOP por cliente 6, `evaluation` 2, `backtest` 3,
  execução 20); depois do registro acerta para os créditos reais e, se o trabalho falha sem registro,
  estorna tudo. Bloqueia quando `créditos do mês + reserva > incluídos + floor(teto ÷ preço do
  excedente)`: 429 `overage_cap_reached` com `Retry-After` até o mês seguinte, sem executar nem
  cobrar. Teto 0 bloqueia só o excedente; dados (`data_*`) nunca são bloqueados. O teto é
  fail-closed: sem teto só com `overage_uncapped` (seed/SQL). Uma execução aprovada que bate no
  teto termina `failed` (`overage_cap_reached`), sem rodar; uma falha transitória da reserva (ex.:
  Redis fora) não encerra a execução, que é tentada de novo. No AOP o teto aparece como
  `quota_exceeded`.
- **Fatura.** Mês civil de São Paulo. `creditsUsed = Σ créditos`, `overageCredits = max(0,
  creditsUsed − incluídos)`, `overageBrl = overageCredits × preço`, `totalBrl = mensalidade +
  overageBrl + taxas de execução`, cada componente com 2 casas e o total igual à soma deles. O mês
  corrente é calculado na hora com o plano atual (`open`); um job do worker fecha cada mês 1 h depois
  da virada (`closed`, imutável: `invoice` só tem INSERT e SELECT), com o plano vigente no
  fechamento. Tenant sem uso recebe a mensalidade; suspenso também é fechado. Nada é faturado antes de
  `BILLING_START_MONTH` (padrão: o mês seguinte ao da migração): o mês corrente antes dele é 404 e
  não tem teto, e o mês anterior também é 404 até o job fechá-lo (até 1 h + `INVOICE_TICK_MS`
  depois da virada). Mês futuro é 422.
- **Escopos.** Leitura com `chat`; o teto só com `admin`, de R$ 0,00 a R$ 1.000.000,00 (2 casas;
  `null` é 422), e cada mudança grava um evento de auditoria só com o id da chave e os valores
  anterior e novo. `GET /api/usage` continua igual, com o preço de tabela por resolução.
- **Limitações.** Não há cobrança efetiva (boleto, Pix, cartão, nota fiscal), troca de plano pelo
  próprio tenant, pró-rata no meio do mês nem tela na web. `monthly_quota` deixou de ser limite de
  cobrança: é só um limite técnico opcional (0 = sem limite), contado em resoluções. Detalhes em
  [ARQUITETURA](docs/ARCHITECTURE.md#20-mensalidade-créditos-e-fatura-billing) e
  [decisões](docs/DECISOES-E-GARANTIAS.md#mensalidade-com-franquia-de-créditos-e-excedente).

## Exclusão dos dados de um cliente final (LGPD)

```bash
curl -X DELETE https://SEU_DOMINIO/api/clients/CODIGO_DO_CLIENTE -H "Authorization: Bearer CHAVE_ADMIN"
```

Exige uma chave com o escopo `admin` e **não tem volta**. Apaga carteira, transações, importações,
conversas, conhecimento, aprovações, execuções e alertas da pessoa, e tira o código dela dos AOPs e das
notificações guardadas. Na auditoria, o texto some e ficam a data, os agentes e os alertas de compliance,
sem ligação com a pessoa. A fatura não muda. A resposta traz o id interno e a data, que o CARINA guarda
como prova.

Com uma ação da pessoa em execução, a resposta é 409 `client_busy`: tente de novo em instantes. Exporte
antes o que a lei mandar guardar. Backups e dados já enviados a terceiros ficam de fora: veja as
[limitações](docs/DECISOES-E-GARANTIAS.md#limitações-da-exclusão).

## Arquitetura

```mermaid
flowchart LR
  web["Navegador<br/>apps/web (React + Vite)"]
  subgraph api["processo api"]
    rest["REST + WebSocket<br/>ApiKeyGuard, RateLimit, TenantContext"]
    graph["Orquestrador LangGraph.js<br/>classify → retrieve → especialistas → synthesize<br/>executor → approval (interrupt)"]
  end
  subgraph worker["processo worker"]
    jobs["Sync · ResumeWorker · Reconciliação · Monitor · AOPs · Notificações"]
  end
  pg[("PostgreSQL 17 + pgvector<br/>RLS FORCE · checkpoints do grafo")]
  redis[("Redis 7<br/>Streams · limites atômicos · tickets WS")]
  llm["LangChain.js<br/>OpenRouter → reservas → Groq<br/>(mock: determinístico)"]

  web -- "/api e /ws via nginx" --> rest --> graph
  graph --> llm
  graph --> pg
  rest -- "decisão → resume" --> redis
  redis --> jobs --> pg
  jobs -- "approval.executed" --> redis
  redis -- "inbox.events" --> rest
```

Uma ação irreversível segue este caminho: o executor propõe a ação e a proposta é validada; o
grafo grava a `approval_request` e para em `interrupt()`; uma chave com `inbox:decide` decide
(`SELECT … FOR UPDATE`); o `resume` vai ao Redis Streams depois do commit; o `ResumeWorker` retoma
o grafo, o nó `approval` relê o status no banco (o banco manda, não o evento) e `executeOnce`
grava `executed_action` com `INSERT … ON CONFLICT DO NOTHING`. Status, cobrança e auditoria
confirmam na mesma transação, e o painel recebe `approval_executed` pelo WebSocket do mesmo tenant
e cliente.

Os processos, os componentes e o fluxo detalhado estão em
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). As decisões, onde a implementação se afastou do
plano e os defeitos do Python que foram corrigidos estão em
[docs/DECISOES-E-GARANTIAS.md](docs/DECISOES-E-GARANTIAS.md). O desenho original está no
[spec da migração](docs/superpowers/specs/2026-11-11-migracao-typescript-design.md).

## Garantias provadas por testes

Os testes de integração e E2E rodam contra Postgres e Redis reais (no CI, `pgvector/pgvector:pg17`
e `redis:7-alpine`), conectados como `carina_app`, que é `NOSUPERUSER NOBYPASSRLS`. As principais:

- **Isolamento por RLS** entre tenants e entre clientes, com falha fechada fora de contexto:
  [`rls-isolation.int.spec.ts`](apps/api/test/database/rls-isolation.int.spec.ts).
- **Execução no máximo uma vez**, mesmo com `executeOnce` em paralelo, o mesmo `resume` entregue
  duas vezes ou por dois workers:
  [`inbox.int.spec.ts`](apps/api/test/inbox/inbox.int.spec.ts),
  [`resume.int.spec.ts`](apps/api/test/orchestrator/resume.int.spec.ts).
- **Ação desconhecida é irreversível** e exige aprovação:
  [`risk.spec.ts`](apps/api/src/modules/inbox/risk.spec.ts).
- **Cobrança e auditoria append-only**, e atômicas com o status da execução:
  [`migrations.int.spec.ts`](apps/api/test/database/migrations.int.spec.ts),
  [`billing.int.spec.ts`](apps/api/test/billing/billing.int.spec.ts).
- **Retomada entre tenants impossível** e eventos forjados não executam nada:
  [`orchestrator.int.spec.ts`](apps/api/test/orchestrator/orchestrator.int.spec.ts).
- **WebSocket**: ticket de uso único, e chave revogada ou tenant suspenso fecha o socket aberto:
  [`ws.e2e.spec.ts`](apps/api/test/chat/ws.e2e.spec.ts).
- **Limites atômicos** no Redis (50 reservas concorrentes com cota 10 → exatamente 10):
  [`limits.int.spec.ts`](apps/api/test/limits/limits.int.spec.ts).
- **Watchtower sem ReDoS**, com paridade com o Python:
  [`inspect-text.perf.spec.ts`](apps/api/src/modules/watchtower/inspect-text.perf.spec.ts).
- **O valor de um `place_trade` vem do servidor, não do modelo**: o executor cota o ativo
  (`MarketService.priceFor`), e um `valueBrl` incoerente do modelo não chega à aprovação nem à
  taxa (R$ 90,00 cobrados sobre R$ 3.000,00); sem cotação válida, nenhuma aprovação é criada:
  [`orchestrator.int.spec.ts`](apps/api/test/orchestrator/orchestrator.int.spec.ts) ("R-M7…"),
  [`trade-pricing.spec.ts`](apps/api/src/modules/agents/trade-pricing.spec.ts),
  [`market.service.spec.ts`](apps/api/src/modules/market/market.service.spec.ts).
- **Rotas de mercado** com escopo `market:read`, cobrança só após o sucesso e orçamento de
  chamadas ao provedor (cache negativo, 503 sem cobrança):
  [`market.e2e.spec.ts`](apps/api/test/market/market.e2e.spec.ts),
  [`market.service.spec.ts`](apps/api/src/modules/market/market.service.spec.ts).
- **Importação de arquivos**: os bytes saem do banco ao fechar o job (e a limpeza apaga os que
  sobrarem), `import_file` é isolada por RLS, nenhum conteúdo de linha chega a log, erro, auditoria
  ou evento, e reenviar o mesmo arquivo não duplica nem cobra de novo:
  [`imports.int.spec.ts`](apps/api/test/imports/imports.int.spec.ts) ("OFX de ponta a ponta…",
  "nenhum log, erro de linha, auditoria ou evento contém a descrição de uma transação da fixture"),
  [`imports.e2e.spec.ts`](apps/api/test/imports/imports.e2e.spec.ts) ("o mesmo arquivo de novo…"),
  [`rls-isolation.int.spec.ts`](apps/api/test/database/rls-isolation.int.spec.ts) ("tenant B não
  enxerga import_file de A…").
- **Benchmark SEAL BR**: catálogo e relatório sem gabarito (o relatório só traz contagens), escopo
  `eval:run`, cobrança só depois de corrigir (422 não cobra), cota (429 sem cobrança) e
  nenhuma resposta nos logs:
  [`evaluation.e2e.spec.ts`](apps/api/test/evaluation/evaluation.e2e.spec.ts),
  [`grading.spec.ts`](apps/api/src/modules/evaluation/grading.spec.ts).
- **Estratégias e backtest**: escopo `builder:run`, estratégia de outro tenant é 404, o backtest
  cobra uma vez e só no sucesso, e 404, 422, 502, 503 e 429 não cobram:
  [`builder.e2e.spec.ts`](apps/api/test/builder/builder.e2e.spec.ts),
  [`backtest.spec.ts`](apps/api/src/modules/builder/backtest.spec.ts).
- **Procedimentos agendados (AOPs)**: escopo `aops:manage`, AOP de outro tenant é 404, criar não
  cobra, o disparo manual responde 202, o worker grava a execução e o segundo no mesmo minuto é 409,
  e nenhum log contém a descrição:
  [`aops.e2e.spec.ts`](apps/api/test/aops/aops.e2e.spec.ts),
  [`aop-run.int.spec.ts`](apps/api/test/aops/aop-run.int.spec.ts),
  [`schedule.spec.ts`](apps/api/src/modules/aops/schedule.spec.ts).
- **Notificações**: escopo `notifications:manage`, segredo do webhook só na criação e na rotação,
  destino de outro tenant é 404, URL interna é 422, o ping chega ao receptor com assinatura válida,
  o segundo teste no minuto é 409, DNS que muda para endereço interno no envio é recusado sem
  conexão e o redirecionamento não é seguido:
  [`notifications.e2e.spec.ts`](apps/api/test/notifications/notifications.e2e.spec.ts),
  [`delivery.int.spec.ts`](apps/api/test/notifications/delivery.int.spec.ts),
  [`webhook.channel.spec.ts`](apps/api/src/modules/notifications/channels/webhook.channel.spec.ts). O
  WhatsApp exige opt-in, respeita o limite diário e só usa os templates publicados:
  [`whatsapp.channel.spec.ts`](apps/api/src/modules/notifications/channels/whatsapp.channel.spec.ts).
- **Mensalidade**: reservas concorrentes no limite do teto nunca passam dele, o contador ausente
  no meio do mês é semeado pelo banco, a fatura fechada não muda com novo uso nem com troca de
  plano, dois fechamentos concorrentes gravam uma fatura só, fatura de outro tenant é 404 e o teto
  só muda com `admin` (auditado):
  [`credits.int.spec.ts`](apps/api/test/billing/credits.int.spec.ts),
  [`credits.e2e.spec.ts`](apps/api/test/billing/credits.e2e.spec.ts),
  [`invoice.int.spec.ts`](apps/api/test/billing/invoice.int.spec.ts),
  [`subscription.e2e.spec.ts`](apps/api/test/billing/subscription.e2e.spec.ts).
- **Exclusão de cliente**: nem o código nem o id da pessoa sobram em tabela alguma, o vizinho e o
  homônimo de outro tenant ficam intactos e a fatura não muda:
  [`erasure.e2e.spec.ts`](apps/api/test/erasure/erasure.e2e.spec.ts).
- **Fluxo completo** pela fiação de produção:
  [`full-flow.e2e.spec.ts`](apps/api/test/flow/full-flow.e2e.spec.ts).

A tabela completa, com cada garantia e o nome do teste que a prova, está em
[Garantias provadas por testes](docs/DECISOES-E-GARANTIAS.md#garantias-provadas-por-testes).

## Como rodar os testes

Requisitos: Node 22.22.2 (`.nvmrc`) e pnpm 10 (`corepack enable`).

```bash
pnpm install
pnpm lint && pnpm typecheck
pnpm test                              # unidade: api, shared e web
pnpm --filter @carina/api test:int     # integração (Postgres + Redis reais)
pnpm --filter @carina/api test:e2e     # E2E da API (Supertest + WebSocket, LLM_MODE=mock)
pnpm --filter @carina/api test:cov     # unit + int + e2e com cobertura (limite: 80% de linhas em src/modules)
pnpm build
```

Integração e E2E precisam de Postgres com pgvector e Redis. Com Docker e sem nenhuma variável, o
harness sobe os dois via Testcontainers. Com serviços próprios (é o que o CI faz), aponte
`TEST_DATABASE_URL` (superusuário) e `TEST_REDIS_URL`. Os detalhes, incluindo
`TEST_DB_ICU_LOCALE`, estão em
[Como rodar os testes](docs/DECISOES-E-GARANTIAS.md#como-rodar-os-testes). O CI
([`ci.yml`](.github/workflows/ci.yml)) roda `typescript` e `compose-smoke`.

## Limitações e segurança

Esta é uma demo de portfólio, não um serviço pronto para produção. O que **não** está feito ou tem
limite conhecido:

- **Executores simulados.** Não há integração com corretora; a ordem é executada de mentira, ao
  preço de servidor.
- **O valor que define a taxa de execução ainda é afirmado pelo modelo em `transfer` e
  `rebalance`.** Ele é validado e conferido contra o payload quando possível, mas não há fonte de
  preço para eles. Em `place_trade` o preço vem do servidor (falha fechada: sem cotação fresca,
  não há aprovação), mas a taxa usa o valor que o aprovador viu, sem nova cotação na execução
  (vale até `APPROVAL_TTL_HOURS`), e não há calendário de feriados: um feriado parece pregão
  aberto e a cotação velha é recusada como `price_stale`.
- **Modo live de mercado sem teste no CI.** As fixtures de brapi.dev e BCB SGS foram reconstruídas
  da documentação (o sandbox de desenvolvimento não alcançava os provedores); rode
  `market:smoke` uma vez com rede para registrar respostas reais.
- **Live de mercado depende do plano da brapi.** Os padrões (1 ativo por requisição, 1 por vez)
  cabem no plano gratuito, mas `MARKET_QUOTE_MAX_AGE_MS` (5 min) precisa ser pelo menos o atraso
  do plano (~30 min no gratuito), senão toda ordem em pregão é recusada como `price_stale`; e um
  orçamento de 30 chamadas por minuto (rotas e preço, separados) protege, mas não confere, a cota
  mensal do token. Ver [Limitações conhecidas](docs/DECISOES-E-GARANTIAS.md#limitações-conhecidas-e-próximos-passos).
- **PII vai ao provedor de LLM no modo live**, e as conversas ficam nos checkpoints do LangGraph
  sem RLS e sem TTL (saem só com a [exclusão do cliente](#exclusão-dos-dados-de-um-cliente-final-lgpd)). A auditoria guarda a pergunta mascarada
  por padrões e a resposta só como digest.
- **Benchmark SEAL BR sem LLM-judge, sem histórico e sem tela.** A correção só confere a presença
  de fatos (uma resposta certa com outras palavras reprova); as submissões não são guardadas; o
  dataset é estático (42 casos no código); não há tela na web.
- **Sem API administrativa** para suspender tenant ou revogar chave; a revogação vale em até 60 s.
- **Cobrança só calculada.** A fatura é calculada e fechada, mas não há meio de pagamento, troca de
  plano pelo tenant, pró-rata nem tela; a fatura fechada usa o plano vigente no fechamento (não há
  histórico de planos).
- **Importação sem arquivo real.** OFX, CSV e a planilha da B3 foram reconstruídos da documentação
  pública; PDF SINACOR, `INVSTMTRS` e o resto estão em
  [Importação de arquivos](docs/DECISOES-E-GARANTIAS.md#importação-de-arquivos-fase-2-entrega-1).
- **Modo live sem teste automatizado**, Redis Streams sem `MAXLEN` e uma instância só exercitada.
- As chaves de demo são públicas, e o ticket do WebSocket vai na query string (vale 30 s e uma
  vez).
- **A chave de cifra das notificações do `docker-compose.yml` é PÚBLICA** (está neste
  repositório) e serve só para a demo: qualquer uso real precisa definir a sua
  `NOTIFICATIONS_ENCRYPTION_KEY` (`openssl rand -base64 32`).

A lista completa, com os próximos passos de engenharia em ordem de prioridade, está em
[Segurança](docs/DECISOES-E-GARANTIAS.md#segurança-o-que-saber-antes-de-expor) e
[Limitações conhecidas](docs/DECISOES-E-GARANTIAS.md#limitações-conhecidas-e-próximos-passos).

## Roadmap

**Fase 2 — produtos B2B:** importação de arquivos (OFX, CSV e planilhas da Área do Investidor B3
já feitos; notas de corretagem em PDF na entrega 2), AOPs, `builder` e os agentes restantes.
Dos seis, quatro de chat (strategist, tax, researcher e assessor_liaison, até 3 por pergunta) e o
categorizer (regras determinísticas na ingestão, sem LLM) estão feitos. O researcher responde só com a
base de conhecimento (sem web) e o assessor_liaison só redige (nada é enviado). O monitor de carteira também
está feito (alerta pela API, pelo WebSocket e pelas notificações), e o `evaluation` (benchmark SEAL BR) e o `builder` (estratégias e backtest) também, só pela API. Os AOPs (procedimentos agendados) também estão feitos, só pela API (o fim de cada disparo pode ser notificado).

**Fase 3 — integrações e remoção do Python (concluída):** notificações externas para o tenant: a entrega 1
(webhook assinado e e-mail SMTP, para os alertas do monitor, o fim dos AOPs e as ações executadas)
e a entrega 2 (WhatsApp por templates da Meta) estão feitas, e a versão Python e o job dela
no CI foram removidos.
