# Notificações (entrega 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** O tenant cadastra destinos (webhook assinado ou e-mail) e recebe, de forma assíncrona e com novas tentativas, os eventos `monitor.alert`, `aop.finished` e `action.executed`.

**Architecture:** Produtores publicam `notification` (estruturado) no stream `notifications`; um consumidor (grupo `notify`) grava uma `notification_delivery` por destino assinante; o `NotificationJob` do worker reivindica as vencidas e envia pelo canal (`webhook`, `email` ou o coletor `mock`). Módulo `apps/api/src/modules/notifications`, contratos em `packages/shared/src/notifications.ts`, migração 0012.

**Tech Stack:** NestJS 12 ESM, Prisma 7 com RLS, Redis Streams, Zod 4, `node:https`/`node:http` + `node:dns`, `nodemailer` (nova), Vitest unit/int/e2e.

**Spec:** `docs/superpowers/specs/2026-11-27-notificacoes-design.md`

## Global Constraints

- Quem recebe é o tenant; nenhum contato de cliente final é guardado.
- Tipos de evento: `monitor.alert`, `aop.finished`, `action.executed` (+ `ping`, só no teste de destino, nunca no stream).
- Payload entregue: `{ eventId, type, occurredAt, clientExternalId: string | null, data }`, sem `tenantId`; `data` copiado do evento. `action.executed.data = { action }` (só o nome). `aop.finished.data = { aopId, fireAt, trigger, ok, failed, skipped }`. `monitor.alert.data = { alert: PortfolioAlert }`.
- Destinos: até **10** por tenant; `name` 1..120; `events` 1..3 sem repetição; webhook `url` ≤ 2048, sem credenciais, `https:` (e `http:` só fora de produção); email 1..5 endereços. URL e e-mails não mudam depois de criados.
- Segredo: `whsec_` + base64url de 32 bytes aleatórios; devolvido só no POST e no `rotate-secret`; guardado com AES-256-GCM sob `NOTIFICATIONS_ENCRYPTION_KEY` (32 bytes base64; obrigatória com `NODE_ENV=production`).
- Assinatura: `X-Carina-Timestamp` (unix s), `X-Carina-Signature: v1=<hex HMAC-SHA256(segredo, "<ts>.<corpo>")>`, `X-Carina-Event-Id`.
- Webhook: todo IP resolvido precisa ser público, checado ao criar (422) e a cada envio com o IP fixado no `lookup`; sem redirecionamento; timeout 10 s; corpo da resposta descartado até 64 KB. `NOTIFY_ALLOW_PRIVATE_NETWORKS=true` só fora de produção.
- Tentativas: esperas 1 min, 5 min, 30 min, 2 h; 5ª tentativa falha → `failed`. Retentável: timeout, rede, 5xx, 408, 429, SMTP transitório (4xx). Definitivo: outro 4xx, 3xx, `blocked_address`, `config_missing`, SMTP 5xx.
- Códigos de `last_error`: `timeout|network|http_4xx|http_5xx|blocked_address|smtp_error|config_missing|destination_disabled|expired`.
- `pending` com mais de 24 h desde a criação → `failed/expired` sem envio. Entregas com mais de 30 dias são apagadas.
- Job: `NOTIFY_TICK_MS` (padrão 10 000, mínimo 1 000), lock `notify:tick`, até 20 por tenant, posse de 2 min, concorrência 5, teto de 100 por volta.
- `NOTIFY_MODE` `live|mock` (padrão `mock` fora de produção; obrigatório em produção). SMTP: `SMTP_HOST`, `SMTP_PORT` (587), `SMTP_SECURE` (false), `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` (obrigatório com `SMTP_HOST`).
- Escopo novo `notifications:manage` (seed: chave de demo com `data:write`; sem backfill). Nada é cobrado.
- Logs/auditoria só com ids, tipos, códigos e host do webhook; nunca URL completa, e-mails, segredo ou payload.
- Tenant suspenso: nada é enfileirado; `notification_due_tenant_ids()` o ignora.
- Antes de cada commit: `pnpm lint` (sem `!`), `pnpm typecheck`, `pnpm test` (o teste de estouro de memória de `parse-file.spec.ts` falha só localmente pelo Node 22.23.4; ignorar só esse); Tasks 3, 5 e 6 também `test:int` e `test:e2e` da API nos dois locales.
- Português em textos, comentários, testes e commits.

## Review Focus

