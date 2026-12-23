# CLAUDE.md — como trabalhar no CARINA

Guia para agentes de código (Claude Code no Orca ou em outro lugar). Leia antes de mexer no projeto.
O que o produto faz está no [README](README.md); a arquitetura, em
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); cada decisão e a garantia que a prova, em
[docs/DECISOES-E-GARANTIAS.md](docs/DECISOES-E-GARANTIAS.md). (`docs/AGENTS.md` descreve os agentes
do produto, não você.)

## Mapa

- `apps/api` — NestJS 12 ESM, Prisma 7 com Postgres e RLS, Redis (locks, streams, cotas), LangGraph.js.
  Processo da API (`main.ts`) e do worker (`main.worker.ts`, jobs: monitor, AOPs, notificações,
  faturas).
- `apps/web` — React + Vite.
- `packages/shared` — contratos Zod 4 usados pela API e pela web **via `dist`**: depois de mudar o
  shared, rode `pnpm --filter @carina/shared build` antes de testar a API ou a web.
- A versão antiga em Python foi removida. Comentários e testes que citam "o Python" (`carina/…`) falam
  dela; o código está no histórico: `git show cb08dcd:legacy/python/<caminho>`.
- `docs/superpowers/specs` e `docs/superpowers/plans` — design e plano de cada funcionalidade. Novas
  funcionalidades seguem o mesmo caminho: design aprovado → plano → implementação.

## Ambiente

- Node **22.22.2** (`.nvmrc`; CI e Docker usam essa versão) e pnpm 10 (`corepack enable`).
  Em outro Node 22.x, o teste de estouro de memória de `apps/api/src/modules/imports/parse-file.spec.ts`
  pode falhar sem ter nada errado; confira a versão antes de investigar.
- `pnpm install` (o `postinstall` da API roda `prisma generate`).
- Integração e E2E precisam de **Postgres 16 com pgvector** e **Redis**. Com Docker e sem variáveis, o
  harness sobe os dois via Testcontainers. Com serviços próprios, aponte:

  ```bash
  export TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres   # superusuário
  export TEST_REDIS_URL=redis://localhost:6379
  ```

- Variáveis da aplicação: `.env.example`. Em produção são obrigatórias, entre outras, `LLM_MODE`,
  `MARKET_MODE`, `NOTIFY_MODE` e `NOTIFICATIONS_ENCRYPTION_KEY` (a chave do `docker-compose.yml` é
  pública, só para a demo).
- Demo completa: `docker compose up --build` (detalhes no README).
- Produção: `docker-compose.prod.yml`, `deploy/` e o guia [docs/IMPLANTACAO.md](docs/IMPLANTACAO.md). Uma
  variável nova no `EnvSchema` entra também no `x-runtime-env` dele (`compose-prod.spec.ts` cobra).

## Antes de cada commit

```bash
pnpm lint            # eslint + prettier --check
pnpm typecheck
pnpm test            # unidade: api, shared e web
pnpm --filter @carina/api test:int
pnpm --filter @carina/api test:e2e
TEST_DB_ICU_LOCALE=en-US pnpm --filter @carina/api test:int
TEST_DB_ICU_LOCALE=en-US pnpm --filter @carina/api test:e2e
```

Integração e E2E rodam nos **dois locales** sempre que a mudança toca banco, SQL, ordenação ou texto.
O CI (`.github/workflows/ci.yml`) roda `typescript` (lint, typecheck, unit, cobertura com int + e2e,
build), `compose-smoke` (demo) e `compose-prod` (produção).

## Regras do projeto

- **Português** em código voltado ao usuário, mensagens de erro, comentários, nomes de testes,
  documentação e mensagens de commit (`feat(área): …`, `fix(área): …`, `docs(área): …`).
- **Sem `!` (non-null assertion)** — o lint recusa.
- **Dinheiro nunca passa por `number`**: use `Prisma.Decimal`/`ExactDecimal`, strings decimais e
  `numeric` no SQL.
- **Banco**: toda tabela de tenant tem RLS `ENABLE` + `FORCE` com política por tenant. Funções que
  precisam atravessar tenants são `SECURITY DEFINER`, donas de `carina_migrator`, com
  `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC` e `GRANT EXECUTE TO carina_app`
  (veja as migrações 0011 a 0016). Migração já publicada não se edita: crie outra.
- **Logs e auditoria** só com ids, tipos, códigos e contagens — nunca URL completa, e-mail, segredo,
  payload, pergunta do usuário ou resposta dos agentes.
- **Mês** é o mês civil de `America/Sao_Paulo`: use `apps/api/src/modules/limits/month.ts`, nunca
  outra definição.
- **TDD**: teste que falha primeiro, depois o código. Nunca desligue, pule ou enfraqueça um teste
  para ficar verde.
- **Jobs do worker** seguem o padrão de `aops/aop.job.ts` (lock no Redis com heartbeat, `runOnce`
  para testes, isolamento de falha por tenant, respeito a `WORKERS_ENABLED`).

## Fluxo de trabalho

- Um worktree e uma branch por tarefa; PR em rascunho até CI verde e revisão feita. Não faça merge
  no `main` sem pedido explícito.
- Funcionalidade nova: escreva o design em `docs/superpowers/specs/AAAA-MM-DD-<tema>-design.md`,
  peça aprovação, escreva o plano em `docs/superpowers/plans/`, implemente tarefa a tarefa com
  revisão de cada uma e uma revisão final de tudo junto. As skills do plugin `superpowers`
  (brainstorming, writing-plans, subagent-driven-development) automatizam esse fluxo.
- Atualize README, `docs/ARCHITECTURE.md` e `docs/DECISOES-E-GARANTIAS.md` junto com o código.
