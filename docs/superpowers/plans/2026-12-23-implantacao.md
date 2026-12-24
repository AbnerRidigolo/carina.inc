# Implantação em produção — plano

> Execução tarefa a tarefa, com TDD; revisão final do diff inteiro.

**Objetivo:** colocar o CARINA no ar num servidor com Docker e cadastrar clientes reais.

**Spec:** [`2026-12-23-implantacao-design.md`](../specs/2026-12-23-implantacao-design.md)

**Arquitetura:** um segundo compose com as mesmas imagens; Caddy na frente do nginx; um comando
administrativo na imagem da API, que se conecta como `carina_migrator`.

## Restrições globais

- Só o Caddy publica portas. Nenhum valor padrão para segredo ou para `LLM_MODE`, `MARKET_MODE` e
  `NOTIFY_MODE`.
- A API e o worker nunca recebem a credencial do migrator.
- Chave em texto só no stdout de `key:create`; nunca em erro nem no `key:list`.
- Dinheiro como string decimal (`MoneySchema`). Nenhuma migração nova.

## Foco da revisão

1. `tenant:create` repetido → recusado, sem segunda linha.
2. Plano enterprise sem contrato, ou contrato em outro plano → erro claro, nada gravado.
3. Id inexistente ou malformado em suspend/resume/revoke/key:create → erro, código de saída 1.
4. Cópia corrompida em `restaurar.sh` → o banco atual continua no lugar e o serviço volta.
5. Backup interrompido no meio → nenhum arquivo com nome de backup válido.

## Tarefas

- [x] **1. Administração.** `apps/api/src/admin/admin.ts`: `runAdmin(argv, env): Promise<unknown>` e
      `AdminError`; teste em `apps/api/test/admin/admin.int.spec.ts`.
- [x] **2. Compose de produção.** `docker-compose.prod.yml`, `deploy/Caddyfile`,
      `producao.env.example`, `deploy/gerar-env.sh`, `nginx.conf`; teste em
      `apps/api/src/core/config/compose-prod.spec.ts`.
- [x] **3. Backup e restauração.** `deploy/backup.sh`, `deploy/restaurar.sh`; exercitados contra um
      Postgres real, inclusive com uma cópia corrompida.
- [x] **4. CI.** Job `compose-prod`.
- [x] **5. Documentação.** `docs/IMPLANTACAO.md`, README, ARCHITECTURE, DECISOES, CLAUDE.md.