1. **DNS que resolve para público na criação e interno no envio** (rebinding) → recusado no envio com `blocked_address`, sem conexão ao IP interno. → Task 4.
2. **Host com vários registros, um deles privado** → recusado (todos precisam ser públicos). → Task 2.
3. **Reentrega do mesmo evento pelo stream** → uma entrega por destino, nunca duas. → Task 5.
4. **Destino desligado entre o enfileirar e o envio** → `failed/destination_disabled`, sem envio. → Task 5.
5. **Receptor que responde 302 para `http://169.254.169.254/`** → `failed/http_4xx`, o redirecionamento não é seguido. → Task 4.

---

### Task 1: Contratos e evento estruturado no stream

**Files:**
- Create: `packages/shared/src/notifications.ts` (+`notifications.spec.ts`, export em `index.ts`)
- Modify: `packages/shared/src/ingestion.ts` (`StreamEventSchema`, variante `notification`), `apps/api/src/modules/orchestrator/graph.ts:451-468` e o spec que cobre essa publicação

**Interfaces:**
- Produces (shared): `NotificationKindSchema` (`monitor.alert|aop.finished|action.executed`), `NotificationEventDataSchema` (união discriminada por `kind` com `data`), `NotificationDeliveryTypeSchema` (os três + `ping`), `NotificationPayloadSchema`, `DestinationCreateSchema` (união por `kind`: `webhook {name,url,events}` | `email {name,emails,events}`), `DestinationSchema` (`id, kind, name, url|null, emails|null, events, enabled, createdAt`), `DestinationCreatedSchema` (`DestinationSchema` + `secret?`), `DestinationPatchSchema` (`enabled?, events?, name?`, ao menos um), `SecretRotatedSchema` (`{ secret }`), `DeliverySchema`, `DeliveryPageSchema` (`items`, `nextCursor`), `DeliveryErrorCodeSchema`.
- Stream: variante `notification` = `{ ...streamBase, type: "notification", occurredAt: iso, ...NotificationEventData }` (`kind` + `data`). `clientId` vazio só para `aop.finished`.

