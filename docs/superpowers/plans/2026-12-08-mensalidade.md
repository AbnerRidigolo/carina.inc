# Mensalidade Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cobrança por mensalidade com franquia de créditos, excedente cobrado até um teto por tenant, e fatura mensal calculada (mês aberto) e fechada (meses passados, imutável).

**Architecture:** Catálogo de planos e pesos em créditos no código (`apps/api/src/modules/billing/`), colunas novas no tenant e em `usage_record`, tabela `invoice` (migração 0014), um `CreditsService` com reserva atômica no Redis que substitui o papel de cobrança do `QuotaService`, um `InvoiceJob` no worker que fecha os meses, e rotas `/api/billing/*`.

**Tech Stack:** NestJS 12 ESM, Prisma 7 com RLS, Redis (Lua), Zod 4, Vitest unit/int/e2e.

**Spec:** `docs/superpowers/specs/2026-12-01-mensalidade-design.md` (§4 e as decisões do §7 valem como requisitos).

## Global Constraints

- Planos: `essencial` R$ 990,00 / 500 créditos / R$ 2,50 por crédito excedente / teto padrão R$ 990,00; `profissional` R$ 2.990,00 / 2.000 / R$ 2,00 / R$ 2.990,00; `enterprise` lê `contract_fee_brl`, `contract_credits`, `contract_overage_brl` do tenant (obrigatórios quando `plan = 'enterprise'`).
- Créditos: `query` 1, `analysis` 3, `multi_agent_analysis` 6, `optimization` 6, `evaluation` 2, `backtest` 3, `execution` 20, `data_query` 0, `data_ingestion` 0. A taxa de execução (`fee_brl`) é sempre cobrada e não entra no teto.
- Fatura: `creditsUsed = Σ credits`; `overageCredits = max(0, creditsUsed − includedCredits)`; `overageBrl = overageCredits × overagePrice`; `executionFeesBrl = Σ fee_brl`; `totalBrl = monthlyFee + overageBrl + executionFeesBrl`. Decimal exato, 2 casas; nenhum dinheiro passa por `number`.
- Mês civil em `America/Sao_Paulo` (`monthKey`/`monthRange`/`localTime` de `apps/api/src/modules/limits/month.ts`; uma só definição).
- `BILLING_START_MONTH` (`YYYY-MM`, opcional; padrão = mês seguinte ao da migração, que a migração grava em `billing_config.start_month`). Nenhuma fatura antes dele.
- Teto: bloqueia quando `créditos do mês + reserva > créditos incluídos + floor(teto ÷ preço do excedente)`; teto `NULL` = sem teto; teto 0 bloqueia só o excedente. 429 `overage_cap_reached` com `Retry-After` até o próximo mês. `data_*` nunca bloqueados.
- Reserva atômica (Lua) do pior caso por ponto de entrada: chat 6, AOP por cliente 6, evaluation 2, backtest 3, execução 20; acerto para o real depois do registro; estorno integral se falhar sem registro. Contador `credits:<tenantId>:<YYYY-MM>` semeado com `SUM(credits)` do mês via `SET NX` quando ausente.
- Fechamento: mês M só depois de 1 h do início de M+1 (São Paulo); idempotente por único `(tenant_id, month)`; tenant sem uso recebe a mensalidade; suspenso também é fechado. `invoice` só tem INSERT e SELECT para `carina_app`.
- Teto alterável por chave com escopo `admin` do próprio tenant, 0..1.000.000,00, com evento de auditoria; `NULL` só por seed/SQL.
- `monthly_quota` continua como limite técnico opcional (0 = sem limite) via `QuotaService`, contado em resoluções.
- Rotas de leitura com escopo `chat`; `GET /api/usage` continua igual.
- Antes de cada commit: `pnpm lint` (sem `!`), `pnpm typecheck`, `pnpm test`; Tasks 2–5 também `test:int` e `test:e2e` da API nos dois locales (`TEST_DB_ICU_LOCALE=en-US`). Português em textos, testes e commits.

## Review Focus

