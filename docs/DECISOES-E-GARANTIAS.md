# Decisões, garantias e limitações — CARINA

Este documento reúne o material de referência que o [README](../README.md) resume: as decisões de
arquitetura, os defeitos do Python que foram corrigidos, cada garantia com o teste que a prova, os
pontos de segurança e as limitações conhecidas. A descrição dos processos e dos componentes está em
[ARCHITECTURE.md](ARCHITECTURE.md).

## Decisões de arquitetura

| Tema | Decisão | Alternativas descartadas (motivo) |
| --- | --- | --- |
| Organização | Monorepo **pnpm workspaces** | Nx (configuração demais para o tamanho); repositórios separados (tipos duplicados) |
| Backend | **NestJS 12** (ESM, Node 22.22.2 fixado em `.nvmrc`) | Express/Fastify puros (organização toda manual) |
| Frontend | **React + Vite** | Next.js (peças demais ao lado do NestJS); Angular |
| Dados transacionais | **PostgreSQL 17 + Prisma 7** (driver adapter `pg`) | Tudo no FalkorDB (não serve para dado transacional) |
| Conhecimento | **pgvector no mesmo Postgres**, grafo em tabelas, isolamento por **RLS** | Neo4j Community (sem controle de acesso por papel); FalkorDB (SSPL, ecossistema JS fraco) |
| Agentes | **LangGraph.js** com `interrupt()` e checkpointer Postgres | Vercel AI SDK (sem pausa durável pronta); Mastra (licença `ee/`) |
| Modelos | **LangChain.js** com `withFallbacks()` por papel; embeddings NVIDIA | LiteLLM (só Python); misturar LangChain com AI SDK |
| Cache, limites, eventos | **Redis**: TTL, sorted set + Lua (limites e cota atômicos), **Streams** com consumer groups e DLQ | Limites em memória (não valem com várias instâncias) |
| Dados de clientes | **Custo zero**: API de ingestão, gerador sintético e (fase 2) importação de arquivos, atrás de `FinancialDataProvider` | Pluggy/Belvo (a partir de R$ 1.500–2.500/mês); APIs da B3 (contrato); Open Finance direto (autorização do BC) |
| Agentes restantes | Quatro especialistas no mesmo grafo e no mesmo caminho dos três atuais (prompt, schema Zod + `refine`, fallback, mock, cartão na web): strategist, tax, researcher e assessor_liaison | Tool calling para researcher e assessor gravarem na base (escrita disparada por modelo a partir de conteúdo não confiável envenena a base); categorizer como agente no chat (é transformação de dado, não conversa) |
| Custo por turno | **No máximo 3 especialistas por turno**, na ordem fixa insight, risk, predictor, strategist, tax, researcher, assessor_liaison, na heurística e no `normalizePlan` | Deixar o classificador chamar todos (a pergunta comum passaria a acionar muito mais modelos) |
| Pesquisa e assessor | Researcher **só sobre a base de conhecimento**, com fontes; assessor_liaison **só redige** (`AssessorBrief`), nada é enviado | Busca web (não há ferramenta, nem havia no Python); envio por WhatsApp ou e-mail (canais são da fase 3) |
| Cobrança do `tax` | Turno com `tax` no plano é cobrado como `optimization` (R$ 30,00), como no Python (fase 2 exige os mesmos tipos de trabalho); os demais turnos seguem pelo número de agentes, sem mudança | Cobrar o `tax` por número de agentes (R$ 7,50): divergiria do Python |
| Categorizer | **Regras determinísticas** na gravação das transações, nos dois caminhos de upsert; `kind` primeiro, depois as regras; sem regra, `null`; categoria enviada nunca é sobrescrita | LLM no ambíguo (custo por transação e resultado não repetível); "outros" inventado (o Sync já mostra "sem categoria") |
| Testes | **Vitest**, Supertest, Testing Library + MSW; Postgres/Redis reais | Jest (problemas com pacotes só-ESM do NestJS 12) |
| Qualidade | TypeScript `strict` + `noUncheckedIndexedAccess`, ESLint + Prettier, versões exatas no lockfile | — |

### Onde a implementação se afastou do plano

O que foi construído difere do plano em alguns pontos. Cada mudança tem um motivo registrado:

- **Pluggy fora; `data-ingestion` no lugar.** O spec foi revisado antes da implementação por
  causa do custo. Os dados de clientes entram pela API de ingestão (lotes de até 1.000 itens,
  upsert idempotente, `data:write`) ou pelo gerador sintético. O Sync, sem LLM, os transforma em
  documentos, entidades e relações da base de conhecimento.
- **Grafo com nós `retrieve`, `respond` e `approval`.** O nó `answer` virou `respond` porque o
  LangGraph proíbe nó com o nome de um canal do estado. O executor e a aprovação ficaram em
  **dois nós**: na retomada o LangGraph reexecuta o nó do `interrupt()` desde o início, e assim a
  proposta (chamada de modelo) não roda de novo.
- **O banco decide a retomada, não o evento.** O valor do `resume` é só um sinal. O nó `approval`
  relê a `approval_request` sob RLS e só chama `executeOnce` se ela estiver `approved`.
- **Processo de workers separado.** `main.worker.ts` roda Sync, ResumeWorker e reconciliação. No
  compose a API sobe com `WORKERS_ENABLED=false`. Em desenvolvimento, `main.ts` sozinho também
  roda tudo.
- **Revalidação da chave em sockets abertos.** Um ticket vale 30 s e uma vez só (`GETDEL`).
  Antes de cada turno, o `LiveKeyService` revalida chave, escopo e tenant por id (cache de no
  máximo `API_KEY_REVALIDATE_TTL_MS`, 60 s por padrão), e a conexão tem vida máxima
  (`WS_MAX_CONNECTION_MS`). Para isso a migração 0006 criou `tenant.suspended_at` e
  `resolve_api_key_by_id`.
- **Reconciliação sem credencial de dono.** A reconciliação lista os tenants por uma função
  `SECURITY DEFINER` (`active_tenant_ids`) e processa cada um sob RLS como `carina_app`. A API e o
  worker nunca recebem a senha do `carina_migrator`.
- **Agendamento.** Em vez de `@nestjs/schedule`, um `setInterval` com lock Redis por tick
  (`ReconciliationJob`).
- **Frontend sem TanStack Query.** O estado fica no React e num barramento de eventos interno; o
  WebSocket reconecta com backoff.
- **Versão fixada por compatibilidade.** `@langchain/langgraph-sdk` está em 1.12.9 (override em
  [`pnpm-workspace.yaml`](../pnpm-workspace.yaml)), porque o 1.12.10 exige `@langchain/core` ≥ 1.3.2.
- **Node 22.22.2.** O jsdom 31 exige `^22.22.2`. O `.nvmrc` é a única fonte, e o CI, as imagens
  Docker e o `engines` seguem essa versão
  ([`toolchain.spec.ts`](../apps/api/src/toolchain.spec.ts)).

### Agentes restantes e categorizer (fase 2, entrega 1)

Desenho completo no [spec](superpowers/specs/2026-11-19-agentes-restantes-design.md). O que a
implementação mudou em relação a ele:

- **"ir" não é palavra-chave.** O spec listava `ir ` como termo do `tax`. O "ir" solto foi
  descartado porque também é o verbo ("vou ir ao banco"). Acionam o `tax`: `irpf`, `imposto de
  renda` (via `impostos?`) e `declaração de IR`. Um "IR" sozinho não aciona. Termos curtos ou
  ambíguos (`meta`, `imposto`, `fonte`, `assessor`, `darf`) casam só como palavra inteira.
- **Categorizer: `kind` primeiro.** `buy`, `sell`, `dividend` e `jcp` → `investimento`; `tax` →
  `impostos`; `fee` → `tarifas`; depois a regra de `impostos` (imposto, darf, iof); depois as
  regras do Python. "mercado" solto foi retirado das regras (casava Mercado Livre, Mercado Pago e
  "mercado financeiro" como alimentação).
- **Cartão do assessor.** Mostra todo o `sharedData`, não só o que casa com cada pergunta: sobras
  vão em "Outros dados compartilhados" e a pergunta sem entrada correspondente é sinalizada.

### Limitações dos agentes restantes e do categorizer

- **Researcher sem web.** Responde só com a base de conhecimento do cliente (nem o Python tinha
  busca web). Não grava na base; o `ingest_findings` do Python não foi portado.
- **Assessor_liaison só redige.** Nada é enviado ao assessor; o `ingest_assessor_knowledge` do
  Python não foi portado. Os canais (WhatsApp, e-mail) vieram na fase 3.
- **Categorizer só por regras, sem parcelas e sem LLM.** Descrição fora das listas fica sem
  categoria. Não há detecção de parcela (`N/M`): não existe coluna para ela.
- **Reenvio troca a categoria.** Uma categoria enviada no item nunca é sobrescrita, mas se a mesma
  transação for reenviada, vale o que vier no último envio (o upsert já funcionava assim): reenviar
  sem categoria volta a inferida, mesmo que antes tivesse sido enviada uma.
- **Monitor pendente.** Fica para a entrega 2, porque precisa de um canal de alerta, que não existe.
- **Palavras-chave são heurística.** Só valem quando o classificador (LLM) falha e no modo mock;
  uma pergunta fora das listas pode não acionar o especialista certo nesse caminho.

### Monitor de carteira (fase 2, entrega 2)