- [ ] **Step 1: Write the failing tests** — shared: "aceita os três kinds com o data certo"; "recusa `kind` + `text` do formato antigo"; "recusa `ping` no stream"; "webhook exige url https/http, ≤ 2048, sem usuário:senha"; "email exige 1..5 endereços válidos"; "events 1..3 sem repetição"; "name 1..120"; "patch vazio → erro"; "`DestinationSchema` não tem campo `secret`". API: o teste da ação reversível em `graph` passa a esperar `{ kind: "action.executed", data: { action: "<nome>" }, occurredAt }`.
- [ ] **Step 2: Run** `pnpm --filter @carina/shared test` e o spec do grafo → FAIL.
- [ ] **Step 3: Implement** os schemas e a nova publicação em `graph.ts` (só o nome da ação).
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck`, `pnpm lint` → PASS.
- [ ] **Step 5: Commit** `feat(notificações): contratos e evento notification estruturado`

### Task 2: Primitivas puras (endereço, cifra, assinatura, tentativas) e env

**Files:**
- Create: `apps/api/src/modules/notifications/{address-guard.ts,secret-box.ts,signature.ts,retry-policy.ts}` (+ specs)
- Modify: `apps/api/src/core/config/env.ts` (+spec), `.env.example`

**Interfaces:**
- Produces:
  - `isPublicAddress(ip: string): boolean`; `checkWebhookUrl(url: string, opts: { allowHttp: boolean }): URL` (lança `ValidationError`); `resolvePublic(host: string, opts: { allowPrivate: boolean; lookup?: LookupAll }): Promise<{ address: string; family: 4 | 6 }>` (lança `BlockedAddressError` se algum endereço não for público).
  - `generateWebhookSecret(): string`; `createSecretBox(keyBase64: string): { seal(plain: string): string; open(sealed: string): string }` (formato `v1.<iv>.<tag>.<ct>` base64url; `open` lança se adulterado).
  - `signPayload(secret: string, timestamp: number, body: string): string` (devolve `v1=<hex>`).
  - `classifyHttp(status: number): "sent" | "retry" | "fail"`; `nextAttemptDelayMs(attempts: number): number | null` (1→60 000, 2→300 000, 3→1 800 000, 4→7 200 000, ≥5→`null`).
  - Env: `NOTIFY_MODE`, `NOTIFY_TICK_MS`, `NOTIFY_ALLOW_PRIVATE_NETWORKS`, `NOTIFICATIONS_ENCRYPTION_KEY`, `SMTP_*` com as regras do Global Constraints; fora de produção sem chave → chave de dev fixa (exportada como `DEV_NOTIFICATIONS_KEY`).

- [ ] **Step 1: Write the failing tests** — tabela `isPublicAddress`: `8.8.8.8` e `2606:4700::1` true; `127.0.0.1`, `10.1.2.3`, `172.16.0.1`, `172.31.255.255`, `192.168.0.1`, `169.254.169.254`, `100.64.0.1`, `0.0.0.0`, `224.0.0.1`, `192.0.2.1`, `198.51.100.1`, `203.0.113.1`, `255.255.255.255`, `::1`, `::`, `fc00::1`, `fd12::1`, `fe80::1`, `::ffff:127.0.0.1`, `::ffff:10.0.0.1` false; `172.32.0.1` true. "host com um A público e um privado → BlockedAddressError" (lookup falso). "`allowPrivate` libera 127.0.0.1". "`https://u:p@x.com` e `ftp://x` recusados; `http:` só com allowHttp". Vetor fixo: `signPayload("whsec_test", 1700000000, '{"a":1}')` igual ao HMAC calculado no teste com `node:crypto` sobre `1700000000.{"a":1}`. Cifra: ida e volta; um byte trocado no texto cifrado → lança; chave de outro tamanho → lança. `generateWebhookSecret()` começa com `whsec_` e tem 43 caracteres após o prefixo. `classifyHttp`: 200/204 sent; 500/503/408/429 retry; 400/404/410/301/302 fail. Escada de espera exata. Env: produção sem `NOTIFY_MODE` → erro; produção sem chave → erro; produção com `NOTIFY_ALLOW_PRIVATE_NETWORKS=true` → erro; `SMTP_HOST` sem `SMTP_FROM` → erro; `NOTIFY_TICK_MS=999` → erro.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** com `node:net` (`isIP`, `BlockList`) e `node:crypto` (`createCipheriv("aes-256-gcm")`, `createHmac`, `timingSafeEqual` não é necessário aqui).
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(notificações): checagem de endereço, cifra do segredo, assinatura e política de tentativas`

### Task 3: Tabelas e repositório

**Files:**
- Create: `apps/api/prisma/migrations/0012_notifications/migration.sql`, `apps/api/src/modules/notifications/notifications.repository.ts`, `apps/api/test/notifications/notifications.int.spec.ts`
- Modify: `apps/api/prisma/schema.prisma`, `apps/api/test/database/migrations.int.spec.ts` (tabelas com RLS e a função)

**Interfaces:**
- Consumes: Task 1 (tipos), Task 2 (`createSecretBox`).
- Produces (`NotificationsRepository`, todos sob `tx` do tenant):
  - `createDestination(tx, input: { kind; name; url?; secretSealed?; emails?; events }): Promise<Destination>` (lança `ValidationError` ao passar de 10);
  - `listDestinations(tx)`, `getDestination(tx, id)` (id malformado → `null`), `getDestinationSecret(tx, id): Promise<string | null>` (selado), `patchDestination(tx, id, patch)`, `deleteDestination(tx, id): Promise<boolean>`, `setSecret(tx, id, sealed): Promise<boolean>` (só webhook);
  - `subscribedDestinations(tx, kind): Promise<{ id: string }[]>` (enabled e assinantes);
  - `enqueue(tx, rows: { destinationId; eventId; eventType; payload }[]): Promise<number>` (`ON CONFLICT DO NOTHING`);
  - `lastTestAt(tx, destinationId): Promise<Date | null>`;
  - `claimDue(tx, now: Date, limit: number, leaseMs: number): Promise<ClaimedDelivery[]>` (`FOR UPDATE SKIP LOCKED`, `attempts + 1`, `next_attempt_at = now + lease`; devolve também `kind`, `url`, `secretSealed`, `emails`, `enabled` do destino);
  - `complete(tx, id, result: { status: "sent" | "pending" | "failed"; nextAttemptAt?: Date; lastError?: DeliveryErrorCode; lastStatusCode?: number })`;
  - `expireStale(tx, now)` (pending > 24 h → `failed/expired`), `purgeOld(tx, now)` (> 30 dias);
  - `listDeliveries(tx, { destinationId?, status?, cursor?, limit }): Promise<DeliveryPage>`;
  - `dueTenantIds(): Promise<string[]>` (chama `notification_due_tenant_ids()` fora de tenant).

- [ ] **Step 1: Write the failing tests** (int): "cria, lê e lista sob o tenant; outro tenant não vê"; "RLS de `notification_delivery` isola"; "11º destino → ValidationError"; "CHECK recusa webhook sem url ou com emails direto no banco"; "enqueue duas vezes o mesmo evento → 1 linha"; "dois `claimDue` concorrentes não pegam a mesma linha"; "posse vencida volta a ser reivindicada"; "expireStale marca `expired` só o que passou de 24 h"; "purgeOld apaga > 30 dias"; "remover destino apaga entregas"; "`notification_due_tenant_ids()` ignora tenant suspenso e o que não tem vencida"; "id malformado → null".
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (padrão de 0009–0011: RLS ENABLE + FORCE, política por tenant, grants a `carina_app`, função SECURITY DEFINER dona `carina_migrator` com política só-migrator, `search_path=public,pg_temp`, `REVOKE ALL FROM PUBLIC`; índice parcial `(next_attempt_at) WHERE status='pending'`; limite com advisory lock como o builder).
- [ ] **Step 4: Run** `pnpm test`, `test:int`, `test:e2e` (dois locales) → PASS.
- [ ] **Step 5: Commit** `feat(notificações): tabelas de destinos e entregas sob RLS`

### Task 4: Canais (webhook, e-mail, mock)

**Files:**
- Create: `apps/api/src/modules/notifications/channels/{webhook.channel.ts,email.channel.ts,mock.channel.ts,channel.ts,email-templates.ts}` (+ specs)
- Modify: `apps/api/package.json` (`nodemailer` e `@types/nodemailer`, versões exatas)

**Interfaces:**
- Consumes: Task 2 (`resolvePublic`, `signPayload`, `classifyHttp`).
- Produces: `type SendResult = { outcome: "sent" | "retry" | "fail"; error?: DeliveryErrorCode; statusCode?: number }`; `interface NotificationChannel { send(target: ChannelTarget, payload: NotificationPayload): Promise<SendResult> }` com `ChannelTarget = { kind: "webhook"; url: string; secret: string } | { kind: "email"; emails: string[] }`; `createChannels(env): { webhook: NotificationChannel; email: NotificationChannel }` (no `mock`, ambos são o `MockChannel`); `MockChannel.sent: { target; payload }[]` e `MockChannel.clear()`; `renderEmail(payload): { subject: string; text: string }`.

- [ ] **Step 1: Write the failing tests** — webhook contra `http.createServer` local (`allowPrivate`): "POST com corpo JSON igual ao payload e cabeçalhos de assinatura que verificam"; "200 → sent"; "500 → retry/http_5xx"; "410 → fail/http_4xx"; "302 para 169.254.169.254 → fail/http_4xx e nenhuma requisição ao destino do Location" (Review Focus 5); "servidor que não responde em 10 s → retry/timeout" (timeout curto injetável); "conexão recusada → retry/network"; "resposta de 1 MB não estoura memória (lê até 64 KB e descarta)"; "lookup que devolve 10.0.0.1 no envio → fail/blocked_address sem conexão" (Review Focus 1, lookup falso, `allowPrivate: false`). E-mail com transporte falso do nodemailer: "envia a todos os endereços em To, From = SMTP_FROM, assunto `CARINA — …`"; "sem SMTP_HOST → fail/config_missing"; "erro SMTP 421 → retry/smtp_error; 550 → fail/smtp_error". `renderEmail` para os quatro tipos não contém `tenantId` nem campos fora do payload.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** — webhook com `http(s).request` e `lookup` próprio que chama `resolvePublic` e devolve o endereço já validado; sem agente de redirecionamento; `setTimeout`/`AbortSignal` de 10 s.
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(notificações): canais de webhook assinado, e-mail SMTP e mock`