1. **Reservas concorrentes no limite do teto** (várias réplicas, mesmo tenant) → nunca passa do limite; as que não cabem recebem 429. → Task 3.
2. **Contador do Redis ausente no meio do mês** (flush/deploy) → semeado pelo banco antes de reservar; o teto não é "zerado". → Task 3.
3. **Mudança de plano ou de teto no meio do mês** → vale na hora para o mês aberto; fatura fechada não muda. → Tasks 3 e 4.
4. **Virada do mês com resolução em voo** (reserva no dia 31, registro no dia 1) → o acerto usa o mês do registro (`created_at`), a reserva do mês anterior é estornada; nenhuma fatura fechada muda. → Task 3.
5. **Tenant criado depois de `BILLING_START_MONTH`, ou sem nenhum uso** → recebe fatura a partir do mês de criação (mensalidade inteira, sem pró-rata), nunca antes. → Task 4.

---

### Task 1: Catálogo, pesos, cálculo da fatura e contratos

**Files:**
- Create: `apps/api/src/modules/billing/{plans.ts,credits.ts,invoice-math.ts}` (+ specs), `packages/shared/src/subscription.ts` (+spec, export no `index.ts`)
- Modify: `apps/api/src/core/config/env.ts` (+spec, `BILLING_START_MONTH`), `.env.example`

**Interfaces:**
- Produces:
  - `PLAN_IDS = ["essencial", "profissional", "enterprise"] as const`; `PlanTerms = { plan; monthlyFeeBrl: string; includedCredits: number; overagePriceBrl: string; defaultCapBrl: string | null }`; `planTerms(tenant: { plan: string; contractFeeBrl: string | null; contractCredits: number | null; contractOverageBrl: string | null }): PlanTerms` (lança `ValidationError` para plano desconhecido ou enterprise sem contrato).
  - `CREDITS: Record<WorkType, number>`; `RESERVE_CREDITS = { chat: 6, aop: 6, evaluation: 2, backtest: 3, execution: 20 }`.
  - `computeInvoice(input: { terms: PlanTerms; lines: { workType: WorkType; count: number; credits: number; feeBrl: string }[] }): InvoiceTotals` com `creditsUsed, includedCredits, overageCredits, overageBrl, executionFeesBrl, monthlyFeeBrl, totalBrl` (strings decimais) e `lines`.
  - `capCredits(terms: PlanTerms, capBrl: string | null): number | null` = `includedCredits + floor(cap ÷ overagePrice)` (`null` = sem teto).
  - shared: `PlanIdSchema`, `PlanSchema` (`plan, monthlyFeeBrl, includedCredits, overagePriceBrl, overageCapBrl: string | null`), `InvoiceLineSchema`, `InvoiceSchema` (`month, status: open|closed, plan, …totais, lines, closedAt: string | null`), `InvoicePageSchema` (`items, nextCursor`), `OverageCapPatchSchema` (`{ capBrl }` decimal 0..1000000.00, 2 casas).
  - env: `BILLING_START_MONTH` opcional, formato `YYYY-MM`.