Desenho no [spec](superpowers/specs/2026-11-21-monitor-carteira-design.md); fluxo em
[ARCHITECTURE.md](ARCHITECTURE.md#15-monitor-de-carteira-monitor).

| Tema | Decisão | Alternativas descartadas (motivo) |
| --- | --- | --- |
| Quem vigia | `MonitorJob` determinístico no worker, com alerta guardado e publicado | Agente LLM (custo por ciclo, texto não determinístico, risco de soar como recomendação e nada a acrescentar a uma regra de variação); cálculo sob demanda (não avisa ninguém) |
| Regra | `\|changePct\| ≥ MONITOR_MOVE_THRESHOLD_PCT` (inteiro de 1 a 50, padrão 5), inclusivo e comparado em BigInt; só cotação do mesmo dia de São Paulo que o pregão do ciclo e com idade até `MARKET_QUOTE_MAX_AGE_MS`, com `source` do modo atual; `\|changePct\| ≥ 100000` ignorado | Comparar em ponto flutuante (o limite exato erraria); conferir o `marketState` da cotação (o `monitorQuotes` o preenche pelo relógio, então o fechamento de ontem passaria como alerta de hoje); aceitar cotação de outro modo |
| Orçamento de cotas | Terceiro orçamento, `MARKET_MONITOR_MAX_CALLS_PER_MIN` (padrão 10), separado das rotas e do `priceFor`; esgotado → o ciclo para sem erro | Dividir o orçamento das rotas (o monitor tiraria cota do preço das ordens) |
| Rodízio | Cursor `monitor:<modo>:cursor`, até `MONITOR_MAX_SYMBOLS_PER_TICK` símbolos por ciclo (padrão 10, alinhado ao orçamento do monitor); o cursor para antes do primeiro símbolo sem tentativa; símbolo desconhecido e lote com erro do provedor contam como feitos | Padrão de 20 (passava do orçamento e o ciclo terminava esgotado); contar o desconhecido como pendente (travava o rodízio); deixar o erro do provedor derrubar o ciclo (o cursor não andava e o mesmo lote falhava para sempre, para todos os tenants); cursor sem o modo na chave (mock e live retomavam um do ponto do outro) |
| Sem spam | Único `(tenant, cliente, ativo, dia de São Paulo, sentido)`; `ON CONFLICT DO NOTHING` e só o inserido é publicado | Alertar a cada ciclo |
| Insert | Uma transação por alerta; a publicação vem depois do commit, em melhor esforço | Um lote por tenant (uma falha derrubaria os outros alertas) |
| Enumerar tenants | `monitor_tenant_ids()` (migração 0009), `SECURITY DEFINER`, devolve só ids; cada tenant é lido sob RLS | Papel com `BYPASSRLS` (o `carina_app` não tem); ler `position` de todos (a RLS proíbe) |
| Entrega | `monitor.alert` em `inbox.events`; o `InboxBroadcast` envia `portfolio_alert` só à chave `(tenant, cliente)`, sem ler o banco; rota `GET /api/clients/:clientId/alerts` (escopo `chat`, sem cobrança) | Canal externo (Fase 3) |
| Custo e auditoria | Sem LLM, sem cobrança e sem auditoria; logs só com ids e contagens | Cobrar por alerta (o monitor roda sem ninguém pedir) |
| Limite | Um só por instância, em `MONITOR_MOVE_THRESHOLD_PCT` | Limite por cliente (exigiria configuração e tabela) |

### Limitações do monitor de carteira

- **Sem notícias.** O provedor de cotações não tem esse dado.
- **Sem volume anômalo.** Exigiria média histórica, o que custa cota do provedor.
- **Canal externo só para o tenant.** Além da API e do WebSocket, o alerta pode ir ao webhook, ao
  e-mail ou ao WhatsApp do tenant ([Notificações](#notificações-ao-tenant-fase-3));
  nada vai direto ao cliente final.
- **Limite único por instância.** `MONITOR_MOVE_THRESHOLD_PCT` vale para todos os clientes e ativos.
- **Dado de até 60 s.** As cotações vêm do cache de 60 s, e no plano gratuito da brapi o dado do
  provedor já tem cerca de 30 min de atraso.
- **Plano gratuito e o frescor.** Só alerta cotação do mesmo dia de São Paulo e com idade até
  `MARKET_QUOTE_MAX_AGE_MS` (5 min por padrão). Com o atraso de ~30 min do plano gratuito, o
  padrão faz o monitor não alertar nada; subindo o limite para cobrir o atraso (como o `priceFor`
  já exige), os primeiros ciclos depois da abertura ainda não alertam, porque a última cotação é
  do pregão anterior.
- **Cota real do provedor.** O orçamento próprio do monitor só separa as filas; toda chamada conta
  na mesma cota do token da brapi. Com os padrões (10 símbolos a cada 10 min, por ~8 h de pregão)
  são cerca de 480 chamadas por dia e ~10 mil por mês, e cada ciclo dispara até 10 requisições
  seguidas, que sem token disputam o limite por IP com as rotas e o preço. Dimensione
  `MONITOR_MAX_SYMBOLS_PER_TICK`, `MONITOR_INTERVAL_MS` e `MARKET_MONITOR_MAX_CALLS_PER_MIN` pelo
  plano.
- **Carteira grande leva vários ciclos.** O rodízio cota cerca de 10 símbolos por ciclo (padrão),
  a cada 10 minutos por padrão; uma carteira de 100 ativos leva 10 ciclos para ser coberta.
- **Só no pregão.** Fora do horário (sem calendário de feriados) o ciclo é vazio.

## Defeitos do Python corrigidos

| # | Defeito no Python | Correção na versão TypeScript | Onde ver |
| --- | --- | --- | --- |
| 1 | Executores da inbox nunca registrados; inbox em memória; Executor fora do fluxo | Executor é nó do grafo; `ExecutorRegistry` registra executores (simulados) no boot; solicitações e execuções no Postgres | `modules/inbox`, [`inbox.int.spec.ts`](../apps/api/test/inbox/inbox.int.spec.ts) |
| 2 | Ação desconhecida tratada como reversível (executava sem aprovação) | Listas explícitas de `READ` e `REVERSIBLE`; **qualquer outra ação é `IRREVERSIBLE`** | [`risk.spec.ts`](../apps/api/src/modules/inbox/risk.spec.ts) |
| 3 | Modelo de reserva só no classificador | `withFallbacks()` em toda cadeia de modelo, com schema e tools aplicados a cada modelo | [`model-factory.spec.ts`](../apps/api/src/modules/llm/model-factory.spec.ts) |
| 4 | Cache de orquestradores ilimitado e histórico compartilhado entre requisições | Grafo sem estado em memória; histórico por thread no checkpointer, cortado: o checkpoint guarda as últimas 40 mensagens, os nós passam as últimas 20 aos agentes, e cada chamada ao modelo usa as últimas 12 | `modules/orchestrator`, `agents/agent.ts` |
| 5 | Orquestrador sem síntese | Nó `synthesize`; a falha de um especialista vira `{agent, error}` e a síntese menciona a análise que faltou | [`graph.spec.ts`](../apps/api/src/modules/orchestrator/graph.spec.ts) |
| 6 | Limites e cota por processo; cota não atômica | Janela deslizante e cota mensal no Redis, cada uma num único script Lua | [`limits.int.spec.ts`](../apps/api/test/limits/limits.int.spec.ts) |
| 7 | 500 sem tratamento; WebSocket expunha `str(exc)` | Filtro global RFC 9457 (`application/problem+json` com `traceId`); evento WS `error` só com `code` e `traceId` | [`problem-details.filter.spec.ts`](../apps/api/src/core/errors/problem-details.filter.spec.ts), [`ws.e2e.spec.ts`](../apps/api/test/chat/ws.e2e.spec.ts) |
| 8 | `decided_by` em texto livre | Escopo `inbox:decide`; `decided_by_key_id` com FK composta (a chave tem de ser do mesmo tenant) | [`decision.e2e.spec.ts`](../apps/api/test/inbox/decision.e2e.spec.ts), [`inbox-integrity.int.spec.ts`](../apps/api/test/database/inbox-integrity.int.spec.ts) |
| — | Dinheiro em `float` | `numeric(18,2)` / `Decimal`, string decimal nos contratos; fee com arredondamento meio-para-cima | [`pricing.spec.ts`](../apps/api/src/modules/billing/pricing.spec.ts), [`billing.int.spec.ts`](../apps/api/test/billing/billing.int.spec.ts) |
| — | Chave de API na URL do WebSocket | Ticket de uso único (30 s) emitido por `POST /api/ws/ticket` | [`ws.e2e.spec.ts`](../apps/api/test/chat/ws.e2e.spec.ts) |
| — | Ferramentas de lint sem versão fixada | Versões exatas em todos os `package.json` e lockfile congelado no CI | `pnpm install --frozen-lockfile` |

## Importação de arquivos (fase 2, entrega 1)

OFX, CSV e a planilha da Área do Investidor B3 entram por `POST /api/clients/:clientId/imports`
(fluxo, tabelas e eventos em [ARCHITECTURE.md](ARCHITECTURE.md#10-importação-de-arquivos-imports);
desenho original no [spec](superpowers/specs/2026-11-16-importacao-arquivos-design.md)). Decisões e
o motivo de cada uma:

| Tema | Decisão | Motivo (e alternativa descartada) |
| --- | --- | --- |
| Onde ficam os bytes | Tabela `import_file` no Postgres, sob RLS, apagada na mesma transação que fecha o job | Sobrevive a reinício e o isolamento vem do banco. No Redis (TTL) não haveria RLS e o job se perderia com o Redis; parse síncrono prenderia a API numa planilha de 10 MB |
| Parse | Assíncrono no `ImportWorker`, numa `worker_threads` encerrada aos 30 s e com heap limitada a 512 MB por padrão (`IMPORT_PARSE_MAX_HEAP_MB`) por duas travas: `resourceLimits` do V8 e um vigia que lê `worker.getHeapStatistics()` a cada 50 ms e encerra a thread acima do limite; estourar o tempo ou a heap → `limit_exceeded` | Um arquivo hostil não trava o event loop do worker, não passa do tempo nem leva a memória do processo; encerrar a thread é o único jeito de interromper um parse síncrono |
| Mesmo arquivo | Mesmo SHA-256 no mesmo cliente → 200 com o job existente (`queued`, `parsing`, `done`); `failed` → o mesmo job é reenfileirado (202) | Nunca processa duas vezes nem cobra de novo, e um mapeamento errado ou uma queda do worker não deixam o arquivo impossível de importar. Vale o teto de 5 ativos (429, `Retry-After: 30`) também no reenvio, para o reenfileiramento não furar o limite |
| Arquivo vazio | 422; acima de 10 MB, 413 | Vazio é conteúdo inválido, não excesso de tamanho |
| Nada é "chutado" | Separador decimal e formato de data do CSV vêm do mapeamento; valor ou data ambíguos viram erro de linha | Gravar número errado em silêncio é pior do que recusar a linha |
| Chaves de idempotência | OFX `ofx:<banco>:<conta>:<FITID>`; CSV a coluna mapeada ou um hash de instituição, conta, data, valor, descrição e n-ésima ocorrência igual; B3 posição `b3:pos:<instituição>:<ativo>`, negociação e movimentação por hash da linha com a contagem de ocorrências | Reimportar o mesmo extrato (ou um sobreposto) não duplica, duas linhas idênticas legítimas não se fundem e contas diferentes não colidem |
| Posições da B3 | A planilha é uma fotografia: as posições `source = "import"` das instituições do arquivo são substituídas (remove as ausentes, upsert das presentes), por instituição, sob advisory lock por cliente; fotografia mais antiga que a gravada → nada substituído e as linhas viram `stale_snapshot`. Instituição com alguma linha de posição recusada só recebe o upsert das válidas, sem apagar nada (linha recusada sem instituição legível protege todas). Posições `api` e `synthetic` nunca são tocadas | Só com upsert, um ativo vendido entre duas fotografias ficaria na carteira para sempre. O lock serializa dois arquivos concorrentes, e a mais nova vence em qualquer ordem. Uma linha recusada pode ser de um ativo que continua na carteira: apagá-lo por causa de uma fórmula sem valor seria perder dado |
| `asOf` da B3 | Informado no upload | A planilha não traz uma data confiável nas células e o nome do arquivo não é dado |
| Cobrança | Cada lote gravado (até 1.000 itens) é um `data_ingestion` de R$ 0,05, pelo `IngestionService` (lote gravado ⇔ lote cobrado). Recusas síncronas e reenvio de arquivo já processado não cobram | Mesma regra da API de ingestão. Consequência: reprocessar um job que ficou `stuck` cobra de novo os lotes que ele regrava |
| Posse do job | `import_job.claim_token` (uuid novo a cada claim): `touchProgress` e `finish` só valem com o token do claim | Um worker que travou, foi marcado `stuck` e teve o arquivo reenviado não fecha nem avança o job que agora é de outro |
| Limpeza sob RLS | A migração 0008 cria `import_cleanup_tenant_ids()`, `SECURITY DEFINER`, que devolve só ids de tenants com arquivo vencido ou job parado (mesmo modelo de `active_tenant_ids`, 0004); cada tenant é limpo sob RLS como `carina_app` | `carina_app` não pode listar `import_file` de todos os tenants; sem a função, a limpeza não acharia o trabalho. A função não devolve conteúdo |
| Limpeza | `import_file` com mais de 1 h → apagada e job `failed` (`expired`); `parsing` sem progresso há mais de 15 min → `failed` (`stuck`) | Os bytes não podem ficar além do necessário (LGPD) e um job preso não pode ficar `parsing` para sempre |
| LGPD nos erros | Erro de linha é `{ row, field?, code, message }` com `message` fixa por `code`; log, auditoria e eventos levam só ids, contadores e códigos | Nunca o conteúdo de uma linha, um valor, uma descrição ou um nome de arquivo |
| Escopos | `data:write` para enviar, `chat` para ler; o seed dá `data:write` à chave da demo | Quem lê a carteira pode acompanhar a importação sem poder gravar |
| Presets de CSV | `nubank_conta` e `generico_br` | Um preset por layout conhecido; os demais vão por `csvMapping` |

### Limitações da importação

- **Sem arquivo real.** Os quatro formatos (OFX SGML e XML, CSV e a planilha da B3) foram
  reconstruídos da documentação pública (especificação OFX, layout conhecido do CSV da Nubank,
  planilhas da Área do Investidor B3); as fixtures são sintéticas. Um arquivo real pode quebrar um
  parser, e cada quebra vira erro de linha ou `failed` com código fixo, nunca número errado em
  silêncio.
- **PDF de nota de corretagem (SINACOR) e qualquer uso de LLM**: entrega 2. **OFX `INVSTMTRS`**
  (extrato de investimentos) não é suportado; o arquivo é recusado (`unsupported_ofx_investment`).
- **`externalId` mapeado no CSV é usado como veio.** Se a coluna mapeada não for única de fato, linhas
  distintas se sobrescrevem no upsert.
- **Limite de memória da thread de parse: 512 MB por padrão** (`IMPORT_PARSE_MAX_HEAP_MB`). Uma
  planilha de poucos MB pode passar disso ao ser expandida (uma de 5,78 MB chegou a 2,2 GB de
  heap sem limite) e termina como `failed`/`limit_exceeded`. Subir o limite exige memória
  sobrando no container do worker; a solução de fundo é ler as planilhas em streaming.
- **Flag de heap do processo anula a trava do V8 da thread.** `--max-old-space-size` ou
  `--max-heap-size` (na linha de comando ou em `NODE_OPTIONS`, comum em PaaS) vale para todos os
  isolates e faz o Node ignorar `resourceLimits.maxOldGenerationSizeMb` em silêncio, em qualquer
  versão (comportamento documentado, nodejs/node#43992). Não é efeito da versão do Node: 22.22.2 e
  22.23.x se comportam igual com e sem a flag. Com a flag, só o vigia de heap limita: ele pode
  deixar a heap passar do limite pelo que a thread alocar em 50 ms (medido: cerca de 22 MB a
  ~500 MB/s) e conta lixo ainda não coletado, então um arquivo honesto perto do limite pode virar
  `limit_exceeded` mais cedo. O `ImportWorker` registra um aviso no boot quando detecta a flag; o
  canário em `parse-file.spec.ts` falha se uma versão do Node deixar de aplicar `resourceLimits`
  sem a flag. Não use essas flags no processo do worker.
- **Worker travado que volta.** Um worker que trava e volta depois de o job ter sido retomado por
  outro pode ainda gravar (e cobrar) no máximo um lote em andamento; a gravação é upsert idempotente,
  então o efeito é só o lote regravado. O `claim_token` impede que ele grave os seguintes ou feche o
  job.
- **Reprocessar cobra de novo.** O reenvio de um job `failed` regrava todos os lotes, e os lotes já
  gravados antes da falha são cobrados outra vez (lote gravado ⇔ lote cobrado).
- **Sem mapeamento salvo por tenant**, e reprocessar um job com outro mapeamento exige subir o
  arquivo de novo.

## Benchmark SEAL BR (fase 2, entrega 3)

`GET /api/eval/cases` e `POST /api/eval/submit` expõem o benchmark do Python (fluxo e módulos em
[ARCHITECTURE.md](ARCHITECTURE.md#16-benchmark-seal-br-evaluation); desenho original no
[spec](superpowers/specs/2026-11-23-evaluation-design.md)). Decisões e o motivo de cada uma:

| Tema | Decisão | Motivo (e alternativa descartada) |
| --- | --- | --- |
| Correção | Porte determinístico do Python: presença de fatos (substring normalizada), afirmações proibidas e flags de compliance do Watchtower; sem LLM-judge | Reproduzível, auditável, sem custo de modelo e com paridade conferida contra o Python. Um LLM-judge daria notas diferentes a cada execução e tornaria o benchmark caro |
| Escopo | `eval:run` novo; o seed o dá à chave de demo que já tem `data:write` | Rodar o benchmark é gasto (R$ 5,00) que não deve vir de `chat` nem de `data:write` |
| Cobrança | `evaluation` de R$ 5,00 por submissão, registrada depois de corrigir, com `clientId` nulo; o catálogo é grátis; 422 não cobra | Mesma regra das outras rotas cobradas (cobrado ⇔ concluído). O benchmark é do tenant, não de um cliente |
| Cota mensal | O submit reserva 1 unidade da cota como o chat: corrige, reserva, cobra; se a cobrança falha, devolve a reserva. 422 não reserva; cota esgotada → 429 com `Retry-After`, sem cobrança | O `eval_submit` do Python chamava `enforce_quota`; sem a cota, um tenant gastaria sem teto mensal. Reservar depois de corrigir evita gastar cota com corpo inválido |
| Gabarito | Só na API; o catálogo devolve id, categoria, dificuldade e pergunta | `packages/shared` vai para o bundle da web, e quem baixa o gabarito não é avaliado |
| Relatório | Cada caso traz só contagens (`factsTotal`, `factsMatched`, `forbiddenHits`), além de score, `passed` e flags de compliance; nenhuma descrição de fato | Diferença deliberada do Python, que devolvia as descrições (`matched`, `missing`, `forbidden_hits`): com elas, uma submissão de R$ 5,00 com "x" nos 42 casos colheria o gabarito inteiro e o benchmark deixaria de medir |
| Limites | 1 a 42 respostas, cada uma com até 20 000 caracteres; id no formato `^[a-z0-9-]{1,64}$`; o erro de caso inexistente lista até 10 ids e "e mais K" | Limites nossos: o tamanho do dataset e um teto por texto, para a correção (substring) não virar vetor de custo. O formato do id impede que um 422 repita chaves de vários KB e recusa `__proto__` (que o parse descartaria em silêncio). Id repetido não existe: o `JSON.parse` fica com a última ocorrência |
| LGPD | Respostas e gabarito nunca vão para log, erro ou auditoria | Uma resposta pode conter dado pessoal; só ids e contagens são registrados |

### Limitações do benchmark

- **Sem LLM-judge.** Uma resposta certa com outras palavras (sem nenhuma das alternativas
  registradas) reprova, e uma resposta que cita o fato de passagem passa. A nota mede a presença de
  fatos, não a qualidade do raciocínio.
- **Sem histórico salvo.** O relatório volta na resposta e some; não há tabela de submissões nem
  comparação entre execuções. Só o uso cobrado fica no billing.
- **Dataset estático.** Os 42 casos estão no código, sem versionamento do dataset e sem como o
  tenant incluir casos próprios. Os fatos refletem a legislação da época do porte.
- **Símbolo desconhecido ainda gasta orçamento do provedor.** Ele é buscado uma vez a cada 10 min
  (o vazio fica em cache) e nunca é cobrado, mas essa busca consome uma unidade do orçamento
  global das rotas.
- **Sem tela na web.** O benchmark só existe pela API.

## Estratégias e backtest (fase 2, entrega 4)

`POST/GET /api/builder/strategies`, `GET /api/builder/strategies/:id` e
`POST /api/builder/strategies/:id/backtest` (fluxo e módulos em
[ARCHITECTURE.md](ARCHITECTURE.md#17-estratégias-e-backtest-builder); desenho original no
[spec](superpowers/specs/2026-11-25-builder-design.md)). Decisões e o motivo de cada uma:

| Tema | Decisão | Motivo (e alternativa descartada) |
| --- | --- | --- |
| Armazenamento | Tabela `strategy` no Postgres, sob RLS por tenant | O Python guardava as estratégias no FalkorDB, que o projeto não tem; o Postgres já isola por tenant (RLS) e dispensa um serviço novo |
| Limite | No máximo 100 estratégias por tenant; a 101ª é 422 | Limite nosso, para a lista e o armazenamento não crescerem sem teto; a contagem e o INSERT rodam sob um lock por tenant |
| Escopo | `builder:run` novo; o seed o dá à chave de demo que já tem `data:write` | Rodar backtest é gasto (R$ 7,50) que não deve vir de `chat` nem de `data:write` |
| Cobrança | `backtest` de R$ 7,50 só no sucesso, `clientId` nulo; criar, listar e ler são grátis; 404, 422, 502 e 503 não cobram | Mesma regra das outras rotas cobradas (cobrado ⇔ concluído) |
| Cota mensal | O backtest reserva 1 unidade da cota como o chat e o evaluation, DEPOIS de estratégia, histórico e motor passarem; se a cobrança falha, devolve a reserva; cota esgotada → 429 com `Retry-After` | Reservar só depois de validar evita gastar cota com 404, 422 ou falha do provedor; sem a cota, um tenant gastaria sem teto mensal |
| Sinal do `sma_cross` | Compra só quando a média rápida é estritamente maior que a lenta, em aritmética inteira exata; empate significa fora da posição | A soma em float do Python varia por versão e, em platôs de preço, invertia o sinal e mudava trocas e equity; o empate determinístico dá o mesmo resultado em qualquer plataforma |
| Fechamento ≤ 0 | O backtest recusa (422) qualquer barra com fechamento menor ou igual a zero | O preço `"0"` passa no schema, mas dividiria por zero nos retornos e produziria `Infinity`/`NaN` |
| Mercado | O histórico vem do `MarketService` (cache e orçamento das rotas): orçamento esgotado → 503 com `Retry-After`, provedor fora → 502, sem texto do provedor. Um `range` curto demais para a janela da estratégia é recusado (422) antes de buscar histórico | Reaproveita o cache e poupa a cota do token único do provedor, sem eliminar todo gasto (ver as limitações) |
| LGPD | Logs só com ids, `kind` e contagens | O nome da estratégia é texto livre do cliente |

### Limitações do builder

- **Só duas estratégias.** `buy_hold` e `sma_cross`; sem outros indicadores nem regras compostas.
- **Sem custos nem slippage.** Corretagem, emolumentos, impostos e deslizamento não entram no
  retorno; o resultado é otimista.
- **Sem edição nem remoção.** Uma estratégia criada não muda e não sai (só conta para o limite de
  100); errou, cria outra.
- **Sem tela na web.** O builder só existe pela API.
- **Sem histórico de execuções.** O resultado volta na resposta e some; só o uso cobrado fica no billing.

## Procedimentos agendados, AOPs (fase 2, entrega 5)

`POST/GET /api/aops`, `GET/PATCH /api/aops/:id`, `POST /api/aops/:id/run` e
`GET /api/aops/:id/runs` (fluxo e módulos em
[ARCHITECTURE.md](ARCHITECTURE.md#18-procedimentos-agendados-aops); desenho original no
[spec](superpowers/specs/2026-11-25-aops-design.md)). Decisões e o motivo de cada uma:

| Tema | Decisão | Motivo (e alternativa descartada) |
| --- | --- | --- |
| Hora da agenda | A `hour` é em São Paulo (UTC-3 fixo) | O Python usava UTC, então "9h" rodava às 6h da manhã do cliente; o Brasil não tem horário de verão, então a conversão é exata |
| Execução | Assíncrona: a rota `/run` só enfileira (202) e o worker executa | Executar na requisição seguraria a conexão por até 20 clientes × agentes e estouraria timeouts; o Python rodava na própria requisição |
| Armazenamento | Tabelas `aop` e `aop_run` no Postgres, sob RLS por tenant | O Python guardava os AOPs no FalkorDB, que o projeto não tem; o Postgres já isola por tenant e dá unicidade transacional |
| Limites | Até 50 AOPs por tenant, 20 clientes e 3 agentes por AOP, descrição de até 2000 caracteres | Limites nossos, para a lista, o custo por disparo e a pergunta aos agentes terem teto |
| Agentes | Só os 7 especialistas do chat; o Executor (e o navigator) nunca é usado | Um procedimento agendado roda sem ninguém olhando: operar (propor ordens) sem aprovação humana seria inaceitável |
| Disparo agendado | Idempotente por `claimFire` (UPDATE condicional em `last_fire_at`), mais o único `(aop_id, client_id, fire_at)` | Duas réplicas ou um ciclo repetido não rodam nem cobram duas vezes; no máximo uma vez por horário |
| Primeiro disparo | No PRÓXIMO horário agendado: criar grava `last_fire_at = previousFire(agora)` e religar faz `GREATEST(last_fire_at, previousFire(agora))` | Com `last_fire_at` nulo, um AOP criado na terça para "toda sexta" rodava (e cobrava) em minutos pela sexta anterior, e religar depois de semanas rodava um horário velho; para rodar na hora existe o `/run` |
| Disparo manual | Não usa `claimFire` nem mexe em `last_fire_at`; 1 por AOP por minuto (Redis `SET NX PX 60000`, senão 409 `manual_run_too_soon` com `Retry-After`); desligado → 409 `aop_disabled` | Um manual consumindo o `last_fire_at` engoliria o disparo agendado ainda pendente; o `fireAt` manual tem precisão de milissegundos e, se cair no `.000` de um minuto cheio, ganha +1 ms, para nunca colidir com o horário agendado; códigos distintos deixam o cliente distinguir "religue" de "espere" |
| Cota | Reservada por cliente (1 unidade cada), devolvida se todos os agentes falham ou a cobrança falha; esgotada no meio → `skipped/quota_exceeded` dele e dos seguintes | A execução é por cliente (cada um é cobrado e auditado); reservar o AOP inteiro de uma vez cobraria clientes que nunca rodaram |
| Cobrança | Criar, listar, ler e ligar/desligar são grátis; cada cliente executado cobra o tipo de trabalho dos agentes (`classifyWork`) | Mesma regra do chat; cobrado ⇔ concluído |
| Criação | Compila por LLM sem cobrar; o freio do custo da compilação é o limite global de requisições. No teto de 50 AOPs, uma contagem sob RLS recusa (422) antes de chamar o LLM | Igual ao Python; o teto de 50 limita os AOPs guardados, não as chamadas de compilação (sem a pré-checagem, cada pedido no teto ainda pagaria o LLM antes do 422) |
| `clientIds` | 1 a 20 `externalId`, sem repetição (repetido → 422); um id desconhecido é ACEITO na criação, volta em `unknownClientIds` no 201 e vira `client_not_found` na execução | Igual ao Python; o cliente pode ser sincronizado depois, e o aviso no 201 (uma consulta `external_id = ANY(...)` sob RLS) mostra o erro de digitação sem recusar |
| Compilador | LLM com saída normalizada (agentes válidos, ordem do chat, no máximo 3) e a heurística como contingência | A saída do modelo não é confiável; sem agente nas duas → 422 |
| LGPD | Logs só com ids, agentes e contagens; a descrição só vai ao Watchtower, como a pergunta do chat | A descrição é texto livre do cliente |

### Limitações dos AOPs

- **Sem edição nem remoção.** Só ligar e desligar (`PATCH { enabled }`); um AOP criado não muda
  e não sai (conta para o limite de 50); errou, cria outro e desliga o antigo.
- **Entrega externa só das contagens.** O resultado fica em `aop_run` (e o uso e a auditoria, no
  billing e no Watchtower); o fim de cada disparo pode ir ao webhook ou ao e-mail do tenant como
  `aop.finished`, só com ids e contagens, nunca a descrição nem o que os agentes responderam
  ([Notificações](#notificações-ao-tenant-fase-3)).
- **Sem tela na web.** Os AOPs só existem pela API.
- **`client_not_found` não vai ao histórico.** `aop_run.client_id` é FK não nula para `client`,
  então um id que não existe (ou sumiu) não gera linha: aparece só no log do worker (contagens) e
  no resumo da execução, nunca em `GET /runs`.
- **A heurística é só a contingência.** Entra quando o LLM falha ou não acha agente; a detecção do
  dia da semana (e dos agentes) é por palavras-chave, aproximada: frases ambíguas podem cair no
  padrão (semanal, sexta, 9h).
- **No máximo uma vez.** Se o worker cai depois do `claimFire`, aquele horário agendado não roda de
  novo (escolha por não cobrar em dobro).
- **Execução em série entre tenants.** O ciclo da agenda e o consumidor dos disparos manuais rodam
  um AOP por vez, tenant após tenant: um tenant com muitos AOPs e clientes atrasa os outros. Uma fila
  longa de disparos manuais com várias réplicas pode estourar `maxDeliveries` por reclaim e mandar
  eventos para a DLQ.
- **Desligamento espera o cliente em andamento.** O `stop` espera o cliente que está rodando; um
  SIGKILL no meio de um cliente pode deixar 1 unidade de cota reservada sem devolução, mas nunca
  cobra em dobro.
- **Disparo manual de AOP desligado é 409.** O Python permitia rodar um AOP desligado; aqui é 409
  `aop_disabled` (religue antes).

## Notificações ao tenant (fase 3)

Rotas em `/api/notifications` (fluxo e módulos em
[ARCHITECTURE.md](ARCHITECTURE.md#19-notificações-ao-tenant-notifications); uso, payload e
verificação da assinatura no [README](../README.md#notificações-webhook-e-mail-e-whatsapp); desenho no
[spec](superpowers/specs/2026-11-27-notificacoes-design.md) e, para o WhatsApp, em
[outro](superpowers/specs/2026-12-23-whatsapp-design.md)). Decisões e o motivo de cada uma:

| Tema | Decisão | Motivo (e alternativa descartada) |
| --- | --- | --- |
| Destinatário | O tenant (webhook do sistema dele ou e-mail da equipe), nunca o cliente final | Sem e-mail ou telefone de investidor guardado (LGPD) e sem falar de investimento direto com o cliente final; o Python mandava o contato dentro de cada evento, e monitor e AOPs não têm de onde tirá-lo |
| Transporte | Produtores publicam `notification` no stream `notifications` depois do COMMIT, em melhor esforço; o grupo `notify` grava uma entrega por destino assinante; o worker envia | Outbox na transação do produtor (mais forte, mas mexeria no monitor e nos AOPs e não serve à ação do grafo, que não roda numa transação); a perda possível é a mesma do WebSocket |
| Idempotência | Único `(destination_id, event_id)` com `ON CONFLICT DO NOTHING`; reivindicação com `FOR UPDATE SKIP LOCKED` e posse de 5 min; `complete` com fencing por `attempts` | Reentrega do stream ou dois workers não enviam a mesma entrega duas vezes; o reenvio por falha é permitido e o receptor deduplica pelo `eventId` |
| Payload | `{ eventId, type, occurredAt, clientExternalId, data }`, sem `tenantId`, com o `externalId` no lugar do uuid; `action.executed` só com o nome da ação | O tenant conhece os seus `externalId`s; texto dos agentes, descrição do AOP e valores da proposta não saem do servidor |
| Segredo | `whsec_` + 32 bytes aleatórios, devolvido só no POST e no `rotate-secret` (que vale na hora, sem período com os dois), guardado com AES-256-GCM sob `NOTIFICATIONS_ENCRYPTION_KEY`; com `NOTIFY_MODE=live`, a chave de dev e a da demo são recusadas no boot | Segredo legível depois de criado (API ou log) seria um vazamento à espera; o receptor precisa dele em claro para verificar o HMAC, então hash não serve |
| Assinatura | `X-Carina-Signature: v1=<hex HMAC-SHA256(segredo, "<ts>.<corpo>")>` com `X-Carina-Timestamp`; janela de 5 min sugerida ao receptor | O timestamp dentro do HMAC impede reaproveitar uma requisição velha; o `v1=` deixa trocar o esquema depois |
| SSRF | Todo IP resolvido precisa ser público, checado na criação (422, mensagem fixa, também para erro de DNS ou DNS sem resposta em 5 s) e a cada envio, com o IP fixado na conexão; sem redirecionamento; 10 s para resolução + requisição; 64 KB; URL gravada normalizada (`URL.href`) | Checar só na criação deixaria o DNS rebinding passar; um só IP privado entre vários recusa; a mensagem fixa não ecoa o endereço interno |
| `http:` e redes privadas | `http:` só fora de produção; `NOTIFY_ALLOW_PRIVATE_NETWORKS=true` recusada no boot em produção | Os testes e2e usam um receptor local; em produção nunca |
| Tentativas | 1 min, 5 min, 30 min e 2 h; `failed` na 5ª; 3xx e outro 4xx falham na hora; `pending` com mais de 24 h → `expired`; entregas de mais de 30 dias apagadas (a função do expurgo nunca apaga as de 30 dias ou menos, qualquer que seja o corte pedido). Por volta: tenants em ordem sorteada, cada um reivindica a parte justa do teto de 100 (ceil(100 / N), no máximo 20), e todas as entregas, intercaladas, passam por um único pool de 5 envios | Um destino lento ou fora do ar ocupa só os envios das entregas dele (no máximo 10 s cada, DNS incluído) e não segura os outros tenants; com muitos tenants cheios, nenhum fica sem vez volta após volta; alertas velhos não são despejados depois de uma suspensão |
| Limites | 10 destinos por tenant (sob lock consultivo), 1 a 3 eventos, 1 a 5 e-mails, nome até 120, URL até 2048 | Limites nossos, para a lista e o custo por evento terem teto |
| PATCH | Só `enabled`, `events` e `name`; `url`, `emails`, `kind` ou qualquer outra chave → 422 | Como no AOP, quem muda o endereço cria outro destino (e outro segredo); recusar a chave desconhecida evita o cliente achar que mudou |
| Teste | `POST :id/test` grava direto um `ping` (`data = {}`) só para esse destino, mesmo que ele não o assine; 1 por destino por minuto, conferido com a linha do destino travada → 409 `test_too_soon` com `Retry-After` | Validar um destino sem esperar um evento real; o `ping` nunca passa pelo stream; a trava serializa dois testes simultâneos |
| Escopo e cobrança | Escopo novo `notifications:manage` (seed só na chave de demo, sem backfill); nada é cobrado | Como `aops:manage`; é a entrega de algo que já foi cobrado |
| WhatsApp: quem envia | Um número e uma conta da CARINA na Meta para todos os tenants; só templates aprovados, com variáveis nomeadas e texto em um arquivo de código que um teste confere com o README | Conta por tenant pediria a cada escritório verificação e aprovação na Meta; texto livre (o que o Python mandava) só é aceito nas 24 h depois de a pessoa escrever |
| WhatsApp: destino | Um número por destino, com `optIn: true` obrigatório e a data gravada (`opt_in_at`) | O envio é por número: numa lista, a falha de um reenviaria (e pagaria) a mensagem para quem já recebeu; a Meta exige opt-in |
| WhatsApp: erros | O `error.code` da Meta vale mais que o status HTTP; token inválido tenta de novo; 2xx é `sent` mesmo com corpo ilegível | A escada dá até 2 h 36 min para trocar o token sem perder avisos; reenviar por dúvida custaria outra mensagem |
| WhatsApp: custo | `WHATSAPP_DAILY_LIMIT` (padrão 50) por destino em 24 h corridas → `failed/daily_limit`, sem nova tentativa | A Meta cobra por mensagem e nada é repassado ao tenant; a contagem não é serializada com os 5 envios simultâneos, então pode passar em até 4 |
| `NOTIFY_MODE` | `mock` padrão fora de produção (coletor em memória), obrigatória em produção | Como `LLM_MODE` e `MARKET_MODE`: produção nunca cai em mock sem querer |

### Limitações das notificações

- **WhatsApp real não testado.** Os testes usam um receptor local no lugar da Meta. O envio de verdade
  depende da conta, do token e da aprovação dos templates, e é conferido à mão (passos no README).
- **WhatsApp sem confirmação de entrega.** `sent` é a Meta ter aceitado; entrega, leitura e respostas
  não são recebidas. Quem não quer mais receber precisa pedir ao tenant.
- **`externalId` passa pela Meta.** Tenant que usa CPF como `externalId` não deve ligar o WhatsApp.
- **URL, e-mails e número não mudam.** Crie outro destino e remova o antigo.
- **Sem reenvio manual.** Uma entrega `failed` não pode ser reenviada pela API.
- **Sem tela na web.** Os destinos e o histórico só existem pela API.
- **Perda possível entre o COMMIT e a publicação.** Se o processo cai depois de gravar o alerta (ou
  a execução do AOP, ou a ação) e antes de publicar no stream, a notificação não sai; é a mesma
  perda possível do WebSocket. Os publicados antes de o grupo `notify` existir são ignorados (o grupo
  nasce em `$`); eventos no formato antigo (`kind` + `text`) vão para `notifications.dlq` pela
  validação do `StreamsService`, sem efeito nenhum.
- **Troca do segredo vale na hora.** Sem período com os dois segredos: uma entrega já em andamento
  no momento do `rotate-secret` pode chegar assinada com o segredo antigo.
- **Reenvio por falha.** Uma falha de rede depois de o receptor processar pode reenviar o mesmo
  evento: o receptor deduplica pelo `eventId`.
- **Chave de cifra da demo é pública.** O `docker-compose.yml` traz uma
  `NOTIFICATIONS_ENCRYPTION_KEY` padrão que está neste repositório; qualquer uso real precisa definir
  a sua (`openssl rand -base64 32`). Trocar a chave torna ilegíveis os segredos já gravados (os
  envios falham com `config_missing` até o `rotate-secret`).
- **Texto do e-mail fixo.** Sem template configurável nem HTML.

## Mensalidade com franquia de créditos e excedente

Rotas em `/api/billing` (fluxo, reserva e fechamento em
[ARCHITECTURE.md](ARCHITECTURE.md#20-mensalidade-créditos-e-fatura-billing); uso no
[README](../README.md#cobrança-mensalidade-créditos-e-fatura); desenho no
[spec](superpowers/specs/2026-12-01-mensalidade-design.md), cujas decisões do §7 valem como
requisito). Substitui a cobrança por resolução como modelo de faturamento: os preços por resolução
das seções anteriores (R$ 1,50 a R$ 75,00) continuam gravados em `usage_record.price_brl` e no
`GET /api/usage`, mas só como preço de tabela; a "cota mensal" dessas seções é hoje o limite
técnico opcional descrito abaixo. Decisões e o motivo de cada uma:

| Tema | Decisão | Motivo (e alternativa descartada) |
| --- | --- | --- |
| Planos | `essencial` R$ 990,00 / 500 créditos / R$ 2,50 por crédito excedente / teto padrão R$ 990,00; `profissional` R$ 2.990,00 / 2.000 / R$ 2,00 / R$ 2.990,00; `enterprise` com mensalidade, créditos e excedente do contrato (colunas do tenant, obrigatórias por CHECK). Catálogo no código; plano só por seed/SQL | Valores nossos (o usuário delegou). Três planos não justificam tabela editável nem rota de admin; troca de plano é comercial |
| Créditos | `query` 1, `analysis` 3, `multi_agent_analysis` 6, `optimization` 6, `evaluation` 2, `backtest` 3, `execution` 20, `data_*` 0; gravados em cada `usage_record` no INSERT | A fatura soma o gravado: mudar um peso não reescreve meses passados. Dados não pesam para não desestimular a ingestão |
| Taxa de execução | `fee_brl` (0,5% do valor) sempre cobrada à parte, fora do teto | O teto limita o excedente de créditos, que o assessor controla; a taxa acompanha o valor executado e já foi aprovada por uma pessoa |
| Excedente e teto | Sem bloqueio ao fim da franquia; bloqueio só quando `créditos do mês + reserva > incluídos + floor(teto ÷ preço)` → 429 `overage_cap_reached` com `Retry-After` até o próximo mês, sem executar nem cobrar. Teto 0 bloqueia só o excedente; `data_*` nunca bloqueiam | O assessor não é bloqueado no meio do mês sem ter atingido o teto que vê; a fatura não traz surpresa |
| Teto fail-closed | Coluna obrigatória com o padrão do plano (trigger); sem teto só com `overage_uncapped = true` (seed/SQL), e a API mostra `overageCapBrl: null` só nesse caso; teto NULL sem uncapped é erro, nunca "sem teto" | Um tenant novo esquecido sem teto gastaria sem limite (achado da revisão) |
| Quem muda o teto | `PATCH /api/billing/overage-cap` com chave `admin` do próprio tenant, de 0 a 1.000.000,00 (2 casas; `null`, número ou chave extra → 422); grava pela função `set_overage_cap` (SECURITY DEFINER, só o tenant fixado), que também desliga `overage_uncapped`; um evento de auditoria por mudança (canal `billing`, só o id da chave e os valores anterior e novo), na mesma transação | Abrir uma política de UPDATE em `tenant` deixaria o `carina_app` mudar plano, limites e suspensão. O teto que o admin define tem de valer, mesmo para quem estava sem teto |
| Reserva sem corrida | Script Lua único reserva o pior caso do ponto de entrada (chat e AOP por cliente 6, `evaluation` 2, `backtest` 3, execução 20), acerta para o real depois do registro (no mês do `created_at`) e estorna tudo se o trabalho falha sem registro; contador ausente é semeado com `SUM(credits)` do banco via `SET NX` | Checar e somar separados deixaria réplicas concorrentes passarem do teto; o banco continua a fonte da fatura, e o contador só decide o bloqueio |
| Execução no teto | A execução aprovada que bate no teto termina `failed` (`overage_cap_reached`) sem rodar o executor; uma falha transitória da reserva (ex.: Redis fora) desfaz a cerca e relança, para nova tentativa; uma retomada concorrente que perdeu a cerca e já não acha `executed_action` relança `ApprovalConflictError` em vez de gravar `skipped` (o thread segue esperando); um thread que já terminou `skipped` sem execução vira `needs_review` passada a carência | Uma ordem aprovada não deve executar semanas depois, no mês seguinte; uma instabilidade não pode perder uma ordem que cabia no teto. Custo: o assessor aprova de novo depois de subir o teto |
| AOP no teto | Aparece como `skipped/quota_exceeded` daquele cliente e dos seguintes | O CHECK de `aop_run.failure_code` e o contrato só aceitam três códigos; um código novo exigiria migração sem mudar o comportamento. Custo: o histórico não distingue cota de teto |
| Fatura | Mês civil de São Paulo; `totalBrl = mensalidade + excedente + taxas`, cada componente arredondado a 2 casas e o total igual à soma deles (CHECK); linhas por tipo de trabalho | Arredondar só o total faria a soma dos componentes exibidos diferir do total por centavos |
| Aberta e fechada | Mês corrente calculado na hora com o plano atual (`open`); o mês M fecha 1 h depois do início de M+1, idempotente pelo único `(tenant_id, month)`, com o plano vigente no fechamento; `invoice` só tem SELECT e INSERT para o `carina_app`. Tenant sem uso recebe a mensalidade; suspenso também é fechado | A carência deixa os registros em voo terminarem; a fatura fechada nunca muda (nem com uso tardio, nem com troca de plano). Sem histórico de planos, uma troca na primeira hora de M+1 (ou um fechamento atrasado) usa o plano novo em M |
| Início | `BILLING_START_MONTH` ou `billing_config.start_month` (o mês seguinte ao da migração); nenhuma fatura antes dele nem antes do mês de criação do tenant (mensalidade inteira, sem pró-rata). Mês corrente antes do início → 404 e sem teto (o `CreditsService` lê o mesmo início; a reserva ainda soma); mês passado sem fatura (inclusive o anterior, até 1 h + `INVOICE_TICK_MS` depois da virada, até o job fechar) → 404; mês futuro → 422. `BILLING_START_MONTH` anterior a `billing_config.start_month` gera um aviso no log | Nada retroativo nem mês parcial cobrado. Teto num mês não faturado bloquearia, logo depois do deploy, quem tem histórico de antes dele (o backfill da 0014 soma esse histórico na semente do contador) sem uma fatura que explique o 429 |
| Escopos | Leitura (`plan`, `invoice`, `invoices`) com `chat`, como o `GET /api/usage`; o teto só com `admin` | Quem conversa precisa ver o que gasta; mudar o limite de gasto é decisão de quem administra a conta |
| `monthly_quota` | Deixou de ser limite de cobrança; continua como limite técnico opcional (0 = sem limite, o padrão), contado em resoluções pelo `QuotaService`, nos mesmos pontos; o 429 por quantidade só existe se ele for maior que 0 | Mantido como freio anti-abuso sem mexer nos pontos de entrada; o limite de gasto é o teto |
| `GET /api/usage` | Continua igual (resumo por resolução com o preço de tabela) | Compatibilidade; a fatura é a fonte do que é cobrado |
| Custo no chat | O `usage` do turno (REST e evento `done`) traz `credits` (do `usage_record`) além de `priceBrl`; a web mostra "N créditos" ("1 crédito") | Spec §4.6: o cliente paga créditos, não o preço de tabela; `priceBrl` fica por compatibilidade |
| Troca de plano | Só por SQL. `UPDATE tenant SET plan = '<novo>', overage_cap_brl = NULL WHERE id = '<tenant>'` aplica o teto padrão do plano novo (trigger `tenant_default_cap`); sem o `overage_cap_brl = NULL` o teto atual fica. Com `overage_uncapped = true` o NULL continua "sem teto" | O teto padrão acompanha o plano só quando o operador pede: zerar o teto SOBRESCREVE um teto que o tenant definiu pelo `PATCH`, então é decisão explícita, combinada com o cliente |

### Limitações da mensalidade

- **Sem cobrança efetiva.** A fatura é calculada e fechada, mas boleto, Pix, cartão e nota fiscal
  ficam para um meio de pagamento a escolher.
- **Sem troca de plano pelo tenant.** O plano muda só por seed/SQL (decisão comercial).
- **Sem pró-rata.** O mês de criação do tenant e uma troca de plano no meio do mês não são
  proporcionalizados.
- **Sem tela na web.** Plano, fatura e teto só existem pela API; o web ainda não mostra mensagem
  própria para `overage_cap_reached`.
- **Plano vigente no fechamento.** Não há histórico de planos (ver a tabela acima).
- **Monitor fora da mensalidade.** O monitoramento por cliente não é cobrado pela plataforma.
- **Contador pode divergir (para cima e para baixo).** Para cima: se a resposta de um EVAL se
  perde depois de o Redis somar, o contador fica até 20 créditos acima no resto do mês (até a chave
  sumir e ser semeada pelo banco); isso só antecipa o bloqueio. Para baixo: se a chave some com
  reservas em voo, a semente pelo banco não as vê e o estorno/acerto delas não acha a chave (ou acha
  a nova e desconta o que não somou); e um turno de chat que falha DEPOIS de a transação do
  `usage_record` commitar estorna a reserva (`release`) de uma resolução que ficou gravada. Nos dois
  casos o contador fica abaixo do banco e a fatura pode passar do teto por pouco: no máximo o número
  de resoluções em voo naquele momento × até 20 créditos (o pior caso de uma execução). A fatura
  vem sempre do banco, então cobra o que foi feito; o teto não é um limite contábil exato.
- **Reserva de chat pode barrar uma execução aprovada.** Perto do limite, os 6 créditos que um
  turno de chat em voo reservou contam até o acerto; uma execução aprovada que reserve nesse
  instante (20 créditos) pode bater no teto e termina `failed` (`overage_cap_reached`, terminal),
  mesmo que, depois do acerto do chat, coubesse. O assessor sobe o teto e aprova de novo.
- **Backfill da 0014 trava `usage_record`.** O UPDATE da tabela inteira roda com `ACCESS
  EXCLUSIVE` em `usage_record` até o fim da migração: nenhuma resolução é gravada nesse tempo. Em
  tabelas grandes, implante numa janela de manutenção.

## Exclusão dos dados de um cliente final (LGPD)

Fluxo em [ARCHITECTURE.md](ARCHITECTURE.md#21-exclusão-de-um-cliente-final-erasure); uso no
[README](../README.md#exclusão-dos-dados-de-um-cliente-final-lgpd); desenho no
[spec](superpowers/specs/2026-12-24-exclusao-dados-design.md).

| Tema | Decisão | Motivo (e alternativa descartada) |
| --- | --- | --- |
| Alcance | Apaga de verdade, numa transação só | Marcar como apagado deixaria o dado no banco; em partes, uma falha deixaria a pessoa pela metade |
| Quem pode | Chave `admin` do próprio tenant | Não tem volta; quem conversa ou aprova não deve poder |
| Auditoria | Sai o texto (e o digest); ficam data, canal, agentes e flags, sem a pessoa | Mantém a prova de que o controle rodou. A aplicação segue sem UPDATE nem DELETE na trilha: só `erase_client` a altera, junto da exclusão |
| Cobrança | Uso e faturas ficam, sem ligação com a pessoa | O trabalho foi feito; apagar mudaria a fatura |
| Ação em execução | 409 `client_busy` | O desfecho de uma ordem não pode se perder no meio |
| Prova | `client_erasure` com ids, chave e data | Mostra que foi feito sem guardar quem era, e permite refazer após restaurar um backup |
| Restauração | As exclusões são refeitas na cópia antes da troca | Um backup antigo traria a pessoa de volta; se refazer falhar, o banco atual continua em uso |

### Limitações da exclusão

- **Backups** guardam os dados até vencerem (14 dias por padrão). Cópias fora do servidor e bancos
  `carina_antes_<data>` precisam ser apagados pelo operador.
- **Restaurar em outro servidor** não refaz as exclusões, que estavam no banco perdido: repita as feitas
  depois da cópia.
- **O que já saiu** para o provedor de IA, webhook, e-mail ou WhatsApp não volta.
- **Texto livre** que cite a pessoa sem ligação com ela (nome de um AOP, conversa de outro cliente) não é
  achado.
- **Redis:** os streams guardam por até 7 dias (30 nas DLQs) o id interno, que não aponta mais para
  ninguém, e o ativo dos alertas.
- **Logs** já gravados guardam o mesmo id interno até girarem.
- **O código pode voltar:** um chat ou uma importação posterior com ele cria um cliente novo, vazio.
- **Guarda legal** (CVM, fiscal) é do tenant, que deve exportar o que precisar antes. Confirme os prazos
  com um advogado.
- Só pela API, sem tela.

## Garantias provadas por testes

Cada linha cita o arquivo e o teste que a prova. Os testes de integração e E2E rodam contra
Postgres e Redis reais (no CI, `pgvector/pgvector:pg17` e `redis:7-alpine`), conectados como
`carina_app`, que é `NOSUPERUSER NOBYPASSRLS`.

| Garantia | Teste |
| --- | --- |
| **Isolamento por RLS** entre tenants e entre clientes; fora de contexto, nada volta (falha fechada) | [`rls-isolation.int.spec.ts`](../apps/api/test/database/rls-isolation.int.spec.ts) (incl. "20 contextos em paralelo… nunca leem dados um do outro"); [`migrations.int.spec.ts`](../apps/api/test/database/migrations.int.spec.ts) ("SELECT em position sem app.tenant_id não devolve nada", "toda tabela de dados tem RLS com FORCE e política") |
| RLS na **busca vetorial/híbrida** (outro cliente do mesmo tenant e outro tenant não veem nada) | [`knowledge.int.spec.ts`](../apps/api/test/knowledge/knowledge.int.spec.ts) |
| Funções `SECURITY DEFINER` não podem ser **sombreadas por tabelas temporárias** | [`migrations.int.spec.ts`](../apps/api/test/database/migrations.int.spec.ts) (`resolve_api_key` e `resolve_api_key_by_id`), [`inbox-integrity.int.spec.ts`](../apps/api/test/database/inbox-integrity.int.spec.ts) (`active_tenant_ids`) |
| **Execução no máximo uma vez**: dois `executeOnce` em paralelo, o mesmo `resume` entregue duas vezes ou por dois workers, retomadas concorrentes do grafo | [`inbox.int.spec.ts`](../apps/api/test/inbox/inbox.int.spec.ts) ("dois em paralelo: o executor roda uma vez…"), [`resume.int.spec.ts`](../apps/api/test/orchestrator/resume.int.spec.ts) ("mesmo resume entregue duas vezes e por dois consumidores"), [`orchestrator.int.spec.ts`](../apps/api/test/orchestrator/orchestrator.int.spec.ts) ("retomadas concorrentes (duas instâncias)") |
| `started` preso vira `needs_review` e **nunca é reexecutado**; cobrança, auditoria e status revertem juntos | [`inbox.int.spec.ts`](../apps/api/test/inbox/inbox.int.spec.ts) (ReconciliationJob, "falha na cobrança…") |
| Decisões concorrentes: só uma vale; a segunda → 409 | [`inbox.int.spec.ts`](../apps/api/test/inbox/inbox.int.spec.ts), [`decision.e2e.spec.ts`](../apps/api/test/inbox/decision.e2e.spec.ts), [`full-flow.e2e.spec.ts`](../apps/api/test/flow/full-flow.e2e.spec.ts) |
| **Preço de servidor no `place_trade`**: um `valueBrl` incoerente do modelo não chega à aprovação nem à taxa (aprovação de R$ 3.000,00, execução cobra R$ 90,00); o payload da aprovação só tem as 8 chaves do servidor; ativo fora da tabela (`unknown_asset`) não cria aprovação; reexecução do nó no mesmo turno reutiliza a primeira cotação; `transfer` não cota | [`orchestrator.int.spec.ts`](../apps/api/test/orchestrator/orchestrator.int.spec.ts) ("R-M7: modelo com valueBrl incoerente…", "ordem padrão de PETR4…", "ativo desconhecido do provedor…", "reexecução do nó executor no mesmo turno…", "transfer não cota…"), [`trade-pricing.spec.ts`](../apps/api/src/modules/agents/trade-pricing.spec.ts) ("descarta toda chave do modelo fora do formato da ordem", "cotação de outro ativo → price_unavailable", "preço zero, negativo ou fora do formato nunca vira ordem", "exatamente na metade arredonda para cima: 3 × 10.005 = 30.015 → 30.02; 1.5 × 10.01 = 15.015 → 15.02") |
| **`place_trade` fora do formato nunca usa o valor do modelo**: com um executor que pula o `refineProposal` (payload malformado, vazio ou nome com espaços), o nó devolve `price_unavailable`, sem lookup, cotação nem aprovação | [`graph.spec.ts`](../apps/api/src/modules/orchestrator/graph.spec.ts) ("place_trade fora do formato vindo de um executor que pula o refineProposal…") |
| **Taxa e notional com 64 dígitos**: R$ 9.899.468.931.549.282,82 a 0,1234% dá fee de R$ 12.215.944.661.531,81 (com 20 dígitos daria ,82) | [`pricing.spec.ts`](../apps/api/src/modules/billing/pricing.spec.ts) ("precisão de 64 dígitos…", "quantidade × preço exato (64 dígitos)…") |
| **Cotação fresca ou nada** (falha fechada): mercado aberto aceita até 5 min e fechado até 5 dias, nos limites exatos; hora futura, preço zero e ativo ausente são recusados; cotação velha em cache provoca uma única nova busca; 20 `priceFor` concorrentes → 1 busca | [`market.service.spec.ts`](../apps/api/src/modules/market/market.service.spec.ts) ("MarketService.priceFor…", "preço zero (falha fechada)", "cotação velha do cache é buscada de novo uma vez"), [`market-service.int.spec.ts`](../apps/api/test/market/market-service.int.spec.ts) (cache de 60 s no Redis real) |
| **Mock e live não se misturam**: o modo entra na chave do cache; cotação com `source` de outro modo é ignorada no cache e recusada pelo `priceFor`; `MARKET_MODE=mock` em produção sobe com `warn` | [`market.service.spec.ts`](../apps/api/src/modules/market/market.service.spec.ts) ("mock e live não se misturam…"), [`market-core.int.spec.ts`](../apps/api/test/market/market-core.int.spec.ts) ("MARKET_LOGGER é provido pelo módulo…") |
| **Planos da brapi**: N símbolos com lote de K viram ceil(N/K) requisições com o mesmo cabeçalho; requisições em série (concorrência 1 por padrão); um lote falho não devolve resultado parcial; hora da cotação limitada a `now` | [`brapi.provider.spec.ts`](../apps/api/src/modules/market/providers/brapi.provider.spec.ts) ("lotes e chamadas em série…", "hora exatamente em now + 2 min passa…"), [`market-core.int.spec.ts`](../apps/api/test/market/market-core.int.spec.ts) ("live: lotes de MARKET_BRAPI_MAX_SYMBOLS_PER_CALL…") |
| **Cota do token protegida**: 20 chamadas com 20 símbolos desconhecidos → 1 busca por símbolo em 60 s (cache negativo); orçamento das rotas esgotado → 503 com `Retry-After` sem cobrança, enquanto o `priceFor` segue com orçamento próprio; zera no minuto seguinte; Redis fora → rotas 502, preço segue | [`market.service.spec.ts`](../apps/api/src/modules/market/market.service.spec.ts) ("cache negativo e orçamento…"), [`market-service.int.spec.ts`](../apps/api/test/market/market-service.int.spec.ts) ("orçamento das rotas no Redis real…"), [`market.e2e.spec.ts`](../apps/api/test/market/market.e2e.spec.ts) ("orçamento de chamadas ao provedor esgotado") |
| **Rotas `/api/market/*`**: sem `market:read` → 403; cada chamada bem-sucedida (inclusive acerto de cache) cobra `data_query` de R$ 0,05; entrada inválida → 422, provedor fora → 502 e orçamento esgotado → 503 com `Retry-After`, todos problem+json, sem cobrança e sem texto interno | [`market.e2e.spec.ts`](../apps/api/test/market/market.e2e.spec.ts) |
| **Benchmark SEAL BR**: sem `eval:run` → 403; o catálogo traz os 42 casos sem nenhuma chave de gabarito; categoria inválida, caso inexistente, 43 respostas ou resposta acima de 20 000 caracteres → 422 sem cobrança; a submissão corrigida cobra `evaluation` uma vez; nenhum log contém o texto das respostas | [`evaluation.e2e.spec.ts`](../apps/api/test/evaluation/evaluation.e2e.spec.ts) ("sem eval:run → 403 problem+json, sem cobrança", "catálogo traz 42 casos sem gabarito (busca recursiva por chaves proibidas)", "submit corrige, agrega e cobra uma vez (usage evaluation 5.00)", "caso inexistente → 422 sem cobrança", "43 respostas ou resposta > 20 000 → 422 sem cobrança", "nenhum log contém o texto das respostas") |
| **O relatório não vaza gabarito**: com a submissão toda errada (42 × "x") e com a toda certa, nenhuma chave `expectedFacts`/`forbidden`/`reference`/`alternatives`/`matched`/`missing` e nenhuma descrição de fato ou referência do dataset em nenhuma string; o resultado de um caso só tem contagens | [`evaluation.e2e.spec.ts`](../apps/api/test/evaluation/evaluation.e2e.spec.ts) ("relatório não vaza gabarito: tudo errado (42 × 'x') e tudo certo"), [`grading.spec.ts`](../apps/api/src/modules/evaluation/grading.spec.ts) ("o resultado só traz contagens: nenhum texto do gabarito"), [`evaluation.spec.ts`](../packages/shared/src/evaluation.spec.ts) ("o resultado de um caso só traz contagens, nunca o texto do gabarito") |
| **Cota mensal no submit**: com cota 1, a segunda submissão → 429 com `Retry-After` e há uma cobrança só; um 422 não gasta a cota; se a cobrança falha, a reserva é devolvida | [`evaluation.e2e.spec.ts`](../apps/api/test/evaluation/evaluation.e2e.spec.ts) ("cota 1: a primeira submissão passa, a segunda → 429 com Retry-After, 1 cobrança só", "cota 1: um 422 não gasta a cota; a submissão válida seguinte → 200"), [`evaluation.controller.spec.ts`](../apps/api/src/modules/evaluation/evaluation.controller.spec.ts) ("quando o record falha, devolve a cota e repassa o erro") |
| **Erros curtos**: id de ~100 KB → 422 com `detail` abaixo de 1 KB; mais de 10 ids inexistentes → a mensagem lista 10 e "e mais K"; `__proto__` → 422 | [`evaluation.e2e.spec.ts`](../apps/api/test/evaluation/evaluation.e2e.spec.ts) ("id de ~100 KB → 422 com detail curto (o id não volta no erro), sem cobrança", "mais de 10 ids inexistentes: a mensagem lista 10 e diz quantos faltam", "chave __proto__ → 422 (não é descartada em silêncio), sem cobrança") |
| **Correção determinística idêntica à do Python** (agregado e linhas de paridade, arredondamento do `round`), sem vazar gabarito nem o texto das respostas nos erros | [`grading.spec.ts`](../apps/api/src/modules/evaluation/grading.spec.ts) ("agregado idêntico ao do Python para as 6 respostas finais por caso", "imita o round(x, 4) do Python, inclusive empates exatos (para o par)", "não vaza gabarito nem referência", "o erro de caso inexistente não carrega o texto das respostas") |
| A chave de demo tem `eval:run`, e o seed reescopa uma chave já existente | [`seed.int.spec.ts`](../apps/api/test/seed/seed.int.spec.ts) ("chave de demo tem eval:run", "rodar o seed de novo reescopa uma chave existente…") |
| **Estratégias e backtest, escopo e isolamento**: sem `builder:run` → 403; a estratégia de outro tenant é 404 no GET e no backtest, sem cobrança; o tenant B não lê nem lista a de A (RLS) | [`builder.e2e.spec.ts`](../apps/api/test/builder/builder.e2e.spec.ts) ("sem builder:run → 403 problem+json, sem cobrança", "estratégia de outro tenant → 404 no GET e no backtest, sem cobrança"), [`builder.int.spec.ts`](../apps/api/test/builder/builder.int.spec.ts) ("tenant B não lê nem lista a estratégia de A") |
| **Backtest cobra uma vez e só no sucesso**: R$ 7,50 (`backtest`); histórico insuficiente (422), provedor fora (502) e orçamento de mercado esgotado (503 com `Retry-After`) não cobram nem gastam cota | [`builder.e2e.spec.ts`](../apps/api/test/builder/builder.e2e.spec.ts) ("backtest cobra uma vez (usage backtest 7.50)", "histórico insuficiente → 422 sem cobrança", "provedor fora → 502 sem cobrança e sem gastar cota", "503 com Retry-After sem cobrança nem cota gasta; histórico em cache segue 200", "sma_cross slow=400 com range=5d → 422 sem tocar o provedor, sem cota e sem cobrança"), [`builder.controller.spec.ts`](../apps/api/src/modules/builder/builder.controller.spec.ts) ("estratégia inexistente (404) não busca histórico, não reserva nem cobra", "%s no histórico não reserva cota nem cobra", "range curto demais para a janela não busca histórico") |
| **Cota mensal no backtest**: com cota 1, o segundo → 429 com `Retry-After` e há uma cobrança só; um 422 não gasta a cota; se a cobrança falha, a reserva é devolvida | [`builder.e2e.spec.ts`](../apps/api/test/builder/builder.e2e.spec.ts) ("cota 1: o primeiro backtest passa, o segundo → 429 com Retry-After, 1 cobrança só", "cota 1: um 422 não gasta a cota; o backtest válido seguinte → 200"), [`builder.controller.spec.ts`](../apps/api/src/modules/builder/builder.controller.spec.ts) ("falha na cobrança estorna a cota e repassa o erro") |
| **Limite de 100 estratégias por tenant**, também com criações simultâneas | [`builder.e2e.spec.ts`](../apps/api/test/builder/builder.e2e.spec.ts) ("limite de 100 estratégias por tenant → 422 na 101ª"), [`builder.int.spec.ts`](../apps/api/test/builder/builder.int.spec.ts) ("101ª estratégia → ValidationError", "criações simultâneas com 99 gravadas: só uma entra (limite atômico)") |
| **Motor sem lookahead, com empate fora da posição e fechamento ≤ 0 recusado** | [`backtest.spec.ts`](../apps/api/src/modules/builder/backtest.spec.ts) ("a posição do dia t usa o sinal de t-1 (captura o dia seguinte ao sinal)", "série totalmente plana: SMAs iguais, empate = fora da posição (0 trocas, equity 100)", "platôs de preço: sinal exato liga e desliga nos empates (3 trocas), equity 100", "fechamento zero recusa o backtest") |
| **Nenhum log contém o nome da estratégia** | [`builder.e2e.spec.ts`](../apps/api/test/builder/builder.e2e.spec.ts) ("nenhum log contém o nome da estratégia") |
| A chave de demo tem `builder:run` | [`seed.int.spec.ts`](../apps/api/test/seed/seed.int.spec.ts) ("chave de demo tem builder:run") |
| **`MARKET_MODE` explícita no compose** (a API recusa subir em produção sem ela): `api`, `worker` e `seed` a definem, com padrão `mock` | [`toolchain.spec.ts`](../apps/api/src/toolchain.spec.ts) ("docker-compose.yml: MARKET_MODE") |
| **Importação: os bytes não sobram.** `import_file` fica vazia ao fechar o job (`done`, arquivo ilegível ou erro inesperado), e a limpeza apaga o arquivo com mais de 1 h marcando o job `expired` | [`imports.int.spec.ts`](../apps/api/test/imports/imports.int.spec.ts) ("OFX de ponta a ponta: done, transações source import, import_file vazio, 1 cobrança, data.ingested", "arquivo ilegível → failed/unreadable, sem bytes e sem cobrança", "erro inesperado → failed/internal, bytes apagados, evento confirmado (handle resolve)", "import_file de 2 h → expired (job mantido, bytes apagados); arquivo recente intocado") |
| **RLS em `import_file`**: outro tenant não lê nem apaga; com cliente fixado, o arquivo de outro cliente do mesmo tenant é invisível; INSERT com `tenant_id` alheio viola a política; o banco recusa bytes acima de 10 MB e a exclusão do job leva o arquivo | [`rls-isolation.int.spec.ts`](../apps/api/test/database/rls-isolation.int.spec.ts) ("tenant B não enxerga import_file de A em SELECT nem apaga em DELETE", "com cliente fixado, o import_file de outro cliente do mesmo tenant é invisível", "INSERT em import_file com tenant_id alheio viola a RLS"), [`migrations.int.spec.ts`](../apps/api/test/database/migrations.int.spec.ts) ("import_file: bytes acima de 10 MB são recusados (23514); 10 MB exatos passam", "apagar o import_job apaga o import_file (ON DELETE CASCADE)") |
| **Importação: sem conteúdo em log, erro, auditoria nem evento.** A descrição de uma transação da fixture não aparece em nenhum deles; a mensagem de erro de linha é fixa (sem interpolação); a de erro de opções não repete o valor enviado; o erro da thread de parse leva só o nome | [`imports.int.spec.ts`](../apps/api/test/imports/imports.int.spec.ts) ("nenhum log, erro de linha, auditoria ou evento contém a descrição de uma transação da fixture"), [`row-errors.spec.ts`](../apps/api/src/modules/imports/parsers/row-errors.spec.ts) ("não tem interpolação"), [`imports.service.spec.ts`](../apps/api/src/modules/imports/imports.service.spec.ts) ("a mensagem de erro de opções não repete o valor enviado"), [`parse-file.spec.ts`](../apps/api/src/modules/imports/parse-file.spec.ts) ("erro dentro da thread → ParseThreadError só com o nome do erro (nunca a mensagem)") |
| **Importação idempotente**: o mesmo arquivo → 200 com o mesmo job, sem novo evento nem cobrança; envios concorrentes criam um job só; reentrega do `import.requested` e dois handles concorrentes processam uma vez; reenviar depois de `stuck` termina `done` sem duplicar; o `externalId` derivado é estável | [`imports.e2e.spec.ts`](../apps/api/test/imports/imports.e2e.spec.ts) ("o mesmo arquivo de novo: 200 com o mesmo id, sem novo job, evento nem cobrança", "uploads concorrentes do mesmo arquivo criam um job só"), [`imports.int.spec.ts`](../apps/api/test/imports/imports.int.spec.ts) ("reentrega do mesmo import.requested não processa de novo (claim)", "dois handles concorrentes do mesmo evento: só um processa", "reenvio após stuck: lote 1 gravado, worker caiu → limpeza marca stuck → reenvio → done sem duplicar"), [`external-id.spec.ts`](../apps/api/src/modules/imports/parsers/external-id.spec.ts) ("é estável") |
| **Reenvio de job `failed`**: o mesmo job volta a `queued` com opções novas, bytes regravados e contadores zerados; com 5 ativos o reenvio dá 429 com `Retry-After` e o job `failed` fica intacto | [`imports.e2e.spec.ts`](../apps/api/test/imports/imports.e2e.spec.ts) ("job failed + reenvio: 202 com o mesmo id, opções novas, bytes regravados, zerado, novo evento", "5 ativos + reenvio de um failed: 429 com Retry-After e o job failed fica intacto"), [`imports.service.spec.ts`](../apps/api/src/modules/imports/imports.service.spec.ts) ("5 ativos + failed existente: 429 sem reenfileirar") |
| **Limites da importação**: vazio → 422, acima de 10 MB → 413 (e 10 MB exatos passam), sexto job ativo → 429 com `Retry-After`; zip bomb e razão de compressão recusados sem inflar; mais de 100 000 linhas → `limit_exceeded`; o parse é encerrado aos 30 s; a thread que estoura a heap termina em `limit_exceeded` | [`imports.e2e.spec.ts`](../apps/api/test/imports/imports.e2e.spec.ts) ("arquivo ausente ou vazio: 422", "acima de 10 MB: 413 problem+json, nada gravado", "exatamente 10 MB passa", "sexto job ativo: 429 com Retry-After; o mesmo arquivo já enfileirado ainda responde 200"), [`xlsx-reader.spec.ts`](../apps/api/src/modules/imports/parsers/xlsx-reader.spec.ts) ("zip bomb (entrada que declara 60 MB) é recusado como limite, sem inflar", "razão de compressão acima de 200 é recusada"), [`csv.spec.ts`](../apps/api/src/modules/imports/parsers/csv.spec.ts) ("mais de 100 000 linhas -> limit_exceeded"), [`parse-file.spec.ts`](../apps/api/src/modules/imports/parse-file.spec.ts) ("parser que dorme 31 s: a thread é encerrada aos 30 s → limit_exceeded (relógio fake)", "thread que estoura a memória (ERR_WORKER_OUT_OF_MEMORY) → limit_exceeded, não erro") |
| **Substituição de posições da B3**: a posição importada das instituições do arquivo é substituída, `api` e `synthetic` ficam intactas; fotografia mais antiga não substitui nada (`stale_snapshot`, sem cobrança nem evento); duas importações concorrentes terminam com a mais nova, em qualquer ordem | [`ingestion.int.spec.ts`](../apps/api/test/data-ingestion/ingestion.int.spec.ts) ("remove o ativo vendido da mesma instituição; preserva outra instituição e source api/synthetic", "keepInstitutions: grava, mas não apaga nada dessas instituições", "fotografia mais antiga: stale, nada muda, nenhuma cobrança, nenhum evento", "concorrência: a fotografia mais nova vence em qualquer ordem de chegada, sem união"), [`imports.int.spec.ts`](../apps/api/test/imports/imports.int.spec.ts) ("B3: a posição importada das instituições do arquivo é substituída; api intocada", "B3: linha recusada (fórmula sem valor) não apaga a posição anterior do ativo; a instituição só recebe as válidas", "B3 com fotografia mais antiga que a gravada: stale_snapshot em todas, nada substituído → no_valid_rows") |
| **Cobrança por lote da importação**: 2.500 transações → 3 lotes, 3 cobranças, progresso 1000/2000/2500 | [`imports.int.spec.ts`](../apps/api/test/imports/imports.int.spec.ts) ("CSV de 2 500 transações → 3 lotes, 3 cobranças, progresso 1000/2000/2500") |
| **Worker travado perde o job**: depois de `stuck` e reenvio, o worker antigo não avança nem fecha o job tomado por outro (`claim_token`); a limpeza só enxerga tenants com trabalho, sob lock global | [`imports.int.spec.ts`](../apps/api/test/imports/imports.int.spec.ts) ("worker travado (não morto) perde o job: stuck → reenvio → outro claim; o antigo não avança nem fecha", "limpeza: só enxerga tenants com trabalho; outro tenant não é tocado; lock global") |
| **Isolamento da importação entre tenants**: o mesmo arquivo em tenants diferentes gera jobs independentes; job de outro tenant → 404; escopos `data:write`/`chat`; o progresso só chega ao socket do mesmo tenant e cliente | [`imports.e2e.spec.ts`](../apps/api/test/imports/imports.e2e.spec.ts) ("o mesmo arquivo em tenants diferentes gera jobs independentes", "job de outro tenant, id inexistente ou malformado: 404; sem escopo: 403", "chave sem data:write: 403; sem chave: 401"), [`ws.e2e.spec.ts`](../apps/api/test/chat/ws.e2e.spec.ts) ("socket do cliente recebe import_progress e import_finished done; outro tenant não recebe nada") |
| **No máximo 3 especialistas por turno**, na ordem fixa do plano, na heurística e no `normalizePlan`; uma pergunta que casa 5 áreas roda só 3 | [`heuristic.spec.ts`](../apps/api/src/modules/orchestrator/heuristic.spec.ts) ("corta em 3 na ordem fixa: imposto + risco + aposentadoria + projeção + assessor → [risk, predictor, strategist]", "normalizePlan corta em 3 e mantém a ordem do modelo depois de deduplicar"), [`chat.e2e.spec.ts`](../apps/api/test/chat/chat.e2e.spec.ts) ("pergunta que casa 5 áreas roda só 3 especialistas") |
| **Palavras-chave sem falso positivo**: "IR" sozinho, o verbo "ir" e "impostor" não acionam o `tax`; "imposto de renda", "IRPF" e "declaração de IR" (com espaços múltiplos) acionam; "metade", "cometa", "irmão" e "assessoria" não acionam ninguém | [`heuristic.spec.ts`](../apps/api/src/modules/orchestrator/heuristic.spec.ts) ("'(IR)' sozinho não aciona tax (minúsculas perdem a caixa); 'ir' verbo e 'impostor' também não", "\"imposto de renda\" → tax (frase fixada, além de impostos?)", "declaração de IR tolera espaços múltiplos entre as palavras", "tax: declaração de IR, IRPF, impostos e pós-imposto", "limite de palavra: metade, cometa, irmão, assessoria não acionam ninguém") |
| **Saída forjada dos novos especialistas é recusada**: alocação que soma 90, `pct` ou `successProbability` fora da faixa, IR negativo, seis perguntas ao assessor e listas ou textos grandes demais viram `AllProvidersFailedError`; os limites exatos passam | [`agents.spec.ts`](../apps/api/src/modules/agents/agents.spec.ts) ("strategist recusa alocação que soma 90 → AllProvidersFailedError", "strategist aceita soma 100 e a tolerância de 0,5", "strategist recusa successProbability fora de 0..1", "tax recusa estimatedTaxBrl negativo", "tax aceita IR zero e o máximo de 16 dígitos", "assessor_liaison recusa 6 perguntas e item com 501 caracteres", "assessor_liaison aceita 5 perguntas de 500 caracteres"); schemas em [`agents.spec.ts`](../packages/shared/src/agents.spec.ts) ("StrategyPlan recusa successProbability 1.5 e byYear 1999", "TaxAdvice exige Money em estimatedTaxBrl e consultAccountant boolean", "AssessorBrief exige de 1 a 5 perguntas") |
| **Prompts dos novos agentes**: terminam com o aviso de conteúdo não confiável; o researcher diz que não tem acesso à web e o assessor_liaison que só redige e lista o que revela | [`agents.spec.ts`](../apps/api/src/modules/agents/agents.spec.ts) ("todos os prompts novos terminam com o aviso de conteúdo não confiável", "prompt do researcher diz que não tem acesso à web", "prompt do assessor_liaison diz que só redige e lista o que é revelado") |
| **Pergunta de imposto de ponta a ponta (mock)**: plano com `tax`, `agent_result` válido em `TaxAdviceSchema` e síntese | [`chat.e2e.spec.ts`](../apps/api/test/chat/chat.e2e.spec.ts) ("pergunta de imposto: plano com tax, resultado válido em TaxAdviceSchema e síntese") |
| **Categorizer**: `kind` vence a descrição; Mercado Livre, Mercado Pago, "mercado financeiro", Uberlândia, "aguardando" e "R$ 199,00" não casam; acento decomposto casa; sem regra → `null` | [`categorize.spec.ts`](../apps/api/src/modules/data-ingestion/categorize.spec.ts) (tabela `categorize`: "kind vence a descrição", "Mercado Livre não é alimentação", "Mercado Pago não é alimentação", "Uberlândia não casa uber", "R$ 199,00 não casa 99", "FARMÁCIA em NFD → saúde", "texto sem regra → null") |
| **Categoria enviada nunca é sobrescrita**, e sem regra o item não ganha "outros" | [`categorize.spec.ts`](../apps/api/src/modules/data-ingestion/categorize.spec.ts) ("mantém a categoria enviada e não inventa 'outros'"), [`ingestion.int.spec.ts`](../apps/api/test/data-ingestion/ingestion.int.spec.ts) ("transação sem categoria é gravada com a inferida; com categoria enviada, a enviada prevalece") |
| **Categorização idempotente**; no reenvio da mesma transação vale o último envio | [`ingestion.int.spec.ts`](../apps/api/test/data-ingestion/ingestion.int.spec.ts) ("reenviar o lote sem categoria grava a inferida de novo (idempotente)", "reenvio com e sem categoria: vale a do último envio") |
| **Importação categorizada**: o OFX importado sai com categorias onde a regra casa | [`imports.int.spec.ts`](../apps/api/test/imports/imports.int.spec.ts) ("OFX importado sai com categorias inferidas onde a regra casa") |
| **Cartões dos novos agentes**: strategist, tributário (aviso de contador só com `consultAccountant`), assessor (todo o `sharedData` e o aviso de que nada foi enviado) e pesquisa; resultado fora do schema cai no render genérico | [`ChatView.test.tsx`](../apps/web/src/features/chat/ChatView.test.tsx) ("cartão tributário mostra o IR em R$ e o aviso de contador só com consultAccountant", "cartão do assessor numera as perguntas e avisa que nada foi enviado", "cartão do assessor mostra os dados compartilhados além das perguntas", "cartão do assessor avisa quando a pergunta não tem o que revela", "resultado fora do schema cai no render genérico") |
| **Fluxo completo** pela fiação de produção: 403 sem `inbox:decide`, execução pelo ResumeWorker, R$ 90,00 cobrados, auditoria, inbox vazia e isolamento de um segundo tenant | [`full-flow.e2e.spec.ts`](../apps/api/test/flow/full-flow.e2e.spec.ts) |
| **Retomada entre tenants impossível**; eventos forjados não executam nada | [`orchestrator.int.spec.ts`](../apps/api/test/orchestrator/orchestrator.int.spec.ts) ("outro tenant não retoma nem lê o thread"), [`resume.int.spec.ts`](../apps/api/test/orchestrator/resume.int.spec.ts) ("eventos forjados ou venenosos…") |
| **Append-only**: em `usage_record` e `audit_event`, o INSERT do `carina_app` passa e UPDATE, DELETE e TRUNCATE falham com 42501 (permission denied) | [`migrations.int.spec.ts`](../apps/api/test/database/migrations.int.spec.ts); pelo cliente Prisma do serviço (UPDATE e DELETE recusados): [`watchtower.int.spec.ts`](../apps/api/test/watchtower/watchtower.int.spec.ts) |
| A auditoria guarda a pergunta com **CPF, CNPJ, e-mail, telefone e cartão mascarados** e truncada em 500 caracteres, e a resposta **só como digest** (nunca o texto) | [`mask-pii.spec.ts`](../apps/api/src/modules/watchtower/mask-pii.spec.ts), [`watchtower.e2e.spec.ts`](../apps/api/test/watchtower/watchtower.e2e.spec.ts) ("a pergunta gravada é mascarada…"), [`watchtower.int.spec.ts`](../apps/api/test/watchtower/watchtower.int.spec.ts) |
| **Ticket WS de uso único**; vencido ou malformado → 4401 | [`ws.e2e.spec.ts`](../apps/api/test/chat/ws.e2e.spec.ts) ("ticket reutilizado…") |
| **Chave revogada, escopo removido ou tenant suspenso com o socket aberto**: o próximo turno é recusado e o socket fecha; um socket **ocioso** é revalidado a cada heartbeat, para de receber o push da inbox e fecha com 4401 | [`ws.e2e.spec.ts`](../apps/api/test/chat/ws.e2e.spec.ts) ("Chat WebSocket: revalidação da chave e tempo máximo de vida" e "revogação com o socket ocioso") |
| A **mesma ordem pedida de novo** no mesmo thread é um pedido novo (id da aprovação inclui o turno): nova aprovação pendente, executada só depois da decisão | [`orchestrator.int.spec.ts`](../apps/api/test/orchestrator/orchestrator.int.spec.ts) ("a mesma ordem repetida no mesmo thread") |
| Aprovação `approved` **órfã** (o thread não espera por ela, conferido no checkpoint pelo worker) termina em `needs_review`, auditada, sem executar. Uma aprovação **esperada** nunca é fechada pela reconciliação: depois de 1 h segue republicada com backoff e aviso, e executa quando o worker volta. Uma espera presa por execução já terminal é curada no próximo turno, sem executar | [`resume.int.spec.ts`](../apps/api/test/orchestrator/resume.int.spec.ts) ("aprovação aprovada órfã", "aprovada e ESPERADA pelo thread além de 1 h", "execução já terminal (needs_review)", "corrida: fechamento de órfã…") |
| O broadcast da inbox só chega ao socket do **mesmo tenant e cliente** | [`ws.e2e.spec.ts`](../apps/api/test/chat/ws.e2e.spec.ts) ("broadcast da inbox") |
| **Streams**: retentativa, DLQ após 5 entregas, dedup por `eventId`, entrada inválida não derruba o loop | [`streams.int.spec.ts`](../apps/api/test/redis/streams.int.spec.ts), [`resume.int.spec.ts`](../apps/api/test/orchestrator/resume.int.spec.ts) |
| **Streams: limpeza sem perda**: apaga por idade só o que todos os grupos confirmaram; entrada não lida ou pendente segura o corte; consumidor morto sai e o que tem pendência fica | [`streams.int.spec.ts`](../apps/api/test/redis/streams.int.spec.ts) ("limpeza (trim e consumidores mortos)") |
| **Ingestão idempotente**: o mesmo lote duas vezes não duplica; lote cobrado ⇔ lote gravado | [`ingestion.e2e.spec.ts`](../apps/api/test/data-ingestion/ingestion.e2e.spec.ts) |
| **Limites atômicos**: 50 `reserve` concorrentes com cota 10 → exatamente 10; 429 sempre com `Retry-After` | [`limits.int.spec.ts`](../apps/api/test/limits/limits.int.spec.ts) |
| **Watchtower sem ReDoS**: tempo linear em entradas adversariais de 1 MB; paridade com o Python | [`inspect-text.perf.spec.ts`](../apps/api/src/modules/watchtower/inspect-text.perf.spec.ts), [`inspect-text.parity.spec.ts`](../apps/api/src/modules/watchtower/inspect-text.parity.spec.ts) |
| Logs **sem chave, ticket nem query string**; requisições levam `tenantId`/`keyId` | [`health.e2e.spec.ts`](../apps/api/test/health/health.e2e.spec.ts) ("logs de requisição") |
| **Regra do alerta**: 5,00% e −5,00% alertam (limite inclusivo), 4,99% não; nulo, mercado fechado e `source` de outro modo → nada; variação que não cabe em `numeric(9,4)` → nada; limite diferente do padrão vale nos dois sentidos | [`detect-move.spec.ts`](../apps/api/src/modules/monitor/detect-move.spec.ts) ("5,00% e −5,00% alertam (limite inclusivo)", "4,99% não alerta", "changePct nulo, mercado fechado ou source de outro modo → null", "variação absurda (\|changePct\| que não cabe em numeric(9,4)) → null", "limite diferente do padrão vale nos dois sentidos") |
| **Monitor: fora do pregão não cota, lock impede ciclo duplo**: fora do pregão o ciclo não lê posições nem cota; lock tomado por outra réplica → ciclo pulado; o lock `monitor:tick` é tomado antes de cotar e liberado no fim; lock perdido aborta o ciclo | [`monitor.job.spec.ts`](../apps/api/src/modules/monitor/monitor.job.spec.ts) ("fora do pregão não cota nem lê posições (closed=true)", "lock tomado por outra réplica → skipped", "toma o lock monitor:tick antes de cotar e o libera no fim", "lock perdido antes de gravar aborta o ciclo"); [`monitor.int.spec.ts`](../apps/api/test/monitor/monitor.int.spec.ts) ("fora do pregão o ciclo é vazio e outra réplica com o lock pula o ciclo") |
| **Rodízio sem travar**: 45 símbolos em três ciclos, o quarto recomeça; cursor que saiu da carteira segue do próximo maior; orçamento esgotado para o cursor no último cotado (ou o mantém, sem erro); símbolo desconhecido do provedor não trava o rodízio; cache expirado entre ciclos não repete a janela | [`monitor.job.spec.ts`](../apps/api/src/modules/monitor/monitor.job.spec.ts) ("rodízio: 45 símbolos, limite 20 → três ciclos cobrem todos, na ordem, e o quarto recomeça", "rodízio: símbolo do cursor que saiu da carteira não trava; segue do próximo maior", "orçamento esgotado no meio: cursor para no último cotado, sem erro", "orçamento esgotado antes de qualquer cotação: cursor não anda", "símbolo desconhecido do provedor no começo do lote não trava o rodízio (orçamento esgotado)", "símbolo desconhecido no meio do lote: o cursor passa por ele", "cache expirado entre ciclos não faz o rodízio repetir a mesma janela") |
| **Orçamento do monitor é separado**: esgotá-lo não afeta rotas nem `priceFor` e vice-versa; esgotado, devolve o cache com `exhausted` e sem lançar; acerto de cache não consome; Redis fora lança sem chamar o provedor | [`market.service.spec.ts`](../apps/api/src/modules/market/market.service.spec.ts) ("monitorQuotes usa orçamento próprio: esgotá-lo não afeta quotes nem priceFor", "esgotar rotas e preço não afeta o monitor", "monitorQuotes com orçamento esgotado devolve o cache e exhausted=true, sem lançar", "monitorQuotes: acerto de cache não consome o orçamento do monitor", "monitorQuotes com Redis fora do ar lança (falha fechada, sem provedor) e nunca MarketDataBusyError") |
| **Alerta gravado sob o tenant certo e publicado só depois do commit**; um alerta já existente não é publicado; falha num tenant ou num insert não impede os demais; falha ao publicar só é logada; nenhum log contém valor de posição | [`monitor.job.spec.ts`](../apps/api/src/modules/monitor/monitor.job.spec.ts) ("variação de −6% grava o alerta de cada cliente com o ativo, sob o tenant certo, e publica depois do COMMIT", "alerta que já existia (insertIfNew → null) não é publicado", "falha num tenant é logada (só ids) e os demais seguem", "falha num insert é logada (só ids) e os demais alertas do tenant seguem", "falha ao publicar só é logada", "nenhum log contém valor de posição") |
| **Um alerta por dia e sentido, sem spam**: o segundo ciclo no mesmo dia não duplica nem publica de novo; a virada do dia em São Paulo alerta de novo; o sentido oposto no mesmo dia grava | [`monitor.int.spec.ts`](../apps/api/test/monitor/monitor.int.spec.ts) ("segundo ciclo no mesmo dia não duplica nem publica de novo", "virada do dia em São Paulo alerta de novo", "insertIfNew grava uma vez por dia e sentido; segundo insert devolve null", "mesmo ativo, sentido oposto no mesmo dia grava") |
| **Ciclo completo contra Postgres e Redis reais**: dois tenants e cotação forjada de −6% gravam os alertas sob o tenant certo e publicam `monitor.alert` | [`monitor.int.spec.ts`](../apps/api/test/monitor/monitor.int.spec.ts) ("ciclo com dois tenants e cotação forjada de −6% grava alertas sob o tenant certo e publica monitor.alert") |
| **RLS em `portfolio_alert`**: o tenant B não lê nem insere alerta de cliente de A; o banco recusa direção fora de up/down; apagar o cliente apaga os alertas (cascade) | [`monitor.int.spec.ts`](../apps/api/test/monitor/monitor.int.spec.ts) ("RLS: tenant B não lê nem insere alerta de cliente de A", "direction fora de up/down é recusada pelo banco (CHECK)", "apagar o cliente apaga os alertas (cascade)") |
| **`monitor_tenant_ids()`**: `SECURITY DEFINER` do `carina_migrator`, `EXECUTE` só para `carina_app`; ignora tenant suspenso e tenant sem posição de investimento | [`monitor.int.spec.ts`](../apps/api/test/monitor/monitor.int.spec.ts) ("monitor_tenant_ids: SECURITY DEFINER do carina_migrator, EXECUTE só para carina_app", "tenantIds ignora tenant suspenso e tenant sem posição de investimento", "watchList só traz investment com asset_code") |
| **Rota `GET /alerts`**: lista do mais novo e pagina com cursor; cliente de outro tenant → 404; sem escopo `chat` → 403; `limit` 51 ou 0, não numérico e cursor inválido → 422 | [`monitor.e2e.spec.ts`](../apps/api/test/monitor/monitor.e2e.spec.ts) ("GET /alerts lista do mais novo, pagina com cursor", "cliente de outro tenant → 404", "chave sem escopo chat → 403; sem chave → 401", "limit 51 → 422; limit 0, não numérico e cursor inválido também"); [`monitor.int.spec.ts`](../apps/api/test/monitor/monitor.int.spec.ts) ("list pagina do mais novo para o mais antigo com cursor", "list com cursor inválido lança ValidationError") |
| **`portfolio_alert` só chega ao socket do mesmo tenant e cliente**, e o `InboxBroadcast` não lê o banco | [`monitor.e2e.spec.ts`](../apps/api/test/monitor/monitor.e2e.spec.ts) ("recebe portfolio_alert do próprio cliente e não o de outro cliente/tenant"); [`inbox-broadcast.spec.ts`](../apps/api/src/modules/chat/inbox-broadcast.spec.ts) ("monitor.alert vira portfolio_alert só para a chave do evento, sem ler o banco") |
| **Painel "Alertas da carteira"**: lista com o texto fixo, alerta ao vivo no topo sem duplicar, aviso de que não é recomendação, código do ativo como texto (sem interpretar HTML) | [`AlertsPanel.test.tsx`](../apps/web/src/features/alerts/AlertsPanel.test.tsx) ("lista os alertas da API com o texto fixo", "alerta ao vivo entra no topo e não duplica um já listado", "rodapé diz que não é recomendação", "renderiza o código do ativo como texto, sem interpretar HTML") |
| Provedores fora: REST → 503 com `Retry-After`; WS → evento `error` sem texto interno; nos dois, cota devolvida e nada cobrado | [`chat.e2e.spec.ts`](../apps/api/test/chat/chat.e2e.spec.ts), [`ws.e2e.spec.ts`](../apps/api/test/chat/ws.e2e.spec.ts) |
| **AOPs: escopo e isolamento**: sem `aops:manage` → 403 e sem chave → 401; AOP de outro tenant é 404 em ler, PATCH, run e runs | [`aops.e2e.spec.ts`](../apps/api/test/aops/aops.e2e.spec.ts) ("sem aops:manage → 403 problem+json; sem chave → 401", "outro tenant → 404 em ler, PATCH, run e runs; a lista não vaza") |
| **AOPs: criar compila e não cobra**; sem agentes → 422; `clientIds` vazio ou com 21 → 422; PATCH liga e desliga | [`aops.e2e.spec.ts`](../apps/api/test/aops/aops.e2e.spec.ts) ("cria (201) compilando, lista e lê; criar não cobra", "descrição sem agentes → 422 com a lista de agentes", "clientIds vazio ou com 21 ids → 422; id desconhecido é aceito (vira client_not_found na execução)", "PATCH liga e desliga; corpo inválido → 422") |
| **AOPs: disparo manual**: 202 com `fireAt` em milissegundos (+1 ms no `.000` de um minuto cheio), o worker grava a execução, `last_fire_at` não muda e o segundo no mesmo minuto é 409 `manual_run_too_soon`; desligado → 409 `aop_disabled` sem gastar o minuto; id inexistente → 404 | [`aops.e2e.spec.ts`](../apps/api/test/aops/aops.e2e.spec.ts) ("run → 202 e o worker grava a execução; last_fire_at não muda; segundo run no mesmo minuto → 409", "run de AOP desligado → 409 e não consome o minuto", "run de id inexistente → 404 sem tocar o guard do minuto"); [`aop.job.spec.ts`](../apps/api/src/modules/aops/aop.job.spec.ts) ("disparo manual roda com o fireAt do evento, sem tocar em last_fire_at", "disparo agendado vencido antes de um manual ainda roda no tick seguinte"); [`aops.controller.spec.ts`](../apps/api/src/modules/aops/aops.controller.spec.ts) ("fireAt no milissegundo .000 de um minuto cheio ganha +1 ms (nunca igual a um horário agendado)", "AOP desligado → 409 aop_disabled, sem tocar o guard do minuto", "segundo disparo no minuto → 409 manual_run_too_soon com Retry-After") |
| **AOPs: histórico paginado** do mais novo, com `limit` e cursor validados | [`aops.e2e.spec.ts`](../apps/api/test/aops/aops.e2e.spec.ts) ("runs pagina (mais novos primeiro), valida limit e cursor") |
| **AOPs: nenhum log contém a descrição**, e o log da rota existe; o erro do compilador vai ao log só com nome e código | [`aops.e2e.spec.ts`](../apps/api/test/aops/aops.e2e.spec.ts) ("nenhum log contém a descrição"); [`compiler.spec.ts`](../apps/api/src/modules/aops/compiler.spec.ts) ("erro do modelo vai ao log só com nome e código (nunca a mensagem, que pode trazer a descrição)") |
| **AOPs: a descrição é dado**, nunca instrução: vai numa mensagem `human` isolada, ao compilador e aos agentes, nunca no prompt de sistema | [`aop-runner.spec.ts`](../apps/api/src/modules/aops/aop-runner.spec.ts) ("pergunta aos agentes contém a descrição como dado (mensagem human isolada, nunca no system)"); [`compiler.spec.ts`](../apps/api/src/modules/aops/compiler.spec.ts) ("a descrição vai como mensagem human isolada, nunca no system prompt") |
| **AOPs: primeiro disparo no próximo horário**: criar ou religar não dispara um horário que já passou | [`aop-run.int.spec.ts`](../apps/api/test/aops/aop-run.int.spec.ts) ("AOP recém-criado não dispara antes do próximo horário", "religar um AOP não dispara o horário perdido") |
| **AOPs: teto de 50 sem custo de LLM**: no limite, 422 sem chamar o compilador | [`aops.controller.spec.ts`](../apps/api/src/modules/aops/aops.controller.spec.ts) ("no limite de AOPs → 422 sem chamar o compilador (sem custo de LLM)"); [`aops.e2e.spec.ts`](../apps/api/test/aops/aops.e2e.spec.ts) ("no limite de 50 AOPs → 422 sem chamar o compilador") |
| **AOPs: disparo agendado idempotente**: duas réplicas no mesmo horário rodam uma vez; a reentrega do manual não roda nem cobra de novo | [`aop.job.spec.ts`](../apps/api/src/modules/aops/aop.job.spec.ts) ("duas réplicas no mesmo fire (lock expirado entre elas) → roda uma vez (RF 1)"); [`aop-run.int.spec.ts`](../apps/api/test/aops/aop-run.int.spec.ts) ("duas réplicas no mesmo fire (sem o lock global entre elas) → roda uma vez (claimFire)", "reentrega de aop.run_requested não roda de novo nem cobra duas vezes; não toca em last_fire_at"); [`aops.int.spec.ts`](../apps/api/test/aops/aops.int.spec.ts) ("claimFire: só o primeiro de dois concorrentes ganha") |
| **AOPs: execução por cliente**: grava `aop_run`, `usage_record` e `audit_event` do cliente certo; cota esgotada no meio pula os seguintes sem cobrar; cliente removido não roda nem cobra; todos os agentes falham → sem cobrança | [`aop-run.int.spec.ts`](../apps/api/test/aops/aop-run.int.spec.ts) ("AOP semanal vencido → aop_run gravado, usage_record e audit_event com o cliente certo", "cota esgotada no meio: os seguintes ficam skipped/quota_exceeded, sem cobrança", "cliente removido depois de criar o AOP: sem execução nem cobrança dele; os outros rodam"); [`aop-runner.spec.ts`](../apps/api/src/modules/aops/aop-runner.spec.ts) ("todos falham → failed/agents_failed, cota estornada, sem cobrança") |
| **AOPs: agenda em São Paulo**: `previousFire` confere com o Python (UTC↔São Paulo), 23h de São Paulo continua no dia certo, e a varredura de 40 dias é monotônica | [`schedule.spec.ts`](../apps/api/src/modules/aops/schedule.spec.ts) ("23h de São Paulo já é o dia seguinte em UTC: o disparo continua no dia de São Paulo", "varrendo 40 dias de 15 em 15 min: o disparo é monotônico, no máximo 24h atrás e muda uma vez por dia") |
| **AOPs: compilador não confiável**: normaliza a saída do modelo (descarta inválidos e executor, corta em 3), cai na heurística e, sem agentes, recusa | [`compiler.spec.ts`](../apps/api/src/modules/aops/compiler.spec.ts) ("normaliza a saída do modelo: descarta inválidos e executor, mapeia, dedupa, ordena e corta em 3", "modelo falha: usa a heurística", "sem agentes (modelo e heurística): ValidationError com a lista de agentes") |
| **AOPs: RLS e limite**: o tenant B não lê nem grava `aop_run` de A; o 51º AOP é recusado; criações simultâneas respeitam o limite | [`aops.int.spec.ts`](../apps/api/test/aops/aops.int.spec.ts) ("aop_run sob RLS: B não lê nem grava execução no AOP ou cliente de A", "51º AOP → ValidationError", "criações simultâneas com 49 gravados: só uma entra (limite atômico)") |
| **Notificações: escopo e CRUD**: sem `notifications:manage` → 403; webhook criado com `secret` que nenhum GET devolve; email sem `secret`; 11º → 422; PATCH só de `enabled`/`events`/`name` (url, emails, kind ou chave extra → 422); DELETE leva as entregas; `rotate-secret` devolve outro segredo (email → 422); destino de outro tenant → 404 em todas as rotas | [`notifications.e2e.spec.ts`](../apps/api/test/notifications/notifications.e2e.spec.ts) ("sem notifications:manage → 403…", "cria webhook (201) com `secret`…", "11º destino do tenant → 422", "PATCH muda events/enabled/name…", "DELETE → 204…", "rotate-secret devolve outro segredo…", "destino de outro tenant (ou id malformado) → 404 em todas as rotas") |
| **Notificações: SSRF na criação**: loopback, `::1`, metadados de nuvem, rede privada e host que não resolve → 422 com mensagem fixa, nada gravado; `http:` recusado em produção | [`notifications.e2e.spec.ts`](../apps/api/test/notifications/notifications.e2e.spec.ts) ("URL que resolve para endereço interno → 422…"); [`notifications.controller.spec.ts`](../apps/api/src/modules/notifications/notifications.controller.spec.ts) ("em produção, http: é recusado (422)…") |
| **Notificações: SSRF no envio**: DNS que passa a apontar para endereço interno → `blocked_address` sem conexão; conexão no IP validado; 302 para `169.254.169.254` não é seguido; host com um IP público e um privado é recusado | [`webhook.channel.spec.ts`](../apps/api/src/modules/notifications/channels/webhook.channel.spec.ts) ("lookup que devolve 10.0.0.1 no envio…", "conecta no endereço validado sem nova resolução…", "302 para 169.254.169.254…"); [`address-guard.spec.ts`](../apps/api/src/modules/notifications/address-guard.spec.ts) ("host com um A público e um privado → BlockedAddressError") |
| **Notificações: teste e assinatura**: `test` → 202 e o receptor local recebe o `ping` com assinatura válida pelo segredo da criação; o segundo no minuto → 409 `test_too_soon` com `Retry-After` | [`notifications.e2e.spec.ts`](../apps/api/test/notifications/notifications.e2e.spec.ts) ("test → 202 e o receptor local recebe o ping…", "segundo test no mesmo minuto → 409…"); [`signature.spec.ts`](../apps/api/src/modules/notifications/signature.spec.ts) |
| **Notificações: entrega**: uma entrega por destino assinante, sem duplicar na reentrega; tenant suspenso não enfileira; retry e 5ª tentativa; falha definitiva; destino desligado; expiração de 24 h; um destino falho não derruba os outros e os logs não levam URL, e-mail nem segredo | [`delivery.int.spec.ts`](../apps/api/test/notifications/delivery.int.spec.ts); [`notifications.int.spec.ts`](../apps/api/test/notifications/notifications.int.spec.ts) ("dois claimDue concorrentes não pegam a mesma linha", "complete com posse vencida não sobrescreve…") |
| **Notificações: volta justa e prazo do DNS**: com 8 tenants cheios, uma volta serve todos (parte justa do teto, não os 5 primeiros); um webhook preso de um tenant não segura o envio dos outros na mesma volta; DNS sem resposta → `retry/timeout` dentro do prazo do envio (o prazo cobre resolução + requisição); na criação, DNS sem resposta → 422 em 5 s | [`delivery.int.spec.ts`](../apps/api/test/notifications/delivery.int.spec.ts) ("com 8 tenants cheios, uma volta serve todos…", "webhook preso de um tenant não segura o envio dos outros…"); [`webhook.channel.spec.ts`](../apps/api/src/modules/notifications/channels/webhook.channel.spec.ts) ("DNS que nunca responde → retry/timeout…", "o prazo cobre resolução + requisição…"); [`notifications.controller.spec.ts`](../apps/api/src/modules/notifications/notifications.controller.spec.ts) ("DNS que nunca responde → 422…") |
| **Notificações: costura real** publicação no stream → grupo `notify` → volta de envio: `monitor.alert` chega ao webhook e `aop.finished` ao e-mail; receptor 500 → `pending` com próxima tentativa em +1 min; 410 → `failed/http_4xx` | [`notifications.e2e.spec.ts`](../apps/api/test/notifications/notifications.e2e.spec.ts) ("monitor.alert e aop.finished publicados chegam ao webhook e ao e-mail", "receptor responde 500 → pending…") |
| **Notificações: expurgo e chave**: a função do expurgo nunca apaga entrega de 29 dias, nem com corte de agora ou do futuro; `NOTIFY_MODE=live` recusa a chave de dev e a da demo; URL gravada normalizada | [`notifications.int.spec.ts`](../apps/api/test/notifications/notifications.int.spec.ts) ("purgeOld apaga > 30 dias…"); [`env.spec.ts`](../apps/api/src/core/config/env.spec.ts) ("NOTIFY_MODE=live recusa chave pública…"); [`notifications.controller.spec.ts`](../apps/api/src/modules/notifications/notifications.controller.spec.ts) ("grava a URL normalizada…") |
| **Notificações: listagem de entregas** sem payload, mais novas primeiro, filtro por destino e status, cursor | [`notifications.e2e.spec.ts`](../apps/api/test/notifications/notifications.e2e.spec.ts) ("listagem de entregas: sem payload…") |
| **WhatsApp: contrato e dado**: sem opt-in ou fora do E.164 → 422 e CHECK no banco; a 0017 aplica sobre destinos já gravados; o número não muda | [`notifications.int.spec.ts`](../apps/api/test/notifications/notifications.int.spec.ts) e [`notifications.e2e.spec.ts`](../apps/api/test/notifications/notifications.e2e.spec.ts) ("whatsapp: …", "a 0017 aplica sobre…") |
| **WhatsApp: envio**: template, variáveis e cabeçalhos exatos; cada código da Meta no resultado certo; 2xx ilegível não reenvia; textos iguais aos do README | [`whatsapp.channel.spec.ts`](../apps/api/src/modules/notifications/channels/whatsapp.channel.spec.ts), [`whatsapp-templates.spec.ts`](../apps/api/src/modules/notifications/channels/whatsapp-templates.spec.ts) |
| **WhatsApp: limite e logs**: no limite de 24 h falha sem envio e os outros destinos seguem; erro de token ou template logado com o código da Meta e sem o número | [`delivery.int.spec.ts`](../apps/api/test/notifications/delivery.int.spec.ts) ("whatsapp…") |
| **Chave de demo tem `notifications:manage`** | [`seed.int.spec.ts`](../apps/api/test/seed/seed.int.spec.ts) ("chave de demo tem notifications:manage") |
| **Mensalidade: teto sem corrida**: 20 reservas concorrentes em 4 réplicas com folga para 10 → exatamente 10 passam; chave ausente no meio do mês é semeada pelo banco (o teto não zera); mudar plano ou teto vale na reserva seguinte; reserva no último segundo do mês e registro no seguinte acerta no mês do registro | [`credits.int.spec.ts`](../apps/api/test/billing/credits.int.spec.ts) ("20 reservas concorrentes de 6 créditos com folga para 10, em 4 réplicas → exatamente 10 passam", "chave ausente no meio do mês é semeada com SUM(credits) do banco (o teto não zera)", "mudar plano ou teto vale na reserva seguinte", "reserva no último segundo do mês e settle no mês seguinte: estorna lá, soma no mês do registro") |
| **Mensalidade: bloqueio pelo teto**: chat com o teto atingido → 429 `overage_cap_reached` com `Retry-After`, sem `usage_record`; a reserva é acertada para o real e estornada na falha; ingestão com teto 0 segue 201 | [`credits.e2e.spec.ts`](../apps/api/test/billing/credits.e2e.spec.ts) ("chat com o teto atingido → 429 overage_cap_reached com Retry-After, sem usage_record", "turno concluído acerta a reserva (6) para os créditos reais (query = 1)", "falha do chat estorna a reserva e não cobra", "ingestão de dados com teto 0 e franquia esgotada segue 201 (data_* nunca bloqueia)") |
| **Mensalidade: fatura fechada imutável e fechamento idempotente**: fecha só 1 h depois da virada; dois fechamentos concorrentes gravam uma fatura; a fechada não muda com novo uso nem com troca de plano; `carina_app` não faz UPDATE nem DELETE em `invoice`; tenant sem uso recebe a mensalidade | [`invoice.int.spec.ts`](../apps/api/test/billing/invoice.int.spec.ts) ("fecha o mês anterior só depois de 1 h da virada (São Paulo)", "dois workers → uma fatura", "tenant sem uso → fatura com só a mensalidade", "fatura fechada não muda depois de novo usage_record com created_at forçado no mês, nem de troca de plano", "suspenso é fechado"); [`subscription.int.spec.ts`](../apps/api/test/billing/subscription.int.spec.ts) ("insertClosed duas vezes → uma linha…", "invoice: carina_app não faz UPDATE nem DELETE (42501)", "RLS de invoice isola tenants…") |
| **Mensalidade: rotas**: plano com os valores do catálogo (enterprise pelo contrato; sem teto só com uncapped); fatura do mês corrente aberta com linhas, só do tenant da chave; fatura de outro tenant → 404; mês futuro → 422; antes do início → 404; lista de fechadas paginada; `PATCH` do teto sem `admin` → 403, com `admin` muda (2 casas) e audita só id e valores; `1000000.01`, `null`, número ou chave extra → 422; `GET /api/usage` igual | [`subscription.e2e.spec.ts`](../apps/api/test/billing/subscription.e2e.spec.ts) |
| **Mensalidade: escrita do teto no banco**: `set_overage_cap` muda só o tenant fixado e devolve o anterior; sem tenant fixado → 42501; fora de 0..1.000.000,00 ou com mais de 2 casas → 22023; UPDATE direto do `carina_app` em `tenant` não acha linha | [`subscription.int.spec.ts`](../apps/api/test/billing/subscription.int.spec.ts) ("set_overage_cap (migração 0015, carina_app)"); [`migrations.int.spec.ts`](../apps/api/test/database/migrations.int.spec.ts) ("toda função SECURITY DEFINER é do migrator…") |
| **Mensalidade: sem teto antes do início da cobrança**: antes de `BILLING_START_MONTH`/`billing_config.start_month` um tenant muito acima do teto não é bloqueado (a reserva soma); no mês de início e depois é; `BILLING_START_MONTH` anterior a `billing_config.start_month` gera aviso uma vez | [`credits.int.spec.ts`](../apps/api/test/billing/credits.int.spec.ts) ("antes do mês de início da cobrança um tenant muito acima do teto não é bloqueado…"); [`credits.service.spec.ts`](../apps/api/src/modules/billing/credits.service.spec.ts); [`invoice.repository.spec.ts`](../apps/api/src/modules/billing/invoice.repository.spec.ts) |
| **Mensalidade: retomada concorrente com falha transitória na reserva**: duas retomadas, a vencedora falha ao reservar créditos e desfaz a cerca → nenhuma grava `skipped`, o thread segue esperando e a próxima retomada executa uma vez; um thread já terminado `skipped` sem execução vira `needs_review` depois da carência | [`orchestrator.int.spec.ts`](../apps/api/test/orchestrator/orchestrator.int.spec.ts) ("retomadas concorrentes e a reserva do vencedor falha…", "thread já fechado como skipped…"); [`graph.spec.ts`](../apps/api/src/modules/orchestrator/graph.spec.ts) |
| **Mensalidade: `credits` sem DEFAULT**: depois da 0016, INSERT em `usage_record` sem `credits` → 23502 | [`subscription.int.spec.ts`](../apps/api/test/billing/subscription.int.spec.ts) ("0016: usage_record.credits sem DEFAULT…") |
| **Tenant de demo é `profissional`** com o teto padrão, e a chave app não muda o teto (403) | [`seed.int.spec.ts`](../apps/api/test/seed/seed.int.spec.ts) ("tenant de demo é profissional com o teto padrão do plano…", "demo é profissional: GET /api/billing/plan com a chave app devolve os valores do plano", "a chave app não tem admin: não muda o teto de excedente (403)") |
| **Exclusão: nada sobra**: com uma linha em cada tabela que cita o cliente, nem o código nem o id aparecem depois em tabela alguma, só em `client_erasure`; uma tabela nova com `client_id` quebra a guarda | [`erasure.e2e.spec.ts`](../apps/api/test/erasure/erasure.e2e.spec.ts) ("guarda do catálogo…", "não sobra o externalId nem o uuid…") |
| **Exclusão: só a pessoa certa**: vizinho e homônimo de outro tenant intactos; sem `admin` → 403; cliente de outro tenant → 404 igual ao inexistente; a fatura não muda | [`erasure.e2e.spec.ts`](../apps/api/test/erasure/erasure.e2e.spec.ts) ("não toca nos outros clientes…", "sem escopo admin…", "a fatura do mês não muda…") |
| **Exclusão: concorrência**: ação em execução → 409 sem apagar nada; gravação concorrente falha pela FK; conversa gravada depois é varrida | [`erasure.e2e.spec.ts`](../apps/api/test/erasure/erasure.e2e.spec.ts) ("com uma ação em execução…", "gravação concorrente…", "a varredura apaga…") |
| **Exclusão: não volta com o backup** | job `compose-prod` do [CI](../.github/workflows/ci.yml): apaga depois da cópia, restaura e confere |
| **Chave de demo tem `aops:manage`** e o seed reescopa chave existente | [`seed.int.spec.ts`](../apps/api/test/seed/seed.int.spec.ts) ("chave de demo tem aops:manage", "rodar o seed de novo reescopa uma chave existente (banco semeado antes ganha market:read, eval:run, builder:run e aops:manage)") |

## Como rodar os testes

Requisitos: Node 22.22.2 (`.nvmrc`) e pnpm 10 (`corepack enable` ou `npm i -g pnpm@10.28.0`).

```bash
pnpm install
pnpm lint && pnpm typecheck
pnpm test                              # unidade: api, shared e web
pnpm --filter @carina/api test:int     # integração (Postgres + Redis reais)
pnpm --filter @carina/api test:e2e     # E2E da API (Supertest + WebSocket, LLM_MODE=mock)
pnpm --filter @carina/api test:cov     # unit + int + e2e com cobertura (limite: 80% de linhas em src/modules)
pnpm build
```

Integração e E2E precisam de um Postgres com pgvector e de um Redis:

- **Com Docker e sem nenhuma variável**, o harness sobe `pgvector/pgvector:pg17` e
  `redis:7-alpine` via Testcontainers.
- **Com serviços próprios** (é o que o CI faz), aponte para eles:

  ```bash
  export TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres  # superusuário
  export TEST_REDIS_URL=redis://localhost:6379
  ```

  O harness cria um banco novo por execução e projeto, cria os papéis `carina_migrator` e
  `carina_app` se faltarem (nunca altera papéis existentes), aplica as migrações e remove o
  banco no fim.
- **`TEST_DB_ICU_LOCALE=en-US`** (opcional, PostgreSQL ≥ 15) cria o banco de teste com
  collation ICU, para reproduzir localmente a ordenação de texto do CI (`en_US.utf8`) num
  Postgres local em `C.UTF-8`.

Cada arquivo de teste usa um DB lógico próprio do Redis
([`redis-dbs.ts`](../apps/api/test/setup/redis-dbs.ts)), e os projetos `unit` → `int` → `e2e` rodam
em sequência numa execução única.

O CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) tem dois jobs:

- `typescript`: lint, typecheck, unidade, integração, E2E, cobertura e build, com service
  containers PG17 + pgvector e Redis 7;
- `compose-smoke`: `docker compose up --wait` sem chaves de API e o roteiro de aprovação pelo
  proxy do web.

## Segurança: o que saber antes de expor

A implantação está em [IMPLANTACAO.md](IMPLANTACAO.md). O `docker-compose.yml` é só a demo; a produção
usa o `docker-compose.prod.yml`. Pontos a conhecer:

- **PII vai ao provedor de LLM no modo live.** Os prompts levam a pergunta e trechos da base de
  conhecimento do cliente (posições, transações, instituições) para OpenRouter/Groq, e os textos a
  indexar para a NVIDIA. No modo mock nada sai da máquina.
- **As chaves de demo são públicas.** Veja [Demo local](../README.md#demo-local). Gere chaves novas fora dela.
  As chaves ficam no banco só como sha256 e nunca vão para os logs.
- **Ticket do WebSocket na query string.** A chave nunca vai na URL; o ticket vai em
  `/ws/chat?ticket=…`. Ele vale 30 s e uma vez só, e o nginx da demo não grava access log de
  `/ws/`. Um reverse proxy seu deve fazer o mesmo (ou mascarar a query), porque um ticket ainda
  não usado que vaze nos logs pode abrir uma sessão dentro da janela de 30 s.
- **Sem allow-list de `Origin` no WebSocket.** O ticket é a autenticação e é obtido com a chave
  num header, que outro site não consegue ler. Mesmo assim, uma checagem de `Origin` seria defesa
  em profundidade.
- **Administração por comando, não por HTTP.** Criar tenant e chave, suspender e revogar é o
  [`admin.ts`](../apps/api/src/admin/admin.ts), que usa a credencial do migrator e só roda no servidor:
  nenhuma rota exposta na internet atravessa tenants. Suspenso: REST → 401; sockets abertos fecham no
  próximo turno ou heartbeat. Os comandos não gravam na trilha de auditoria do tenant.
- **Só o Caddy publica portas na produção**; banco e Redis ficam numa rede sem internet, e a
  credencial do migrator não chega à API nem ao worker. Fixado por
  [`compose-prod.spec.ts`](../apps/api/src/core/config/compose-prod.spec.ts).
- **Backup com sha256 obrigatório.** O `pg_restore` não acusa uma cópia truncada perto do fim; por isso
  o [`restaurar.sh`](../deploy/restaurar.sh) recusa a que não confere com a soma, e restaura num banco
  novo antes de trocar os nomes.
- **Implantação da importação.** (1) O multer recusa o arquivo acima de 10 MB, mas ainda lê e
  descarta o corpo oversize: ponha um limite de corpo no reverse proxy. O
  [`nginx.conf`](../apps/web/nginx.conf) do web limita `/api/` a 11 MB (arquivo de 10 MB mais o envelope
  multipart). (2) A migração 0008 foi editada no lugar antes do lançamento: quem
  aplicou uma versão anterior dela nesta branch precisa de um banco novo. (3) Os bytes ficam no banco
  por segundos (até 1 h no pior caso, antes da limpeza), então o backup do Postgres pode conter um
  arquivo em trânsito.
- **O valor que define a taxa de execução é afirmado pelo modelo só em `transfer` e `rebalance`.**
  Para elas o `valueBrl` vem da saída do LLM: é validado (formato, sinal, limite de
  `numeric(18,2)`) e, quando o payload traz como conferir (valor explícito, ou quantidade × preço
  unitário), tem de bater, senão a proposta é recusada. O aprovador vê o valor junto com o payload
  antes de decidir, mas não há fonte de preço para essas ações.
- **`place_trade`: o servidor vence.** Com um código de ativo válido, o nó `executor` cota o ativo
  (`MarketService.priceFor`), monta o payload com a allow-list de 8 chaves (`side`, `assetCode`,
  `quantity`, `unitPriceBrl`, `notionalBrl`, `priceSource`, `priceAsOf`, `marketState`) e calcula
  `valueBrl = quantidade × preço` (exato, meio para cima, 2 casas). Qualquer chave de valor ou de
  preço do modelo é descartada. Falha fechada: sem cotação (`price_unavailable`), velha
  (`price_stale`) ou de ativo desconhecido (`unknown_asset`), nenhuma aprovação é criada e a
  resposta do turno traz uma frase fixa por código. Limites conhecidos: a taxa na execução é
  calculada sobre o `valueBrl` gravado, o que o aprovador viu, sem nova cotação (o preço pode
  ter mudado em até `APPROVAL_TTL_HOURS`); não há calendário de feriados (um feriado parece
  pregão aberto, e a cotação velha é recusada como `price_stale`); a frase de falha entra no
  `answer`, não nas mensagens do checkpoint.
- **Implantação do preço de servidor: aprovações pendentes antigas.** Uma aprovação de
  `place_trade` criada antes do deploy desta versão carrega o `valueBrl` afirmado pelo modelo e,
  se aprovada, será cobrada sobre ele (a execução usa o valor gravado). Antes do deploy, decida as
  pendentes de `place_trade` ou espere `APPROVAL_TTL_HOURS` (padrão 24 h) para elas expirarem.
- **CSP do web**: `connect-src 'self'`. Pela CSP Level 3, `'self'` cobre o `ws:`/`wss:` da mesma
  origem; verificamos isso no Chromium. Um navegador antigo que não siga a CSP3 bloquearia o
  WebSocket.
- **Notificações.** O webhook só alcança endereços públicos (checado na criação e a cada envio,
  com o IP fixado na conexão e sem seguir redirecionamento); `NOTIFY_ALLOW_PRIVATE_NETWORKS` é
  recusada em produção. A `NOTIFICATIONS_ENCRYPTION_KEY` padrão do `docker-compose.yml` é **pública**
  (está neste repositório) e serve só para a demo: defina a sua em qualquer uso real.
- O papel de runtime (`carina_app`) não tem `BYPASSRLS` e não lê `api_key`. A autenticação passa
  por funções `SECURITY DEFINER` com `search_path` fixo.

## Limitações conhecidas e próximos passos

O que **não** está feito ou tem limite conhecido:

- **Executores simulados.** `place_trade`, `transfer` e afins devolvem ids simulados; não há
  integração com corretora. No mock, o preço do `place_trade` vem de uma tabela fixa (PETR4 a R$ 30,00).
- **Modo live de mercado sem teste no CI.** `BrapiProvider` e `BcbProvider` são testados com
  fixtures reconstruídas da documentação (o sandbox de desenvolvimento não alcançava brapi.dev nem
  o BCB), nunca contra a rede. O script manual `pnpm --filter @carina/api market:smoke` (depois do
  `pnpm build`) busca PETR4 e os quatro indicadores do BCB; rodá-lo uma vez com rede e registrar
  as respostas reais é um acompanhamento pendente. No mock, só os tickers da tabela
  (`MOCK_PRICES`) têm preço; qualquer outro vira `unknown_asset` na demo.
- **Planos da brapi.dev e configuração do live.** Segundo a documentação da brapi (conferida em
  2026-11-14): Gratuito, 1 ativo por requisição, 1 requisição simultânea, dados com ~30 min de
  atraso e histórico de até 3 meses; Startup, 10 ativos, 4 simultâneas, ~15 min, 1 ano; Pro, 20
  ativos, 16 simultâneas, ~5 min; sem token só PETR4, MGLU3, VALE3 e ITUB4 respondem, a 20
  requisições por minuto por IP. Os padrões (`MARKET_BRAPI_MAX_SYMBOLS_PER_CALL=1`,
  `MARKET_PROVIDER_CONCURRENCY=1`) cabem em todos os planos. `MARKET_QUOTE_MAX_AGE_MS` continua
  com 5 min, mas precisa ser pelo menos o atraso do plano (ex.: ~35 min no Gratuito): abaixo
  disso o live recusa toda ordem em pregão como `price_stale` (falha fechada). Histórico além do
  que o plano permite volta como erro do provedor (502). O orçamento por minuto
  (`MARKET_PROVIDER_MAX_CALLS_PER_MIN` e `MARKET_PRICE_MAX_CALLS_PER_MIN`, 30 cada) limita a
  queima da cota mensal, mas não a confere: dimensione-o pela cota do plano.
- **Modo live sem teste automatizado.** A cadeia de fallback é testada com modelos falsos; os ids
  `:free` do OpenRouter em `models.yaml` têm `TODO confirmar` e podem mudar.
- **Agentes:** navigator, insight, predictor, risk, strategist, tax, researcher, assessor_liaison
  e executor no chat, mais o categorizer na ingestão. O monitor de carteira (alertas, não chat) está em
  [Limitações do monitor](#limitações-do-monitor-de-carteira); para os demais, ver
  [Limitações dos agentes restantes](#limitações-dos-agentes-restantes-e-do-categorizer). O [`B2B.md`](B2B.md) é a
  visão comercial: descreve também o que ainda não existe.
- **Conversa guardada no checkpoint.** O schema `langgraph` guarda as mensagens da conversa
  (perguntas e respostas, em texto) sem RLS (são tabelas da biblioteca) e sem TTL: só saem com a
  [exclusão do cliente](#exclusão-dos-dados-de-um-cliente-final-lgpd). O thread é `tenant:cliente:uuid`, e a API nunca expõe nem retoma thread de
  outro tenant, mas os dados ficam lá.
- **Mascaramento de PII por padrões.** A pergunta auditada tem CPF, CNPJ, e-mail, telefone e
  cartão mascarados; nomes, endereços e PII em formato livre continuam passando. No modo live, o
  contexto do cliente vai ao provedor de LLM (ver [Segurança](#segurança-o-que-saber-antes-de-expor)).
- **Re-sync completo por lote.** Cada lote de ingestão dispara um Sync completo do cliente (sem
  coalescência), o que custa caro num backfill grande.
- **Auditoria com o uuid interno do cliente.** `GET /api/audit` devolve o `clientId` interno,
  enquanto as outras rotas usam o `externalId`.
- **Turno que termina depois de o cliente desconectar** é cobrado, mas a resposta não pode ser
  recuperada pela API.
- **Streams limitados por idade, não por tamanho.** O `StreamCleanupJob` apaga o que já foi processado
  (1 dia em `inbox.events`, 7 em `jobs` e `notifications`, 30 nas DLQs), mas um grupo parado segura o
  stream dele: acompanhe o aviso "Grupo atrasado além do prazo do stream" no log.
- **Atualização após aprovar.** Na UI, o painel de uso só se atualiza no fim de um turno de chat
  ou pelo botão "Atualizar", não quando chega `approval_executed`.
- **Cobrança só calculada.** A mensalidade gera fatura, mas não há meio de pagamento, troca de
  plano pelo tenant, pró-rata nem tela; ver
  [Limitações da mensalidade](#limitações-da-mensalidade).
- **Uma instância só foi exercitada na demo.** Réplicas são seguras por desenho e por teste
  (consumidores concorrentes, locks), mas não houve teste de carga.

Próximos passos de engenharia, em ordem de prioridade:

1. Mapear erros do Prisma/Postgres (42501, P2002, classe 22) para Problem Details específicos, em
   vez de 500 genérico.
2. Limite para a criação de `client`: hoje cada `clientId` novo num ticket ou chat cria um cliente.
3. `MODELS_CONFIG_PATH` dentro do `EnvSchema` (hoje é lida fora da validação).
4. Reconciliação: trocar as políticas SELECT da migração 0004 (por `current_user`/`session_user`)
   por um papel dedicado `carina_reconciler`, ou cobri-las com um teste de catálogo.
5. Remover código morto restante: `ExecutorAgent.request`, `INSTITUTIONS`,
   `MODEL_FACTORY_OPTIONS`.
6. Alinhar a classe de erro do modo mock (`ValidationError`) com a do live
   (`AllProvidersFailedError`) para saída fora do schema.

