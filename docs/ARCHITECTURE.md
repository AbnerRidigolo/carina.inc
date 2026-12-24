# Arquitetura — CARINA

Este documento descreve o que está construído em `apps/`, `packages/` e `docker-compose.yml`. A
visão geral e a demo estão no [README](../README.md). As decisões, os defeitos do Python corrigidos
e as garantias com os testes que as provam estão em
[DECISOES-E-GARANTIAS.md](DECISOES-E-GARANTIAS.md). O
desenho original e as razões das decisões estão no
[spec da migração](superpowers/specs/2026-11-11-migracao-typescript-design.md). A versão Python
antiga foi removida e está no [histórico do Git](https://github.com/AbnerRidigolo/carina.inc/tree/cb08dcd/legacy/python); os caminhos `carina/…` citados aqui são dela.

## 1. Processos e implantação

| Processo | Entrada | O que roda |
| --- | --- | --- |
| `api` | `apps/api/src/main.ts` → `createApiApp()` | REST (`/api/*`), WebSocket do chat (`/ws/chat`, mesma porta), `InboxBroadcast`. Com `WORKERS_ENABLED !== "false"`, também os workers (útil em desenvolvimento, um processo só) |
| `worker` | `apps/api/src/main.worker.ts` → `createWorkerContext()` | `SyncWorker` (grupo `sync` em `jobs`), `ResumeWorker` (grupo `resumers` em `jobs`), `ImportWorker` (grupo `imports` em `jobs`), `ReconciliationJob` (timer de 60 s com lock Redis), `ImportCleanupJob` (timer de 5 min com lock Redis), `ErasureSweepJob` (timer de 10 min com lock Redis; ver [§21](#21-exclusão-de-um-cliente-final-erasure)), `StreamCleanupJob` (de hora em hora; ver [§11](#11-redis-streams)) e `MonitorJob` (timer de 10 min, só no pregão, com lock Redis; ver [§15](#15-monitor-de-carteira-monitor)) e `AopJob` (agenda a cada `AOP_TICK_MS` com lock Redis e consumidor do grupo `aops` em `jobs`; ver [§18](#18-procedimentos-agendados-aops)) e `NotificationJob` (envio a cada `NOTIFY_TICK_MS` com lock Redis e consumidor do grupo `notify` em `notifications`; ver [§19](#19-notificações-ao-tenant-notifications)). Força `WORKERS_ENABLED=true` e não abre porta |
| `migrate` | `prisma migrate deploy` (imagem `migrate`) | Migrações 0001–0009, escritas à mão, como `carina_migrator`. Roda uma vez |
| `seed` | `node dist/seed/seed.js` | Tenant `demo` (id fixo), duas chaves e três clientes sintéticos já sincronizados. Idempotente |
| `admin` | `node dist/admin/admin.js` (só no `docker-compose.prod.yml`) | Comandos do operador: criar, suspender e reativar tenants; criar, listar e revogar chaves. Como `carina_migrator`; roda e sai |
| `caddy` | `deploy/Caddyfile` (só no `docker-compose.prod.yml`) | HTTPS automático na frente do `web`; único serviço com portas publicadas |
| `web` | nginx (`apps/web/nginx.conf`) | SPA do Vite, proxy de `/api` e `/ws` para `api:3000`, cabeçalhos de segurança e CSP |

O bootstrap fica num lugar só ([`bootstrap.ts`](../apps/api/src/bootstrap.ts)): `main.ts` e os
testes de boot ([`health.e2e.spec.ts`](../apps/api/test/health/health.e2e.spec.ts),
[`full-flow.e2e.spec.ts`](../apps/api/test/flow/full-flow.e2e.spec.ts)) usam a mesma
`configureHttpApp`: body parser de 5 MB, adaptador `ws`, prefixo `/api`, CORS restrito ao
`WEB_ORIGIN` e `ProblemDetailsFilter` global.

Uma falha de boot sai no stderr com a stack e a cadeia de `cause`
([`boot-error.ts`](../apps/api/src/core/errors/boot-error.ts)). O `Env` é validado com Zod na
subida. Com `NODE_ENV=production`, `LLM_MODE` é obrigatória.

**Réplicas.** Várias instâncias de `api` são seguras: os limites ficam no Redis, cada processo
HTTP tem o seu tail de `inbox.events` e os turnos de chat são serializados por thread com lock
Redis. Várias instâncias de `worker` também: consumer groups, dedup por `eventId`, lock por
cliente no Sync, lock por tick na reconciliação e execução única garantida no banco. A demo usa
uma de cada.

## 2. Monorepo e fronteiras

```
packages/shared   Zod + tipos: ChatRequest/ChatEvent/ChatResponse, ApprovalView, UsageSummary,
                  SubscriptionPlan/Invoice/InvoicePage/OverageCapPatch, AuditEventView, NormalizedPosition/Transaction, StreamEvent, Problem, Money.
                  Sem dependência de Node; o web importa direto do fonte.
apps/api/src/core config (Env + models.yaml), context (TenantContext), database (PrismaService,
                  TenantPrismaService), redis (cache, streams, locks), logging (pino), errors
                  (DomainError → RFC 9457), http (body parser, adaptador ws)
apps/api/src/modules
  tenancy         hash de chaves, ApiKeyGuard, escopos, LiveKeyService, clientes
  limits          RateLimitGuard (janela deslizante) e QuotaService (cota mensal técnica
                  opcional, em resoluções), em Lua; a única definição do mês (São Paulo)
  llm             ModelFactory por papel, withFallbacks, limitador por provedor, embeddings, mock
  knowledge       ingestão de documentos (chunks, entidades, relações, embeddings) e busca híbrida
  agents          navigator, insight, predictor, risk, strategist, tax, researcher,
                  assessor_liaison, executor (prompt + schema + limites)
  orchestrator    grafo LangGraph, checkpointer Postgres, ResumeWorker
  inbox           risco, solicitações, decisão com trava, executores simulados, execução única,
                  reconciliação
  billing         planos e créditos por tipo de trabalho, reserva de créditos e teto de
                  excedente (Lua), fatura do mês (aberta e fechada, job de fechamento), fee sobre
                  valor executado e o resumo por resolução (preço de tabela) do /api/usage
  watchtower      flags de compliance e trilha de auditoria append-only (pergunta com PII
                  mascarada e truncada; resposta só como digest)
  chat            POST /chat, ticket do WS, ChatGateway, InboxBroadcast
  data-ingestion  API de ingestão em lote, gerador sintético, categorizer, SyncWorker
  imports         upload de OFX/CSV/XLSX B3, parsers, ImportWorker e ImportCleanupJob
  erasure         DELETE /clients/:clientId (LGPD) e ErasureSweepJob
  market          cotações, histórico e indicadores macro (brapi.dev + BCB SGS ou mock), cache no
                  Redis, rotas `/api/market/*` e `MarketService.priceFor` (preço de servidor)
  evaluation      benchmark SEAL BR: dataset estático, correção determinística e rotas
                  `/api/eval/*`
  builder         estratégias declarativas (Postgres, RLS), backtest determinístico e rotas
                  `/api/builder/*`
  aops            procedimentos agendados (Postgres, RLS): compilador, runner, AopJob e rotas
                  `/api/aops/*`
  health          /health e /ready (single-flight + cache curto)
```

As regras de fronteira são verificadas assim:

- Só `core/database` e `modules/tenancy` importam o `PrismaService` (sem RLS). É uma regra de
  ESLint, fixada por
  [`prisma-import-restriction.spec.ts`](../apps/api/src/core/database/prisma-import-restriction.spec.ts).
  O resto usa `TenantPrismaService`.
- Só `llm` fala com provedores de modelo. Só `agents` e `orchestrator` usam LangGraph.
- O SQL do conhecimento (pgvector, `WITH RECURSIVE`) é fixo e parametrizado, e fica num único
  `KnowledgeRepository`. **O LLM nunca gera SQL.**

## 3. Ciclo de vida de uma requisição

1. **`ApiKeyGuard`** (global). Aceita `Authorization: Bearer sk-live-…` ou `X-API-Key`. Confere o
   formato antes de ir ao banco e chama `resolve_api_key(sha256)`, uma função `SECURITY DEFINER`
   com `search_path = public, pg_temp`. Chave revogada ou tenant suspenso → 401. `@Public()` só em
   `/health` e `/ready`.
2. **Escopos.** Toda rota não pública declara `@RequireScopes` (todos) ou `@RequireAnyScope` (um
   deles): `chat`, `inbox:decide`, `data:write`, `market:read`, `eval:run`, `builder:run`, `aops:manage` e `admin`.
3. **`RateLimitGuard`.** Janela deslizante de 60 s por tenant (ZSET + Lua), com `Retry-After`.
   Falha fechado se o Redis cair.
4. **`TenantContext`** (AsyncLocalStorage). O `TenantPrismaService` abre uma transação por
   operação com `set_config('app.tenant_id', …, true)` e, quando há cliente fixado,
   `app.client_id`. O contexto é capturado **na chamada** do delegate, não no `await`.
5. **Erros.** `DomainError` → `application/problem+json` com `traceId`: 422 validação, 401, 403,
   404 (recurso de outro tenant, sem revelar que existe), 409 conflito, 429 e 503 com
   `Retry-After`. Mensagens internas não vão ao cliente.
6. **Logs.** nestjs-pino em JSON, com `tenantId` e `keyId` na linha da requisição. Mascara
   `authorization`, `x-api-key`, `cookie` e campos pessoais conhecidos, e não registra a query
   string. O `x-request-id` do cliente (que vira o `traceId`) só é aceito com até 128 caracteres
   de `[A-Za-z0-9._:-]`; senão, a API gera um uuid.

## 4. Dados e Row-Level Security

Papéis: `carina_migrator` é o dono e roda as migrações e o seed. `carina_app` é o papel de
runtime: `NOSUPERUSER NOBYPASSRLS`, sem acesso a `api_key`.

| Tabelas | Política |
| --- | --- |
| `usage_record`, `audit_event` | `tenant_id = app.tenant_id`; `carina_app` só tem `SELECT, INSERT` (append-only; o texto da auditoria só sai por `erase_client`, junto do cliente) |
| `client`, `approval_request`, `executed_action`, `position`, `transaction`, `import_job`, `import_file`, `portfolio_alert` | tenant igual; se `app.client_id` estiver fixado, o cliente também |
| `kg_document`, `kg_chunk`, `kg_entity`, `kg_relation`, `kg_mention` | **tenant E cliente obrigatórios**: sem `app.client_id`, nenhuma linha |
| `tenant` | leitura só do próprio tenant; a única escrita do `carina_app` é `set_overage_cap` (SECURITY DEFINER, só o teto do tenant fixado) |
| `invoice` | `tenant_id = app.tenant_id`; `carina_app` só tem `SELECT, INSERT` (fatura fechada imutável) |
| `client_erasure` | `tenant_id = app.tenant_id`; `carina_app` só tem `SELECT` (grava só `erase_client`) |
| `billing_config` | uma linha (`start_month`), leitura aberta; `carina_app` só tem `SELECT` |
| `api_key` | sem acesso para `carina_app`; só via `resolve_api_key` / `resolve_api_key_by_id` |
| schema `langgraph` | tabelas do checkpointer, sem RLS; o `thread_id` é `tenant:cliente:uuid`. O chat só usa threads do cliente do contexto (`assertThreadInContext`). O `ResumeWorker` lê o checkpoint pelos ids do evento, depois de conferir que tenant e cliente do evento batem com o prefixo do thread; a decisão de executar vem da `approval_request`, lida sob RLS no nó `approval` |

Todas as tabelas de dados usam `ENABLE` + `FORCE ROW LEVEL SECURITY`. Sem `app.tenant_id`,
`current_setting` devolve NULL e nada volta. Integridade entre tabelas:

- `executed_action` → `approval_request` usa FK composta `(tenant, cliente, id)`;
- `decided_by_key_id` só aceita chave do mesmo tenant (0003);
- `kg_relation` só liga entidades do mesmo cliente.

Dinheiro é `numeric(18,2)` e trafega como string decimal (`MoneySchema`). Quantidades usam
`numeric(24,8)`.

## 5. Conhecimento (pgvector)

- **Ingestão** (`KnowledgeService.ingestDocument`): chunks com embedding `vector(1024)` e `tsv`
  (português, coluna gerada); entidades com upsert por `(type, name)`; relações e menções. Tudo
  numa transação, com advisory lock por `(source, title)`. Reingerir o mesmo documento substitui
  os chunks.
- **Busca híbrida**: top-k vetorial (HNSW, cosseno) + top-k full-text, fundidos por RRF
  (`k = 60`), seguidos das entidades citadas nesses chunks e da vizinhança de até 2 saltos
  (`WITH RECURSIVE`, limitada). Cada trecho volta com `documentId` e `chunkId` para citação.
- Com pgvector ≥ 0.8, `SET LOCAL hnsw.iterative_scan = relaxed_order` evita que o filtro da RLS
  derrube o recall. Em versões antigas o `SET` falha dentro de um `SAVEPOINT` e a busca segue.
- **Sync** (`SyncWorker`, sem LLM): consome `data.ingested` e transforma posições e transações do
  cliente em documentos ("Carteira consolidada", "Fluxo de caixa 12 meses"), entidades (ativos,
  instituições, categorias) e relações. Um lock Redis por `(tenant, cliente)` serializa as
  sincronizações. Quem não pega o lock relança `SyncBusyError` e a entrega é repetida pelo
  reclaim.
- **Categorizer** (`data-ingestion/categorize.ts`, sem LLM): `IngestionService` chama
  `withInferredCategories` nos dois caminhos de upsert de transações, o que cobre a API de
  ingestão, a importação de arquivos e o seed. Ordem: (1) `kind` decide (`buy`, `sell`,
  `dividend`, `jcp` → `investimento`; `tax` → `impostos`; `fee` → `tarifas`); (2) regra de
  `impostos` (imposto, darf, iof); (3) as regras do Python (investimento, moradia, alimentação,
  transporte, saúde, lazer), com listas de palavra inteira e de trecho, sem acento e sem
  distinção de caixa; "mercado" solto ficou de fora (Mercado Livre e Mercado Pago não são
  alimentação). Sem regra, a categoria fica nula. Uma categoria enviada no item nunca é
  sobrescrita. Não detecta parcelas.

## 6. Modelos (`llm`)

- `config/models.yaml` define, por papel (`conversational`, `reasoning`, `embeddings`), um
  `primary` e uma lista `fallback`. `ModelFactory.forRole(role, { schema? | tools? })` aplica
  `withStructuredOutput`/`bindTools` em **cada** modelo e só depois encadeia com
  `withFallbacks()`. O primário roda com `maxRetries: 0`, para que um 429 passe logo para o
  próximo modelo.
- Limitador por provedor no Redis (padrão 20 req/min para modelos `:free`). Ele **falha aberto**
  se o Redis cair: protege a cota do provedor, não é fronteira de segurança.
- A cadeia inteira falhando vira `AllProvidersFailedError` (503 com mensagem genérica). Em
  streaming, o fallback só acontece antes do primeiro pedaço.
- `LLM_MODE=mock`: modelos determinísticos com responders por agente; embeddings por hash
  (1024 dimensões, normalizados). Em mock, uma saída fora do schema vira `ValidationError` (bug
  do responder). Em live, vira `AllProvidersFailedError`.
- A saída de todo agente é tratada como **não confiável**: schema Zod e depois limites (tamanho
  de listas e textos, `checkMoney`, formato do `place_trade`).

## 7. Orquestrador (LangGraph.js)

```mermaid
flowchart LR
  START --> classify --> retrieve
  retrieve -- "sem especialistas" --> respond
  retrieve -- "Send × N (paralelo)" --> specialist --> synthesize
  respond -- "wantsExecution" --> executor
  synthesize -- "wantsExecution" --> executor
  respond --> END
  synthesize --> END
  executor -- "irreversível" --> approval["approval (interrupt)"] --> END
  executor -- "read / reversível" --> END
```

- **`classify`** usa o papel `reasoning` com saída estruturada (`Plan`). A saída do modelo é
  revalidada (`normalizePlan`): ele pode desligar a execução, mas só liga `wantsExecution` se a
  própria pergunta tiver um verbo de execução. Se todos os modelos falharem, cai na heurística
  por palavras-chave (`heuristic.ts`).
- **Limite de custo na classificação**: no máximo **3 especialistas por turno**
  (`MAX_SPECIALISTS`), tanto na heurística quanto em `normalizePlan`, na ordem fixa do plano:
  insight, risk, predictor, strategist, tax, researcher, assessor_liaison (não é a ordem do enum).
  Termos curtos ou ambíguos casam só como palavra inteira. A palavra solta "ir" ficou de fora de
  propósito (é também o verbo): "IRPF", "imposto de renda" e "declaração de IR" acionam o `tax`,
  um "IR" sozinho não.
- **`retrieve`** faz a busca híbrida no conhecimento do cliente.
- **Especialistas** (insight, predictor, risk, strategist, tax, researcher, assessor_liaison)
  rodam em paralelo via `Send`, no máximo 3 por turno. A falha de um vira `{agent, error}` no
  estado, e a síntese menciona a análise que faltou. Todos têm prompt com o aviso de conteúdo não
  confiável. A saída dos que têm schema (predictor, risk, strategist, tax e assessor_liaison) é
  limitada por `refine` (`output-limits.ts`); o researcher (como o insight, ambos em texto) não tem `refine` e só
  é cortado por `MAX_OUTPUT_CHARS`/`MAX_RESULT_CHARS`:
  - **strategist** (`reasoning`, `StrategyPlan`: alocação alvo que soma 100 ± 0,5, marcos com
    probabilidade 0..1) e **tax** (`reasoning`, `TaxAdvice`: IR estimado ≥ 0 e `consultAccountant`)
    estimam e recomendam; não executam (propostas vão ao Executor);
  - **researcher** (`conversational`, texto) responde **só com a base de conhecimento**, cita as
    fontes pelo título e diz quando a base não tem a resposta. Não há busca web nem gravação na base;
  - **assessor_liaison** (`conversational`, `AssessorBrief`: 1 a 5 perguntas e o que cada uma
    revela do cliente em `sharedData`) **só redige**; nada é enviado (canais são da fase 3).
  O filtro do `agent_result` aceita qualquer `SpecialistName`. Na cobrança, um turno com `tax` no
  plano é `optimization` (R$ 30,00), como no Python; os demais turnos seguem pelo número de agentes.
  Na web, `AgentCard` tem um cartão por
  schema; o do assessor mostra todo `sharedData` (extras em "Outros dados compartilhados" e o que
  falta é sinalizado com "Não informado o que esta pergunta revela.").
- **`respond` / `synthesize`**: o Navigator produz a resposta final (em streaming de `token`).
- **`executor`** gera uma `ActionProposal` validada. `classifyRisk`: `READ` executa direto,
  `REVERSIBLE` executa, e **qualquer outra ação é `IRREVERSIBLE`**. Para uma ação irreversível o
  nó grava a `approval_request` com id determinístico (hash de thread, **turno**, ação e
  payload): idempotente entre as tentativas do mesmo turno, e a mesma ordem pedida em outro turno
  vira outra aprovação. O `turn` é um contador do estado, incrementado pelo `classify`. A chamada
  de modelo fica fora do nó que pausa. Em `transfer` e `rebalance`, o `valueBrl` da proposta é afirmado pelo
  modelo; quando o payload traz um valor explícito ou quantidade × preço unitário, ele tem de
  bater. Em `place_trade` com código de ativo válido o valor é do servidor (ver
  [Mercado](#9-mercado-market)). Ordem do nó para essa ação: (1) calcula o id da aprovação sobre a
  proposta do modelo, antes de enriquecer; (2) `InboxService.lookup(id)`: se a aprovação já existe
  (reexecução do nó no mesmo turno), usa o payload e o valor gravados e não cota de novo; (3)
  senão `MarketService.priceFor`; (4) `priceTrade` enriquece o payload e calcula o valor; (5)
  `InboxService.request` grava a aprovação. Falha na cotação: nenhuma aprovação.
- **`approval`** chama `interrupt({ approvalId })`. Na retomada, o valor do `resume` é só um
  sinal: o nó relê a aprovação no banco e só chama `executeOnce` se ela estiver `approved`.
- O estado por thread fica no `PostgresSaver`, no schema `langgraph`, criado pela migração 0005.
  O `carina_app` lê e grava checkpoints, mas não cria objetos nesse schema. O histórico é
  cortado: o checkpoint guarda as últimas 40 mensagens, os nós passam as últimas 20 aos agentes, e
  cada chamada ao modelo usa as últimas 12.
- Um turno por thread de cada vez: um lock Redis por thread dá 409 `thread_busy`. Um thread que
  aguarda aprovação pendente dá 409. Uma espera já resolvida no banco (rejeitada ou vencida com o
  `resume` perdido, ou aprovada com execução já terminal: `succeeded`, `failed`, `needs_review`) é
  curada no próximo turno pelo caminho do `resume`, sem executar nada. Aprovada sem execução dá 409
  "sendo retomada"; com execução `started`, 409 "em andamento".

## 8. Aprovação e execução única (`inbox`)

1. **Decisão** (`POST /api/inbox/:id/decision`, escopo `inbox:decide`). Numa transação:
   `SELECT … FOR UPDATE`, confere que está `pending` e não vencida (senão 409) e grava status,
   `decided_by_key_id`, `decided_at` e `reason`. **Depois do commit** publica `resume` em `jobs`.
2. **`ResumeWorker`**: fixa o `TenantContext` a partir do evento, valida o thread
   (`tenant:cliente:uuid`) contra o evento e retoma o grafo. `NotFound` é terminal (ACK); um
   conflito transitório é repetido pela reentrega. Se o thread não espera aquela aprovação e ela
   está `approved` há mais de 2 min (a carência cobre a janela entre gravar a linha e gravar o
   checkpoint), ela é **órfã**: `closeOrphan` grava `executed_action` como `needs_review` e um
   `audit_event` `orphan:<ação>`, sem executar e sem cobrar.
3. **`executeOnce`**: `INSERT executed_action(status='started')`. Se houver conflito, outro
   worker já executou e este para. Depois chama o executor registrado e, numa **mesma
   transação**, grava `succeeded`, `usage_record(execution)` e `audit_event`. Se a cobrança ou a
   auditoria falharem, tudo reverte e a linha vira `needs_review`. A garantia é **no máximo uma
   vez**: efeitos externos não cabem numa transação do banco.
4. **`ReconciliationJob`** (a cada 60 s, lock por tick):
   - vence as solicitações pendentes expiradas e retoma o grafo como rejeitado;
   - republica `resume` para aprovações `approved` sem `executed_action` há mais de 2 min; depois
     de 1 h, com backoff de 15 min por aprovação e um aviso sem payload. A reconciliação nunca
     fecha uma aprovação sozinha (não sabe se o thread a espera); a órfã verdadeira é fechada pelo
     worker ao receber o republish;
   - marca `started` há mais de 5 min como `needs_review`, que **nunca é reexecutado**.

   Os tenants vêm de `active_tenant_ids()` (`SECURITY DEFINER`) e cada um é processado sob RLS
   como `carina_app`.
5. **Notificação**: `approval.executed` vai para `inbox.events`. O `InboxBroadcast` de cada
   processo HTTP faz tail do stream e repassa o evento só aos sockets do mesmo tenant e cliente.

**Tipo de trabalho e preço de tabela** ([`pricing.ts`](../apps/api/src/modules/billing/pricing.ts)).
O que é faturado são os créditos de cada `usage_record` e a taxa de execução
([§20](#20-mensalidade-créditos-e-fatura-billing)); o `price_brl` abaixo continua gravado só como
preço de tabela do `GET /api/usage`:

- o tipo de trabalho do chat vem dos agentes do plano: com `tax` (ou `tax_optimizer`,
  `rebalancer`) → `optimization` R$ 30,00, como no Python; senão nenhum → `query` R$ 1,50; um →
  `analysis` R$ 7,50; dois ou mais → `multi_agent_analysis` R$ 15,00;
- `execution` custa R$ 75,00 + `round_half_up(valor × EXECUTION_FEE_PCT / 100, 2)`, com taxa
  padrão de 0,5% (a taxa, `fee_brl`, é a parte que entra na fatura);
- cada lote de ingestão é um `data_ingestion` de R$ 0,05 (0 crédito).

## 9. Mercado (`market`)

Dois consumidores do mesmo `MarketService`, ambos no processo **api**: as rotas
`GET /api/market/quotes`, `/history/:symbol` e `/macro` (escopo `market:read`, cobrança
`data_query` (0 crédito; R$ 0,05 de tabela) por chamada bem-sucedida, inclusive acerto de cache, sem reserva da cota
mensal) e o nó `executor` do grafo, que chama `MarketService.priceFor` para o `place_trade`
durante o turno de chat. O **worker** só retoma o grafo depois da decisão: a retomada reexecuta o
nó `approval`, que lê o valor já gravado na aprovação e nunca cota. O módulo de núcleo
([`market-core.module.ts`](../apps/api/src/modules/market/market-core.module.ts), sem rotas) é
importado pelo `OrchestratorModule` (o grafo depende do serviço na injeção) e por isso também
existe no `WorkerModule`; só o `MarketModule` da API monta o controller.

- **Provedores.** `MARKET_MODE=live`: brapi.dev (cotações e histórico) e BCB SGS (quatro
  indicadores macro); `mock` (padrão fora de produção, explícita em produção): provedor
  determinístico com a tabela `MOCK_PRICES`. As chamadas passam por um fetch seguro (timeout,
  limite de bytes, só a origem configurada, resposta validada com Zod). Para caber nos planos da
  brapi, as cotações vão em lotes de `MARKET_BRAPI_MAX_SYMBOLS_PER_CALL` símbolos (padrão 1) e as
  requisições à brapi passam por uma fila no processo (`MARKET_PROVIDER_CONCURRENCY`, padrão 1);
  um lote que falha derruba a busca inteira (sem resultado parcial). Com `BRAPI_TOKEN`, a URL base
  tem de ser `https`.
- **Cache no Redis**, com o modo no prefixo (`market:<modo>:quote|history|macro`): cotação 60 s,
  histórico 600 s, macro 3600 s; o envelope é validado e a expiração é medida pelo `CLOCK`.
  Cotação com `source` de outro modo é ignorada, e o `priceFor` a recusa. Símbolo que o provedor
  não devolve fica 60 s como ausente (cache negativo). Redis fora do ar não impede o preço: ele
  vem do provedor.
- **Orçamento de chamadas ao provedor** (janela fixa de 1 minuto no Redis, por modo): as rotas
  consomem `MARKET_PROVIDER_MAX_CALLS_PER_MIN` (esgotado → 503 `market_data_busy` com
  `Retry-After`, sem cobrança; Redis fora → 502) e o `priceFor` tem um orçamento separado,
  `MARKET_PRICE_MAX_CALLS_PER_MIN` (esgotado → `price_unavailable`; Redis fora → segue sem
  orçamento). Acerto de cache e `macro` não consomem. Um terceiro orçamento, o do monitor de
  carteira (`MARKET_MONITOR_MAX_CALLS_PER_MIN`, padrão 10, chave `market:<modo>:budget:monitor:<minuto>`),
  é usado só por `monitorQuotes` e nunca esgota o das rotas nem o do `priceFor` (ver [§15](#15-monitor-de-carteira-monitor)).
- **Frescor de `priceFor`.** Mercado aberto (pregão de B3 de segunda a sexta, 10h–18h em
  America/Sao_Paulo, sem calendário de feriados): cotação de até `MARKET_QUOTE_MAX_AGE_MS`
  (5 min; no live, ajuste para pelo menos o atraso do plano da brapi). Fechado: até
  `MARKET_CLOSED_MAX_AGE_DAYS` (5 dias). No mock o estado é sempre `open`.
  Cotação em cache velha provoca uma única nova busca; ainda velha → `price_stale`.
  Falha fechada em todo o resto: `price_unavailable`, `unknown_asset`, preço zero recusado e o
  símbolo da cotação tem de ser igual ao do ativo da ordem. Um `place_trade` fora do formato
  cotável também falha como `price_unavailable` no próprio nó, sem aprovação.
- **Taxa.** A taxa de execução é calculada sobre o `valueBrl` gravado (o que o aprovador viu);
  não há nova cotação na execução.

## 10. Importação de arquivos (`imports`)

O tenant sobe OFX, CSV ou a planilha da Área do Investidor B3 em
`POST /api/clients/:clientId/imports` (multipart, escopo `data:write`; `GET` com escopo `chat`).
O parse é assíncrono e o arquivo não fica guardado depois dele. Desenho completo e decisões no
[spec da importação](superpowers/specs/2026-11-16-importacao-arquivos-design.md).

```
web/tenant ── POST /imports (multipart) ──► api
   api: limite 10 MB → detecta/valida formato → SHA-256 → INSERT import_job (queued)
        + INSERT import_file (bytes)  [mesma transação, RLS]
        → XADD jobs import.requested  → 202 {job}
worker: consome import.requested → UPDATE status queued→parsing (claim atômico, claim_token novo)
        → lê bytes → parser (worker_threads, 30 s, 512 MB) → itens normalizados + erros por linha
        → IngestionService em lotes de 1000 (source "import") → stats/errors
        → status done|failed + DELETE import_file  [mesma transação, com o claim_token]
        → publica import.progress / import.finished em inbox.events → WebSocket do tenant+cliente
```

- **API** (`ImportsService`). Recusas síncronas, sem gravar nem cobrar: arquivo vazio ou formato não
  reconhecido/incoerente com `format` (422), maior que 10 MB (413), mais de 5 jobs `queued`/`parsing`
  do cliente (429, `Retry-After: 30`). A unicidade `(tenant_id, client_id, file_sha256)` faz o mesmo
  arquivo devolver o job existente (200) se ele está `queued`, `parsing` ou `done`; se está
  `failed`, o MESMO job é reenfileirado (202, opções novas, `errors`/`stats` zerados, bytes
  regravados), sujeito ao teto de 5 ativos. O `fileName` guarda só o nome-base, até 120 caracteres.
  Auditoria `import.created`, sem nome de arquivo nem conteúdo.
- **`import_job`** (0007): `status` (`queued`, `parsing`, `done`, `failed`), `format`, `options`
  (JSONB, campos do upload), `stats`, `errors` (até 100 `{ row, field?, code, message }` com
  mensagem fixa por código), `failure_code`, `progress_at` (último avanço do parse) e
  `claim_token` (0008). O job nunca é apagado.
- **`import_file`** (0007): `(import_job_id, tenant_id, client_id, bytes bytea, created_at)`, com
  `CHECK (octet_length(bytes) <= 10 MB)`, FK composta com cascata e RLS por tenant e cliente (as
  mesmas políticas de `import_job`). Fica separada para manter `import_job` leve e para "não sobrou
  byte" ser verificável com uma consulta.
- **Worker** (`ImportWorker`, processo `worker`). Consome `import.requested` no grupo `imports` do
  stream `jobs`. O claim (`queued` → `parsing`) é um `UPDATE` atômico que grava um `claim_token`
  novo; reentrega ou segundo consumidor não tomam o job. O parse roda numa `worker_threads` que é
  encerrada aos 30 s e tem a heap limitada a 512 MB por padrão, ajustável por `IMPORT_PARSE_MAX_HEAP_MB` (`resourceLimits` do V8 mais um vigia de `getHeapStatistics()`, que vale mesmo sob `--max-old-space-size`; os dois viram `limit_exceeded`). Posições da B3 substituem as `source = "import"` das
  instituições do arquivo (por instituição, sob advisory lock por cliente; fotografia mais antiga
  que a gravada não substitui nada e as linhas viram `stale_snapshot`; instituição com linha de
  posição recusada só recebe o upsert, sem apagar nada); as transações vão em lotes
  de 1000 pelo `IngestionService` (cada lote é um `data_ingestion` de R$ 0,05 e dispara o
  `data.ingested` do Sync). `touchProgress` e `finish` só valem com o `claim_token` do claim.
- **Eventos**. `import.requested { importJobId }` em `jobs`; `import.progress { importJobId, stage,
  processed, total }` e `import.finished { importJobId, status }` em `inbox.events`, que o
  `InboxBroadcast` repassa como `import_progress` / `import_finished` só aos sockets do mesmo tenant
  e cliente, sem ler o banco. Nenhum evento leva nome de arquivo nem conteúdo.
- **Limpeza** (`ImportCleanupJob`, timer de 5 min, lock Redis `imports:cleanup`). `import_file` com
  mais de 1 h é apagada e o job vira `failed` (`expired`); job `parsing` sem progresso há mais de
  15 min vira `failed` (`stuck`) e a `import_file` é apagada. Os tenants com trabalho vêm de
  `import_cleanup_tenant_ids()` (`SECURITY DEFINER`, migração 0008, devolve só ids, como
  `active_tenant_ids`); cada tenant é processado sob RLS como `carina_app`. Cada job fechado ganha
  auditoria `import.finished:failed` e um `import.finished` para a web.
- **Defesa contra arquivo hostil**: XLSX com soma descompactada ≤ 50 MB, ≤ 50 entradas, razão de
  compressão limitada e recusa de DTD/entidades; OFX/CSV com ≤ 100 000 linhas, ≤ 64 colunas e linha
  ≤ 64 KB. Estourar um limite vira `failed` com código fixo.

## 11. Redis Streams

| Stream | Produtores | Consumidores |
| --- | --- | --- |
| `jobs` | decisão e reconciliação (`resume`), ingestão (`data.ingested`), upload de importação (`import.requested`) | grupos `resumers` (ResumeWorker), `sync` (SyncWorker) e `imports` (ImportWorker) |
| `inbox.events` | inbox (`approval.created`, `approval.executed`), importação (`import.progress`, `import.finished`), monitor (`monitor.alert`) | `InboxBroadcast` (tail, sem grupo) |
| `notifications` | monitor (`notification` `monitor.alert`), AOPs (`aop.finished`), grafo (`action.executed`), todos depois do COMMIT e em melhor esforço | grupo `notify` (`NotificationEnqueuer`, no `NotificationJob`), criado em `$` |

- O consumo usa `XREADGROUP BLOCK 5000`, com `XACK` só depois do sucesso.
- O reclaim pega mensagens paradas há 60 s (`XAUTOCLAIM`). Depois de 5 entregas, a mensagem vai
  para `<stream>.dlq` com o erro: primeiro o `XADD` na DLQ, depois o `XACK`.
- Dedup: `SET dedup:<stream>:<eventId> NX EX 86400`.
- Os eventos são validados com Zod (`StreamEvent`) ao publicar e ao consumir. Uma entrada
  inválida vai direto para a DLQ.
- **Limpeza** (`StreamCleanupJob`, de hora em hora, lock `streams:cleanup`): `XTRIM MINID` por idade
  (`inbox.events` 1 dia, `jobs` e `notifications` 7, DLQs 30), sem passar da primeira entrada que algum
  grupo não leu ou não confirmou; um grupo atrasado gera aviso. Também remove dos grupos os consumidores
  parados há mais de 1 dia e sem pendências.
- O tail resolve o id inicial uma vez (`XREVRANGE`) e avança o cursor. Assim não perde evento
  entre dois `BLOCK`s.

## 12. WebSocket do chat

1. `POST /api/ws/ticket` (escopo `chat`, corpo `{ clientId }`) devolve um ticket de 30 s, preso
   ao tenant, à chave e ao cliente.
2. `GET /ws/chat?ticket=…` com upgrade. O ticket é consumido com `GETDEL` (uso único). Se for
   inválido, vencido ou reutilizado, o servidor fecha com 4401.
3. Cada mensagem é um `ChatRequest` estrito (o mesmo schema do REST). Antes de cada turno o
   servidor revalida chave, escopo e tenant por id (`LiveKeyService`, cache de até
   `API_KEY_REVALIDATE_TTL_MS`) e aplica rpm e cota vigentes. A mesma revalidação roda a cada
   heartbeat: um socket ocioso cuja chave foi revogada (ou o tenant suspenso) deixa de receber o
   push da inbox, recebe `error unauthenticated` e fecha com 4401.
4. Eventos: `plan`, `agent_started`, `token`, `agent_result`, `approval_required`,
   `approval_executed`, `import_progress`, `import_finished`, `portfolio_alert`, `done` (com `usage` e `compliance`) e `error` (`code` + `traceId`).
5. Códigos de fechamento: 4401 (não autorizado ou vida máxima `WS_MAX_CONNECTION_MS`
   vencida), 4408 (ocioso, 10 min), 1009 (mensagem grande demais) e 1001 (desligamento). Há
   heartbeat por ping.
6. Se o cliente desconectar no meio de um turno, o turno termina em segundo plano, para a
   aprovação não ficar órfã, e o lock é liberado.

## 13. Configuração

Todas as variáveis estão documentadas em [`.env.example`](../.env.example) e validadas por
[`env.ts`](../apps/api/src/core/config/env.ts). As principais:

- `DATABASE_URL` (`carina_app`), `MIGRATION_DATABASE_URL` (só migrações e seed) e `REDIS_URL`;
- `LLM_MODE` e as chaves dos provedores;
- `MARKET_MODE` (obrigatória em produção), `BRAPI_TOKEN`, `BRAPI_BASE_URL`, `BCB_SGS_BASE_URL`,
  `MARKET_FETCH_TIMEOUT_MS`, `MARKET_MAX_RESPONSE_BYTES`, `MARKET_QUOTE_MAX_AGE_MS`,
  `MARKET_CLOSED_MAX_AGE_DAYS`, `MARKET_BRAPI_MAX_SYMBOLS_PER_CALL`, `MARKET_PROVIDER_CONCURRENCY`,
  `MARKET_PROVIDER_MAX_CALLS_PER_MIN`, `MARKET_PRICE_MAX_CALLS_PER_MIN` e
  `MARKET_MONITOR_MAX_CALLS_PER_MIN`;
- `MONITOR_INTERVAL_MS`, `MONITOR_MAX_SYMBOLS_PER_TICK` e `MONITOR_MOVE_THRESHOLD_PCT` (monitor de carteira);
- `AOP_TICK_MS` (ciclo da agenda dos AOPs; padrão 300 000, mínimo 60 000);
- `BILLING_START_MONTH` (primeiro mês faturado, `YYYY-MM`; vazio = `billing_config.start_month`)
  e `INVOICE_TICK_MS` (volta do fechamento das faturas; padrão 600 000, mínimo 60 000)
  ([§20](#20-mensalidade-créditos-e-fatura-billing));
- `NOTIFY_MODE` (obrigatória em produção), `NOTIFY_TICK_MS` (padrão 10 000, mínimo 1 000),
  `NOTIFY_ALLOW_PRIVATE_NETWORKS` (recusada em produção), `NOTIFICATIONS_ENCRYPTION_KEY`
  (obrigatória em produção) e `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`,
  `SMTP_PASSWORD`, `SMTP_FROM`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BASE_URL`,
  `WHATSAPP_TEMPLATE_PREFIX`, `WHATSAPP_DAILY_LIMIT` (notificações, [§19](#19-notificações-ao-tenant-notifications));
- `WORKERS_ENABLED`, `WEB_ORIGIN`, `EXECUTION_FEE_PCT` e `APPROVAL_TTL_HOURS` (o rpm vem do
  tenant);
- `WS_MAX_CONNECTION_MS` e `API_KEY_REVALIDATE_TTL_MS`.

## 14. Testes

| Projeto | Onde | Infra |
| --- | --- | --- |
| `unit` | `apps/api/src/**/*.spec.ts`, `packages/shared`, `apps/web` (jsdom + MSW) | nenhuma |
| `int` | `apps/api/test/**/*.int.spec.ts` | Postgres + pgvector e Redis reais; um banco por execução |
| `e2e` | `apps/api/test/**/*.e2e.spec.ts` | idem, com app Nest real (Supertest + `ws`) e `LLM_MODE=mock` |

- Os projetos rodam em sequência (`sequence.groupOrder`).
- Cada arquivo tem um DB lógico do Redis próprio
  ([`redis-dbs.ts`](../apps/api/test/setup/redis-dbs.ts)).
- A cobertura (`test:cov`) mede `src/modules/**` com limite de 80% de linhas.
- O CI roda tudo com PG17 (`en_US.utf8`). Localmente, `TEST_DB_ICU_LOCALE=en-US` reproduz a
  ordenação de texto do CI.

## 15. Monitor de carteira (`monitor`)

Avisa quando um ativo da carteira de um cliente tem um movimento forte no dia, sem depender de
alguém perguntar no chat. É determinístico: sem LLM, sem texto gerado, sem cobrança e sem
auditoria. Desenho no [spec](superpowers/specs/2026-11-21-monitor-carteira-design.md).

```text
MonitorJob (worker; na api só com WORKERS_ENABLED) a cada MONITOR_INTERVAL_MS
  → pregão aberto? (marketStateAt)  não → ciclo vazio
  → lock Redis monitor:tick (com heartbeat)  já tomado → ciclo pulado
  → monitor_tenant_ids() (SECURITY DEFINER) → watch list de cada tenant, sob RLS
  → união ordenada dos símbolos, em rodízio (cursor monitor:<modo>:cursor), até MONITOR_MAX_SYMBOLS_PER_TICK
  → MarketService.monitorQuotes (cache de 60 s + orçamento próprio)
  → detectMove → INSERT em portfolio_alert (uma transação por alerta, ON CONFLICT DO NOTHING)
  → depois do commit, monitor.alert em inbox.events → InboxBroadcast → portfolio_alert no WebSocket
```

- **Ciclo.** `setInterval` com `unref` de `MONITOR_INTERVAL_MS` (padrão 600 000, mínimo 60 000), só
  com `WORKERS_ENABLED !== "false"`; o `stop` espera o ciclo em andamento. Lock Redis `monitor:tick`
  com heartbeat: outra réplica com o lock → ciclo pulado; lock perdido → ciclo abortado. Redis fora
  → ciclo pulado. Uma falha num tenant é logada (só ids) e não impede os demais.
- **Tenants e carteiras.** `monitor_tenant_ids()` (migração 0009, mesmo desenho de
  `import_cleanup_tenant_ids`) devolve só ids de tenants não suspensos com posição de investimento
  com código de ativo; cada tenant é lido sob `TenantContext.run`, como `carina_app`.
- **Rodízio.** Até `MONITOR_MAX_SYMBOLS_PER_TICK` símbolos por ciclo (padrão 10, igual ao
  orçamento do monitor × símbolos por chamada do plano padrão). O cursor `monitor:<modo>:cursor` para
  logo antes do primeiro símbolo que ficou sem tentativa por falta de orçamento; símbolo que o
  provedor não conhece conta como feito e não trava o rodízio. O cursor leva o modo na chave: um
  Redis compartilhado entre mock e live não faz um modo retomar do ponto do outro.
- **Cotações.** `MarketService.monitorQuotes`, pelo cache de 60 s e pelo terceiro orçamento
  (`MARKET_MONITOR_MAX_CALLS_PER_MIN`). Orçamento esgotado → o ciclo para sem erro e o rodízio
  retoma no próximo. Erro do provedor num lote (`MarketDataUnavailableError`: 401/403/5xx,
  formato inválido, rede) → o lote conta como tentado: os lotes já buscados ficam, os seguintes
  seguem e o rodízio passa por ele (log `warn` só com a contagem e o nome do erro); um símbolo
  ruim não trava o monitor de todos os tenants. Redis fora → ciclo pulado (o orçamento falha
  fechado).
- **Cota real.** Toda chamada do monitor conta na mesma cota do token da brapi que as rotas e o
  preço usam: com os padrões (10 símbolos a cada 10 min, ~8 h de pregão) são cerca de 480 chamadas
  por dia e ~10 mil por mês, e cada ciclo dispara até 10 requisições em sequência, que sem token
  disputam o limite por IP com as rotas e o preço. Dimensione `MONITOR_MAX_SYMBOLS_PER_TICK`,
  `MONITOR_INTERVAL_MS` e `MARKET_MONITOR_MAX_CALLS_PER_MIN` pelo plano.
- **Regra** (`detectMove`, função pura). Alerta quando `|changePct| ≥ MONITOR_MOVE_THRESHOLD_PCT`
  (inteiro de 1 a 50, padrão 5; limite inclusivo, comparado exatamente em BigInt). Só vale cotação
  do mesmo dia de São Paulo que o pregão do ciclo (`updatedAt`) e com idade de até
  `MARKET_QUOTE_MAX_AGE_MS` (a regra de frescor do `priceFor` em pregão), com `source` do modo
  atual; o `marketState` da cotação não entra, porque o `monitorQuotes` o preenche pelo relógio.
  Assim o fechamento de ontem (feriado, ativo sem negócio hoje, atraso do provedor) não vira
  alerta "de hoje". `|changePct| ≥ 100000` é descartado (não cabe em `numeric(9,4)`).
- **Dado** (`portfolio_alert`, migração 0009). RLS com `FORCE`; FK composta `(tenant, cliente)` com
  cascade; único `(tenant, cliente, ativo, dia de São Paulo, sentido)`, então no máximo um alerta
  por dia e sentido. `carina_app` só tem `SELECT` e `INSERT`. Cada alerta é inserido numa
  transação própria: um insert que falha não aborta os outros.
- **Entrega.** Depois do commit, o job publica `monitor.alert` em `inbox.events` (melhor
  esforço; só o que foi inserido). O `InboxBroadcast` não lê o banco e envia o evento
  `portfolio_alert` só aos sockets da chave `(tenant, cliente)`.
- **Rota** `GET /api/clients/:clientId/alerts` (escopo `chat`, sem cobrança). `limit` de 1 a 50
  (padrão 20), cursor por keyset (cursor inválido → 422), mais novo primeiro. Cliente de outro
  tenant → 404.
- **Web.** Painel "Alertas da carteira" ([`apps/web/src/features/alerts/`](../apps/web/src/features/alerts)):
  busca a lista ao abrir, recebe os novos pelo WebSocket no topo (anunciados numa região
  `aria-live="polite"`) e mostra um texto fixo e neutro ("hoje" só quando o dia do alerta é hoje
  em São Paulo, senão "em DD/MM"), com o aviso de que não é recomendação de investimento.
- **LGPD.** Os logs levam só ids e contagens. O alerta guarda só ativo, variação e preço público.

## 16. Benchmark SEAL BR (`evaluation`)

Bateria de 42 perguntas (tributação, CVM, Open Finance, produtos e macro) com correção
determinística, portada de `carina/data_engine/evaluation.py`. Só roda no processo
**api**; não há job nem worker. Desenho no [spec](superpowers/specs/2026-11-23-evaluation-design.md).

```text
GET  /api/eval/cases?category=   → catalog(category)           (pergunta, sem gabarito; grátis)
POST /api/eval/submit            → evaluate(answers) → quota.reserve(tenant)
                                    → credits.reserve(2)   (teto → cota devolvida, 429)
                                    → billing.record(evaluation, clientId nulo) → credits.settle
                                      (falhou → quota.refund + credits.release e repassa o erro)
                                    → relatório (só contagens) + usage { evaluation, "5.00" }
```

- **Escopo e guards.** As duas rotas exigem `eval:run`; passam pelos guards globais na mesma ordem
  das demais rotas (ApiKeyGuard, depois RateLimitGuard). O submit também reserva 1 unidade da cota
  técnica (`QuotaService`, só se `monthly_quota` > 0) e 2 créditos, DEPOIS de corrigir: 422 não
  reserva; cota esgotada ou teto de excedente atingido → 429 com `Retry-After`, sem cobrança; se a
  cobrança falha, as reservas são devolvidas (uma falha do estorno só vai para o log, com ids). O
  catálogo não reserva nada.
- **Dataset e gabarito.** [`dataset.ts`](../apps/api/src/modules/evaluation/dataset.ts) fica só na
  API: `packages/shared` tem apenas a visão pública (`EvalCaseView`: id, categoria, dificuldade e
  pergunta), porque ele vai para o bundle da web. O relatório também não leva texto do gabarito:
  cada caso traz `factsTotal`, `factsMatched` e `forbiddenHits` (contagens), score, `passed` e as
  flags de compliance. O Python devolvia as descrições dos fatos; aqui elas não saem da API.
- **Correção.** [`grading.ts`](../apps/api/src/modules/evaluation/grading.ts): `normalize`
  (minúsculas, `,` → `.`, NFKD sem marcas, espaços colapsados), fatos por substring de alternativas,
  afirmações proibidas, `inspectText` do Watchtower como `complianceFlags` e média de 4 casas com o
  mesmo desempate do `round` do Python. Execução parcial é permitida (1 a 42 respostas, até 20 000
  caracteres cada, id no formato `^[a-z0-9-]{1,64}$`, conferido no objeto cru para recusar
  `__proto__` e não repetir o id no erro); caso inexistente é 422 com até 10 ids e "e mais K".
- **Cobrança.** `evaluation` (2 créditos; R$ 5,00 de tabela) por submissão, registrada DEPOIS de corrigir, com
  `clientId` nulo (o benchmark é do tenant, não de um cliente). 403, 422 e 429 não cobram.
- **LGPD.** Respostas e gabarito nunca vão para log, erro ou auditoria: o corpo só é lido pelo
  motor, e os erros e logs levam ids e contagens.

## 17. Estratégias e backtest (`builder`)

Estratégias declarativas e um backtest determinístico, portados de
`carina/builder/`. Só roda no processo **api**; não há job nem worker. Desenho no
[spec](superpowers/specs/2026-11-25-builder-design.md).

```text
POST /api/builder/strategies               → StrategyCreateSchema → repo.create(tx)   (201; grátis)
GET  /api/builder/strategies               → repo.list(tx)                            (grátis)
GET  /api/builder/strategies/:id           → repo.get(tx, id)  (404 se não for do tenant; grátis)
POST /api/builder/strategies/:id/backtest?range=
     → range (HistoryRangeSchema, padrão 1y) → repo.get (404)
     → MarketService.history(symbol, range)   (503 orçamento, 502 provedor)
     → runBacktest(...)                       (422 histórico insuficiente / fechamento ≤ 0)
     → quota.reserve(tenant) → credits.reserve(3)   (cota ou teto: 429 sem cobrança)
     → billing.record(backtest, clientId nulo) → credits.settle
       (falhou → quota.refund + credits.release e repassa o erro)
     → resultado + usage { backtest, "7.50" }
```

- **Escopo e guards.** As quatro rotas exigem `builder:run`, com os guards globais na ordem das
  demais. Criar, listar e ler não cobram nem reservam cota ou créditos.
- **Dado.** A tabela `strategy` (migração 0010) fica sob RLS com FORCE por tenant, com CHECKs que
  espelham o schema; o [`StrategyRepository`](../apps/api/src/modules/builder/strategy.repository.ts)
  recebe a `tx` do `TenantPrismaService`. O limite de 100 estratégias por tenant é conferido na
  mesma transação, sob um lock consultivo por tenant, então criações simultâneas não passam dele.
- **Motor.** [`backtest.ts`](../apps/api/src/modules/builder/backtest.ts) é puro: o sinal do dia
  `t-1` decide a posição do dia `t` (sem lookahead); o `sma_cross` compra quando a média rápida é
  **estritamente maior** que a lenta, calculada em aritmética inteira exata (BigInt) sobre as
  strings de preço, e um empate significa fora da posição; fechamento menor ou igual a zero é
  recusado (422), porque dividiria por zero nos retornos. A volatilidade é o desvio-padrão
  populacional dos retornos diários vezes a raiz de 252, com arredondamento a 4 casas.
- **Ordem da cobrança.** Tudo o que pode falhar por motivo do cliente ou do provedor (estratégia,
  histórico, motor) roda ANTES da reserva da cota e dos créditos; só o sucesso reserva e cobra
  `backtest` (3 créditos; R$ 7,50 de tabela), uma vez, com `clientId` nulo. Antes até do histórico, uma pré-checagem sem I/O recusa
  (422) o `range` que não comporta as barras da estratégia, para não gastar o orçamento do provedor. Os erros do mercado são os mesmos das rotas
  `/api/market/*` (mapeados pelo filtro global de erros de domínio).
- **LGPD.** Os logs levam só ids, `kind` e contagens (nunca o nome da estratégia).

## 18. Procedimentos agendados (`aops`)

Procedimentos em linguagem natural, compilados em `{ agentes, agenda }` e executados pelo worker.
Portados de `carina/b2b/aops.py`. Desenho no [spec](superpowers/specs/2026-11-25-aops-design.md).

```text
POST  /api/aops              → AopCreateSchema → repo.count ≥ 50? 422 (antes do LLM)
                               → AopCompiler.compile (LLM → heurística)
                               → repo.create(tx, now) (last_fire_at = previousFire)
                               → repo.unknownClientIds         (201 + unknownClientIds; sem cobrança)
GET   /api/aops, /api/aops/:id → repo.list / repo.get                      (404 se não for do tenant)
PATCH /api/aops/:id          → { enabled } → repo.setEnabled(now)         (404 se não for do tenant)
                               (ligar: last_fire_at = GREATEST(last_fire_at, previousFire))
POST  /api/aops/:id/run      → repo.get (404) → desligado? 409 aop_disabled
                               → Redis SET aop:manual:<id> NX PX 60000
                                 (409 manual_run_too_soon + Retry-After)
                               → publica aop.run_requested em `jobs`      (202 { fireAt })
GET   /api/aops/:id/runs     → repo.get (404) → repo.listRuns (cursor, limit 1..50, padrão 20)

AopJob (worker; na api só com WORKERS_ENABLED) a cada AOP_TICK_MS
  → lock Redis aops:tick → aop_tenant_ids() (SECURITY DEFINER) → AOPs habilitados, sob RLS
  → isDue (fuso de São Paulo) → claimFire (UPDATE condicional em last_fire_at) → AopRunner.run
aop.run_requested (grupo `aops` de `jobs`) → AopRunner.run com o fireAt do pedido, sem claimFire
```

- **Escopo e guards.** As seis rotas exigem `aops:manage`, com os guards globais na ordem das
  demais. O [`AopsModule`](../apps/api/src/modules/aops/aops.module.ts) traz o controller e o
  compilador e importa o `AopsCoreModule` (repositório, runner e `AopJob`); o responder `aop_compiler`
  do modo mock entra no registry do `LlmModule` ao subir.
- **Compilador.** O modelo `reasoning` responde com schema; a saída é não confiável: agentes fora da
  lista (inclusive `executor` e `navigator`) são descartados, nomes do Python são mapeados,
  deduplica, ordena como o chat e corta em 3; agenda fora da faixa usa a da heurística. Qualquer falha
  do modelo cai na heurística; sem agente em nenhuma das duas → 422 com a lista de agentes. A
  descrição vai numa mensagem `human` isolada, nunca no prompt de sistema. O log da falha do modelo
  leva só o nome e o código do erro (a mensagem de um erro de parse traz a saída do modelo).
- **Dado.** Tabelas `aop` e `aop_run` (migração 0011) sob RLS com FORCE por tenant, com CHECKs que
  espelham o schema (inclusive `work_type` restrito ao `WorkTypeSchema`); limite de 50 AOPs por
  tenant, conferido na transação sob lock consultivo e, antes, numa contagem barata da rota que
  recusa sem chamar o LLM.
  `aop_run` tem único `(aop_id, client_id, fire_at)`, o que torna a execução idempotente.
- **Agenda.** A hora é a de São Paulo (UTC-3 fixo, sem horário de verão); `previousFire` calcula o
  último disparo e `claimFire` só deixa um worker ganhá-lo. O AOP nasce com `last_fire_at` no último
  horário agendado e religar o avança até ele (`GREATEST`), então o primeiro disparo é sempre o
  PRÓXIMO horário: criar na terça um AOP de sexta não roda pela sexta anterior, e religar depois de
  semanas não roda o horário perdido. É no máximo uma vez: se o worker cai
  depois do `claimFire`, aquele horário não roda de novo (sem cobrança dupla).
- **Disparo manual.** Não usa `claimFire` nem mexe em `last_fire_at`, então não consome o disparo
  agendado pendente. O `fireAt` do evento (o instante do pedido) vira `aop_run.fire_at`; a reentrega
  do evento cai no único de `aop_run` e não cobra de novo. O `fireAt` que cai no `.000` de um minuto
  cheio ganha +1 ms, para nunca ser igual a um horário agendado. O 409 do minuto
  (`manual_run_too_soon`) é do Redis (`SET NX PX` atômico) e só vale depois de o AOP existir e estar
  ligado (desligado → 409 `aop_disabled`); se a publicação falha, o guard é desfeito.
- **Execução.** O `AopRunner` roda cada cliente em sequência: reserva 1 unidade da cota técnica
  e 6 créditos por cliente (cota esgotada ou teto de excedente atingido → `skipped/quota_exceeded`
  dele e dos seguintes: o teto reusa o código, que o CHECK de `aop_run` limita), roda os agentes em
  paralelo (falha de um vira `{ failed: true }`; todos falham → `failed/agents_failed`, cota e
  créditos devolvidos, sem cobrança), e grava numa transação `usage_record` (`classifyWork` dos agentes), `audit_event` no
  Watchtower e o `aop_run`. O Executor nunca é usado.
- **`client_not_found`.** Cliente que sumiu entre a criação e a execução não gera `aop_run` (o
  `client_id` é FK não nula para `client`): aparece só no log (contagens) e no resumo do worker. Na
  criação, o 201 já avisa em `unknownClientIds` os ids que não existem no tenant (aceitos assim mesmo).
- **Falha por cliente.** Um erro inesperado num cliente (inclusive na busca dele) custa só aquele
  cliente (`error` no resumo, cota devolvida); os seguintes rodam.
- **LGPD.** Logs só com ids, agentes e contagens (nunca a descrição, o nome nem o externalId).

## 19. Notificações ao tenant (`notifications`)

Webhook assinado, e-mail e WhatsApp para o **tenant** (nunca para o cliente final), com os eventos
`monitor.alert`, `aop.finished` e `action.executed`.
Desenho no [spec](superpowers/specs/2026-11-27-notificacoes-design.md) e, para o WhatsApp, neste
[outro](superpowers/specs/2026-12-23-whatsapp-design.md).

```text
POST   /api/notifications/destinations          → DestinationCreateSchema
         webhook: checkWebhookUrl (https; http só fora de produção; sem usuário:senha)
                  → resolvePublic(host) (todo IP público; erro de DNS também) senão 422 fixo
                  → generateWebhookSecret → seal (AES-256-GCM) → repo.createDestination
                  (lock consultivo, limite 10 → 422)                 (201 + secret, única vez)
         email:   repo.createDestination                             (201, sem secret)
         whatsapp: optIn: true obrigatório → repo.createDestination (opt_in_at = now())  (idem)
GET    /api/notifications/destinations[/:id]    → repo.list / repo.get    (404 entre tenants)
PATCH  /api/notifications/destinations/:id      → schema estrito { enabled?, events?, name? }
                                                  (url, emails, phone, kind ou chave extra → 422)
DELETE /api/notifications/destinations/:id      → 204 (entregas vão junto, cascade)
POST   /api/notifications/destinations/:id/rotate-secret → só webhook (outro → 422), 200 { secret }
POST   /api/notifications/destinations/:id/test → lockDestination (FOR UPDATE) → lastTestAt < 60 s?
                                                  409 test_too_soon + Retry-After
                                                  → enqueue(ping, data = {}) direto, sem stream (202)
GET    /api/notifications/deliveries            → ?destinationId&status&cursor&limit (1..50, 20);
                                                  sem payload, mais novas primeiro

produtor (depois do COMMIT) → `notifications` (evento `notification`, kind + data + occurredAt)
  → grupo `notify`: NotificationEnqueuer → tenant suspenso? descarta
    → destinos ligados que assinam o kind → clientExternalId (RLS) → enqueue ON CONFLICT DO NOTHING
NotificationJob a cada NOTIFY_TICK_MS → lock notify:tick → purgeOld (> 30 dias)
  → notification_due_tenant_ids() em ordem sorteada → por tenant: expireStale (> 24 h)
    → claimDue (parte justa: ceil(100 / N), no máximo 20; posse 5 min; COMMIT)
  → um pool de 5 envios para todas as reivindicadas, tenants intercalados (teto 100 por volta)
    (whatsapp: sentSince(24 h) >= WHATSAPP_DAILY_LIMIT → failed/daily_limit, sem envio)
  → complete (fencing por attempts)
```

- **Escopo e módulos.** As sete rotas exigem `notifications:manage` (sem backfill para chaves
  existentes; o seed dá o escopo à chave app da demo). O
  [`NotificationsModule`](../apps/api/src/modules/notifications/notifications.module.ts) traz o
  controller e importa o `NotificationsCoreModule` (repositório, canais, cifra, enfileirador e job),
  que o `WorkerModule` importa sozinho. Nada é cobrado.
- **Dado.** `notification_destination` e `notification_delivery` (migrações 0012 e 0017) sob RLS com FORCE
  por tenant e CHECKs que espelham o contrato; único `(destination_id, event_id)` (a reentrega do
  stream não duplica); `notification_due_tenant_ids()` e `notification_purge_old()` são as únicas
  entradas sem tenant fixado (SECURITY DEFINER). Desde a migração 0013, o expurgo nunca apaga
  entrega de 30 dias ou menos, qualquer que seja o corte pedido pela aplicação.
- **Payload.** `{ eventId, type, occurredAt, clientExternalId, data }`, igual no webhook e no e-mail, sem
  `tenantId`; `data` é copiado do evento (`action.executed` leva só o nome da ação).
- **Webhook.** `POST` JSON com `X-Carina-Event-Id`, `X-Carina-Timestamp` e
  `X-Carina-Signature: v1=<hex HMAC-SHA256(segredo, "<ts>.<corpo>")>`. A cada envio o host é
  resolvido de novo, todo IP precisa ser público, e a conexão vai ao IP validado (o `lookup` da
  requisição o devolve: sem DNS rebinding); sem redirecionamento (3xx → `http_4xx`), timeout de 10 s
  para resolução + requisição (DNS sem resposta → `timeout`) e no máximo 64 KB da resposta lidos. A
  resolução é pelo c-ares (A e AAAA, fora do threadpool do libuv; `localhost` → loopback); na
  criação, 5 s de prazo (estourou → 422). A URL gravada é a normalizada (`URL.href`). O segredo fica
  selado no banco e só é aberto na hora do envio; o `rotate-secret` vale na hora (uma entrega em
  andamento pode sair com o segredo antigo).
- **E-mail.** `nodemailer`, texto puro em português, um modelo por tipo, todos os endereços em `To`;
  sem `SMTP_HOST` → `failed/config_missing`; STARTTLS exigido quando há usuário.
- **WhatsApp.** Cloud API da Meta, um número da CARINA para todos os tenants, só mensagens de template
  (os quatro corpos estão em `whatsapp-templates.ts`, com as variáveis nomeadas). Valores com espaços
  colapsados e até 128 caracteres; timeout de 10 s, sem redirecionamento, 64 KB lidos. O `error.code`
  da resposta decide: limites → tenta de novo; token (`provider_auth`) → tenta de novo e loga erro;
  template (`template_rejected`) → falha e loga erro; destinatário (`recipient_rejected`) → falha. 2xx
  é sempre `sent`, mesmo com corpo ilegível. Sem token → `failed/config_missing`.
- **Tentativas.** 2xx → `sent`; retentável (timeout, rede, 5xx, 408, 429, SMTP 4xx) → nova tentativa
  em 1 min, 5 min, 30 min e 2 h, `failed` na 5ª; definitivo (outro 4xx, 3xx, `blocked_address`,
  `config_missing`, SMTP 5xx) → `failed`. Destino desligado depois de enfileirar →
  `failed/destination_disabled`; `pending` com mais de 24 h → `failed/expired`.
- **`NOTIFY_MODE=mock`** (padrão fora de produção): os canais não abrem conexão e registram o envio
  num coletor em memória.
- **Logs.** Só ids, tipos, códigos e o host do webhook; nunca a URL completa, e-mails, número, segredo ou
  payload. No WhatsApp, também o código de erro da Meta.

## 20. Mensalidade, créditos e fatura (`billing`)

Mensalidade com franquia de créditos, excedente até um teto por tenant e fatura mensal calculada
pelo CARINA. Desenho no [spec](superpowers/specs/2026-12-01-mensalidade-design.md) (as decisões do
§7 valem como requisito).

```text
GET   /api/billing/plan                   → SubscriptionService.plan  (chat)
                                            planTerms(tenant) + effectiveCapBrl (null só se uncapped)
GET   /api/billing/invoice?month=YYYY-MM  → InvoiceService.get        (chat; padrão: mês corrente)
         futuro/malformado → 422 · corrente antes de BILLING_START_MONTH → 404
         corrente → computeInvoice(plano ATUAL, monthLines)  (open, closedAt null)
         passado  → invoice fechada (closed) ou 404
GET   /api/billing/invoices?cursor=&limit= → InvoiceService.list      (chat; 1..50, padrão 20)
PATCH /api/billing/overage-cap { capBrl }  → SubscriptionService.setOverageCap   (admin)
         schema estrito (0..1000000.00, 2 casas; null/número/chave extra → 422)
         → tx: set_overage_cap(cap) (FOR UPDATE; devolve o anterior) + audit_event (billing)

ponto de cobrança → QuotaService.reserve (só se monthly_quota > 0)
  → CreditsService.reserve(pior caso)    EVAL: chave ausente? → SUM(credits) do mês, SET NX
                                          créditos + reserva > incluídos + floor(teto ÷ preço)?
                                            → 429 overage_cap_reached + Retry-After (próximo mês)
  → trabalho → usage_record(credits, fee_brl) → settle(real, mês do created_at)
  → falhou sem registro → release (estorno integral)
InvoiceJob a cada INVOICE_TICK_MS → lock billing:invoice-tick → billing_tenants_to_close()
  → por tenant (RLS): meses de max(início, criação) até o último fechável (1 h após a virada)
  → InvoiceService.close → INSERT invoice ON CONFLICT (tenant_id, month) DO NOTHING
```

- **Planos.** [`plans.ts`](../apps/api/src/modules/billing/plans.ts): `essencial` R$ 990,00 / 500
  créditos / R$ 2,50 por crédito excedente / teto padrão R$ 990,00; `profissional` R$ 2.990,00 /
  2.000 / R$ 2,00 / R$ 2.990,00; `enterprise` lê `contract_fee_brl`, `contract_credits` e
  `contract_overage_brl` do tenant (obrigatórios por CHECK; teto padrão = a mensalidade, limitada a
  R$ 1.000.000,00). O plano é comercial: muda por seed/SQL, não pela API. O seed deixa o `demo` em
  `profissional`.
- **Créditos.** [`credits.ts`](../apps/api/src/modules/billing/credits.ts): `query` 1, `analysis` 3,
  `multi_agent_analysis` 6, `optimization` 6, `evaluation` 2, `backtest` 3, `execution` 20,
  `data_query` e `data_ingestion` 0. Cada `usage_record` grava `credits` no INSERT (o peso vigente);
  a fatura soma o gravado, nunca recalcula. A taxa de execução (`fee_brl`) é sempre cobrada e não
  entra no teto.
- **Teto (fail-closed).** `overage_cap_brl` de 0 a 1.000.000,00; o trigger da 0014 põe o padrão do
  plano quando ele vem NULL. Sem teto só com `overage_uncapped = true` (seed/SQL; a API mostra
  `overageCapBrl: null`); teto NULL sem isso é recusado pelo CHECK e, se aparecer, é erro, nunca
  "sem teto". Teto 0 bloqueia só o excedente. O `PATCH` (escopo `admin`) grava pela função
  `set_overage_cap` (migração 0015), a única escrita do `carina_app` em `tenant`: muda só o teto do
  tenant fixado e desliga `overage_uncapped`; o evento de auditoria (canal `billing`) entra na mesma
  transação, só com o id da chave e os valores anterior e novo (`sem_teto` quando não havia teto).
  Mudança de teto ou de plano vale na reserva seguinte (sem cache).
- **Reserva.** [`credits.service.ts`](../apps/api/src/modules/billing/credits.service.ts): contador
  `credits:<tenant>:<YYYY-MM>` no Redis (TTL 40 dias); reserva, comparação e soma num único script,
  então réplicas concorrentes nunca passam do limite. Pior caso por ponto de entrada: chat e AOP por
  cliente 6, `evaluation` 2, `backtest` 3, execução 20. Depois do registro, `settle` acerta para o
  real no mês do `created_at` (reserva no dia 31 e registro no dia 1: estorna no mês da reserva e soma
  no do registro); sem registro, `release` estorna tudo. O contador só decide o bloqueio; a fatura
  vem sempre do banco.
- **Execução e AOP.** A execução reserva os 20 créditos logo DEPOIS de reivindicar a cerca
  `executed_action` (e antes do executor): só quem venceu a cerca toca o contador. Teto atingido →
  `failed` com `code: overage_cap_reached`, sem rodar o executor nem cobrar (a ordem aprovada não
  executa semanas depois; o assessor aprova de novo depois de subir o teto). Uma falha transitória
  da reserva (ex.: Redis fora) desfaz a cerca e relança: a execução é tentada de novo. Uma retomada
  concorrente que perdeu a cerca e não acha mais `executed_action` (o vencedor acabou de desfazê-la)
  também relança (`ApprovalConflictError`), em vez de gravar `skipped`: o thread segue esperando e
  a retomada seguinte (reconciliação) executa. Um thread que já tenha terminado com `skipped` sem
  execução e a aprovação `approved` vira `needs_review` na retomada seguinte, passada a carência.
  No AOP, o teto aparece como `skipped/quota_exceeded`.
- **Fatura.** [`invoice-math.ts`](../apps/api/src/modules/billing/invoice-math.ts): mês civil de São
  Paulo (`monthKey`/`monthRange`, uma só definição); `creditsUsed = Σ credits`, `overageCredits =
  max(0, creditsUsed − includedCredits)`, `overageBrl = overageCredits × preço`, `executionFeesBrl =
  Σ fee_brl`, `totalBrl = mensalidade + overageBrl + executionFeesBrl`, em decimal exato; cada
  componente é arredondado a 2 casas e o total é a soma deles (o CHECK de `invoice` confere). Linhas
  por tipo de trabalho (quantidade, créditos, taxas).
- **Aberta e fechada.** O mês corrente é calculado na hora com o plano atual (`open`). O mês M fecha
  na primeira volta do `InvoiceJob` depois de 1 h do início de M+1 (carência para registros em voo),
  com o plano vigente no fechamento (não há histórico de planos: uma troca na primeira hora de M+1,
  ou um fechamento atrasado, usa o plano novo). Idempotente pelo único `(tenant_id, month)`; tenant
  sem uso recebe a mensalidade; suspenso também é fechado. `invoice` só tem SELECT e INSERT para o
  `carina_app`: a fatura fechada não muda com uso tardio nem troca de plano. Até o fechamento, o
  mês anterior ainda é 404: até 1 h + `INVOICE_TICK_MS` depois da virada (a carência mais a espera
  pela próxima volta do job; 1 h 10 min com o padrão).
- **Início.** `BILLING_START_MONTH` (env) ou `billing_config.start_month` (o mês seguinte ao da
  migração 0014). Nenhuma fatura antes dele nem antes do mês de criação do tenant (mensalidade
  inteira, sem pró-rata); o mês corrente antes do início é 404 e também não tem teto (o
  `CreditsService` lê o mesmo início, em cache de 60 s por processo; a reserva ainda soma). Sem
  isso, o mês da implantação, não faturado, seria bloqueado pelo histórico de antes do deploy (o
  backfill da 0014). `BILLING_START_MONTH` anterior a `billing_config.start_month` gera um aviso no
  log na primeira leitura: meses com histórico de antes do deploy passariam a ser cobrados e a ter
  teto (a dica `$(date +%Y-%m)` do README é só para demo).
- **Troca de plano (operador).** O plano muda só por SQL. Para o tenant receber o teto padrão do
  plano novo, zere o teto na mesma instrução (o trigger `tenant_default_cap` preenche):
  `UPDATE tenant SET plan = 'profissional', overage_cap_brl = NULL WHERE id = '<tenant>';`. Isso
  SOBRESCREVE um teto que o tenant tenha definido pelo `PATCH /api/billing/overage-cap`; sem o
  `overage_cap_brl = NULL`, o teto atual é mantido. Num tenant com `overage_uncapped = true` o teto
  NULL continua "sem teto" (desligue `overage_uncapped` junto para receber o padrão). Vale na reserva
  seguinte e na fatura aberta; a fatura de um mês já fechado não muda.
- **Implantação (runbook).** A 0014 faz o backfill de `usage_record.credits` num UPDATE da tabela
  inteira, que segura `ACCESS EXCLUSIVE` em `usage_record` (o `ALTER TABLE` da mesma migração) até o
  fim da transação: nesse tempo nenhuma resolução é gravada. Em tabelas grandes, rode a migração numa
  janela de manutenção. A 0016 tira o `DEFAULT 0` de `credits` (só catálogo, sem reescrever a
  tabela): todo INSERT precisa gravar os créditos (hoje só `BillingService.record`).
- **`monthly_quota`.** Deixou de ser limite de cobrança: continua como limite técnico opcional
  (0 = sem limite, o padrão), contado em resoluções pelo `QuotaService`, nos mesmos pontos. O 429
  por quantidade só existe se ele for maior que 0.
- **Limitações.** Sem cobrança efetiva (boleto, Pix, cartão, nota fiscal), sem troca de plano pelo
  tenant, sem pró-rata, sem tela na web e sem cobrança do monitor por cliente.

## 21. Exclusão de um cliente final (`erasure`)

`DELETE /api/clients/:clientId` (escopo `admin`) chama `erase_client` (SECURITY DEFINER, migração 0018),
que faz tudo numa transação, sob o `app.tenant_id` da requisição:

1. trava a linha de `client` (`FOR UPDATE`): toda gravação nova que a referencie espera, e depois falha
   pela FK;
2. com `executed_action` em `started`, para e devolve `executing` (409 `client_busy`);
3. troca `audit_event.query` por `[eliminado]` e zera o digest; apaga as entregas que citam o código; tira o
   código de `aop.client_ids`, ou apaga o AOP que só tinha essa pessoa;
4. apaga as conversas em `langgraph.*` pelo prefixo `tenant:cliente:` do `thread_id` (índice próprio);
5. apaga `client`: a cascata leva o resto, e `usage_record`/`audit_event` ficam com `client_id` nulo;
6. grava `client_erasure` (só ids e data).

**Gravação tardia.** Só os checkpoints não têm FK. O `ErasureSweepJob` chama `sweep_erased_threads` a cada
10 min para os excluídos nos últimos 7 dias. O `NotificationEnqueuer` lê o cliente com `FOR KEY SHARE`,
para nenhuma entrega nascer com o código de alguém já apagado.

**Restauração.** O `deploy/restaurar.sh` migra a cópia e, com a lista de `client_erasure` do banco em uso,
chama `erase_client` com `p_replay` antes de trocar os bancos. Nesse modo uma execução `started` não
impede (é um resto do passado) e o registro é gravado mesmo sem o cliente na cópia.