- [ ] **Step 1: Write the failing tests** — `planTerms` dos três planos com os valores exatos; enterprise sem contrato → erro; plano desconhecido → erro. `CREDITS` com os 9 pesos exatos. `computeInvoice`: sem uso → total = mensalidade; 500 créditos no essencial → excedente 0; 501 → excedente R$ 2,50; profissional com 2.010 créditos e uma execução de fee R$ 12,34 → total `3015.34`; arredondamento só no fim. `capCredits(essencial, "990.00")` = 896; `("0.00")` = 500; `(null)` = null; teto R$ 1,00 no essencial = 500. Shared: `OverageCapPatchSchema` recusa negativo, > 1000000.00, 3 casas e `null`. Env: `BILLING_START_MONTH=2026-13` → erro.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** com `Prisma.Decimal` (padrão de `pricing.ts`/`exact-decimal.ts`).
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck`, `pnpm lint` → PASS.
- [ ] **Step 5: Commit** `feat(cobrança): catálogo de planos, créditos e cálculo da fatura`

### Task 2: Dados (migração 0014) e registro de créditos

**Files:**
- Create: `apps/api/prisma/migrations/0014_subscription/migration.sql`, `apps/api/src/modules/billing/invoice.repository.ts`, `apps/api/test/billing/subscription.int.spec.ts`
- Modify: `apps/api/prisma/schema.prisma`, `apps/api/src/modules/billing/billing.service.ts` (grava `credits`), `apps/api/test/database/migrations.int.spec.ts`, seed (`demo` → `profissional`)

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - tenant: `plan` com CHECK nos três ids (migrar valores fora do catálogo para `essencial`), `contract_fee_brl numeric(18,2)`, `contract_credits int`, `contract_overage_brl numeric(18,2)` (CHECK: obrigatórios com enterprise), `overage_cap_brl numeric(18,2)` (padrão pelo plano na migração; `NULL` permitido). Tabela `billing_config(start_month text)` com uma linha = mês seguinte ao da migração, só SELECT para `carina_app`; `BILLING_START_MONTH` da env, se definida, tem precedência.
  - `usage_record.credits int NOT NULL DEFAULT 0` com backfill pelos pesos da Task 1.
  - `invoice`: `id, tenant_id, month (YYYY-MM), plan, monthly_fee_brl, included_credits, overage_price_brl, credits_used, overage_credits, overage_brl, execution_fees_brl, total_brl, lines jsonb, closed_at`; único `(tenant_id, month)`; RLS ENABLE + FORCE; `carina_app` só SELECT e INSERT.
  - SECURITY DEFINER `billing_tenants_to_close(upto_month text)` → `(tenant_id, created_at)` de todos os tenants (inclui suspensos), padrão de `aop_tenant_ids()`.
  - `InvoiceRepository`: `insertClosed(tx, invoice): Promise<boolean>` (`ON CONFLICT DO NOTHING`), `getClosed(tx, month)`, `listClosed(tx, { cursor?, limit })`, `monthLines(tx, range): Promise<{ workType; count; credits; feeBrl }[]>`, `monthCredits(tx, range): Promise<number>`, `tenantsToClose(uptoMonth): Promise<{ tenantId; createdAt }[]>`, `billingStartMonth(): Promise<string>`.
  - `BillingService.record` grava `credits = CREDITS[workType]`.

- [ ] **Step 1: Write the failing tests** (int): "backfill de credits pelos pesos"; "plano fora do catálogo vira essencial"; "enterprise sem contrato recusado pelo CHECK"; "invoice: carina_app não faz UPDATE nem DELETE"; "RLS de invoice isola tenants"; "insertClosed duas vezes → uma linha"; "billing_tenants_to_close inclui suspenso"; "record grava 6 créditos para multi_agent_analysis e 0 para data_query"; "billingStartMonth devolve o mês seguinte ao da migração"; migrations int lista a tabela e a função.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (padrões das migrações 0011/0012: RLS, função dona `carina_migrator`, política só-migrator, `search_path`, grants).
- [ ] **Step 4: Run** `pnpm test`, `test:int`, `test:e2e` (dois locales) → PASS.
- [ ] **Step 5: Commit** `feat(cobrança): créditos por resolução, planos no tenant e tabela de faturas`

### Task 3: Reserva de créditos e teto

**Files:**
- Create: `apps/api/src/modules/billing/credits.service.ts` (+spec), `apps/api/test/billing/credits.int.spec.ts`
- Modify: `apps/api/src/core/errors/domain-errors.ts` (`OverageCapReachedError` → 429 `overage_cap_reached` + Retry-After), os pontos de cobrança: `chat/chat.service.ts`, `aops/aop-runner.ts`, `evaluation/evaluation.controller.ts`, `builder/builder.controller.ts`, `inbox/inbox.service.ts` (execução), o módulo de billing

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces: `CreditsService.reserve(tenantId: string, credits: number): Promise<Reservation>` (lança `OverageCapReachedError`); `Reservation = { tenantId; month: string; credits: number }`; `CreditsService.settle(r: Reservation, actual: { credits: number; month: string }): Promise<void>` (ajusta o contador do mês do registro; se o mês mudou, estorna no mês da reserva e soma no mês real); `CreditsService.release(r: Reservation): Promise<void>` (estorno, nunca abaixo de 0). O `QuotaService` continua sendo chamado nos mesmos pontos (limite técnico).

- [ ] **Step 1: Write the failing tests** — unidade (Redis falso ou real): "dentro da franquia passa"; "teto atingido → 429 com Retry-After até o mês seguinte"; "teto 0 bloqueia só o excedente"; "teto null nunca bloqueia"; "settle para menos devolve a diferença"; "release estorna e nunca fica negativo"; "data_* não reservam". Int: "20 reservas concorrentes de 6 créditos com folga para 10 → exatamente 10 passam" (Review Focus 1); "chave ausente no meio do mês é semeada com SUM(credits) do banco" (Review Focus 2); "mudar plano/teto vale na reserva seguinte" (Review Focus 3); "reserva no último segundo do mês e settle no mês seguinte" (Review Focus 4). E2E: "chat com teto atingido → 429 overage_cap_reached sem usage_record"; "falha do chat estorna a reserva"; "ingestão de dados com teto 0 e franquia esgotada segue 200".
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** — um EVAL Lua para reservar (semeia se ausente com o valor passado, compara, INCRBY), outro para ajustar; o valor de semente vem de `InvoiceRepository.monthCredits` lido antes do EVAL. Plano e teto lidos do tenant a cada reserva (sem cache).
- [ ] **Step 4: Run** `pnpm test`, `test:int`, `test:e2e` (dois locales) → PASS.
- [ ] **Step 5: Commit** `feat(cobrança): reserva atômica de créditos e teto de excedente`

### Task 4: Fatura aberta e fechamento mensal

**Files:**
- Create: `apps/api/src/modules/billing/{invoice.service.ts,invoice.job.ts}` (+ specs), `apps/api/test/billing/invoice.int.spec.ts`
- Modify: o módulo do worker (registrar o job), `apps/api/src/core/config/env.ts` (`INVOICE_TICK_MS`, padrão 600 000, mínimo 60 000)

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces: `InvoiceService.get(month: string): Promise<Invoice>` (mês corrente → calculado com o plano atual, `status: "open"`; passado → a fechada, ou 404 se não existir; futuro → 422; antes de `BILLING_START_MONTH` ou da criação do tenant → 404); `InvoiceService.list(q)`; `InvoiceJob.runOnce(): Promise<{ closed: number }>` com lock `billing:invoice-tick`.

- [ ] **Step 1: Write the failing tests** — "fecha o mês anterior só depois de 1 h da virada (São Paulo)"; "dois workers → uma fatura"; "tenant sem uso → fatura com só a mensalidade"; "tenant criado no meio do mês recebe a fatura desse mês inteira; nunca antes da criação nem de BILLING_START_MONTH" (Review Focus 5); "fatura fechada não muda depois de novo usage_record com created_at forçado no mês, nem de troca de plano" (Review Focus 3); "suspenso é fechado"; "mês aberto reflete troca de plano na hora"; "get de mês futuro → 422".
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (padrão de job do `AopJob`: lock, start/stop, `runOnce`; fecha todos os meses pendentes de cada tenant desde `max(BILLING_START_MONTH, mês de criação)`).
- [ ] **Step 4: Run** `pnpm test`, `test:int`, `test:e2e` (dois locales) → PASS.
- [ ] **Step 5: Commit** `feat(cobrança): fatura do mês e fechamento mensal imutável`

### Task 5: Rotas, auditoria, seed e documentação

**Files:**
- Create: `apps/api/src/modules/billing/subscription.controller.ts`, `apps/api/test/billing/subscription.e2e.spec.ts`
- Modify: `apps/api/src/modules/billing/billing.module.ts`, `apps/api/test/routes/route-scopes.e2e.spec.ts`, `apps/api/test/setup/app.ts`, seed (+`test/seed/seed.int.spec.ts`), `README.md`, `docs/ARCHITECTURE.md`, `docs/DECISOES-E-GARANTIAS.md`, `docs/B2B.md` (seção de precificação), `.env.example`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: `GET /api/billing/plan` (`chat`), `GET /api/billing/invoice?month=` (`chat`), `GET /api/billing/invoices?cursor=&limit=` (`chat`, limit 1..50), `PATCH /api/billing/overage-cap` `{ capBrl }` (`admin`; grava evento de auditoria com valor anterior e novo, só ids e valores).

- [ ] **Step 1: Write the failing tests** (e2e) — "plano do tenant demo = profissional com os valores"; "fatura do mês corrente open com linhas"; "fatura de outro tenant inacessível"; "mês futuro 422; mês antes do início 404"; "PATCH sem admin → 403; com admin muda e audita; 1000000.01 → 422; null → 422"; "lista de faturas fechadas paginada"; "/api/usage continua igual"; seed int "demo é profissional".
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** + docs (planos, créditos, teto, fatura, decisões do spec §7, limitações: sem pagamento, sem troca de plano pelo cliente, sem pró-rata, sem tela; o 429 por quantidade só existe se `monthly_quota` > 0).
- [ ] **Step 4: Run** `pnpm test`, `test:int`, `test:e2e` (dois locales), `npx prettier --check` nos arquivos alterados → PASS.
- [ ] **Step 5: Commit** `feat(cobrança): rotas de plano, fatura e teto de excedente`