### Task 5: Enfileirar, enviar e produtores

**Files:**
- Create: `apps/api/src/modules/notifications/{notification-enqueuer.ts,notification.job.ts,notifications-core.module.ts}`, `apps/api/test/notifications/delivery.int.spec.ts`
- Modify: `apps/api/src/core/redis/streams.service.ts` (`ConsumeOptions.startId?: "0" | "$"`, padrão `"0"`; +spec), `apps/api/src/modules/monitor/monitor.job.ts` (publica também em `notifications`), `apps/api/src/modules/aops/aop-runner.ts` (publica `aop.finished` ao fim de `run` se `ok + failed + skipped > 0`), o módulo do worker que registra os jobs

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: `NotificationEnqueuer.handle(event: StreamEvent): Promise<void>` (grupo `notify`, `startId: "$"`; ignora outros tipos; descarta formato antigo/suspenso/cliente sumido com log); `NotificationJob.runOnce(): Promise<{ sent: number; retried: number; failed: number; expired: number }>`; `NotificationJob` com `onApplicationBootstrap`/`stop` como o `AopJob`.

- [ ] **Step 1: Write the failing tests** (int, canais `mock`): "monitor.alert gera uma entrega por destino assinante, com `clientExternalId` e sem `tenantId`"; "destino que não assina o kind não recebe"; "mesmo evento entregue duas vezes pelo stream → uma entrega" (Review Focus 3); "tenant suspenso → nada enfileirado"; "runOnce envia e marca `sent`"; "resultado retry → `pending` com `next_attempt_at` +1 min; na 5ª → `failed`"; "destino desligado depois de enfileirar → `failed/destination_disabled` sem envio" (Review Focus 4); "pending de 25 h → `expired` sem envio"; "falha de um destino não impede o envio dos outros"; "AOP que roda gera `aop.finished` com as contagens; disparo todo `already_ran` não publica"; "ação reversível executa e notifica; falha ao publicar não derruba a ação"; streams: "`startId: '$'` não reprocessa entradas antigas".
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (lock `notify:tick`, `dueTenantIds`, `expireStale` e `purgeOld` por tenant a cada volta, `claimDue(…, 20, 120_000)`, concorrência 5, teto 100; abre o segredo com o `SecretBox` só no envio).
- [ ] **Step 4: Run** `pnpm test`, `test:int`, `test:e2e` (dois locales) → PASS.
- [ ] **Step 5: Commit** `feat(notificações): enfileiramento pelo stream, envio no worker e produtores`

### Task 6: Rotas, escopo, seed e documentação

**Files:**
- Create: `apps/api/src/modules/notifications/{notifications.controller.ts,notifications.module.ts}`, `apps/api/test/notifications/notifications.e2e.spec.ts`
- Modify: `apps/api/src/app.module.ts`, `apps/api/src/modules/tenancy/scopes.decorator.ts`, `apps/api/src/seed/seed.ts` (+`test/seed/seed.int.spec.ts`), `apps/api/test/setup/app.ts`, `apps/api/test/routes/route-scopes.e2e.spec.ts`, `apps/api/test/app/app-graph.int.spec.ts`, `README.md`, `docs/ARCHITECTURE.md` (tabela de streams: `notifications` ganha produtores e o grupo `notify`), `docs/DECISOES-E-GARANTIAS.md`, `.env.example`

**Interfaces:**
- Consumes: Tasks 1–5.
- Produces: as rotas do spec §4.8 com `@RequireScopes("notifications:manage")`.

- [ ] **Step 1: Write the failing tests** (e2e): "sem `notifications:manage` → 403"; "cria webhook (201) com `secret`; GET/lista não devolvem segredo"; "cria email (201) sem `secret`"; "URL que resolve para interno → 422" (sem `NOTIFY_ALLOW_PRIVATE_NETWORKS`); "11º → 422"; "PATCH events/enabled/name; PATCH com url → 422"; "DELETE → 204 e as entregas somem"; "rotate-secret devolve outro segredo; em email → 422"; "destino de outro tenant → 404 em todas as rotas"; "test → 202 e o receptor local recebe ping com assinatura válida pelo segredo da criação"; "segundo test no minuto → 409 `test_too_soon` com Retry-After"; "listagem de entregas sem `payload`, filtro por destino e status, cursor"; seed int "chave de demo tem `notifications:manage`".
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** + docs (rotas, escopo, eventos e payload, verificação da assinatura com exemplo, variáveis de ambiente, decisões e limitações: sem WhatsApp, sem edição de URL/e-mails, sem reenvio manual, sem tela, perda possível entre COMMIT e publicação igual à do WebSocket).
- [ ] **Step 4: Run** `pnpm test`, `test:int`, `test:e2e` (dois locales), `npx prettier --check` e checador de links → PASS.
- [ ] **Step 5: Commit** `feat(notificações): rotas de destinos e entregas com escopo notifications:manage`
