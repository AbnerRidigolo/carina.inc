# Exclusão dos dados de um cliente final — plano

> Execução tarefa a tarefa, com TDD; revisão final do diff inteiro.

**Spec:** [`2026-12-24-exclusao-dados-design.md`](../specs/2026-12-24-exclusao-dados-design.md)

## Foco da revisão

1. Depois da exclusão, nem o código nem o id da pessoa aparecem em tabela alguma, fora `client_erasure`.
2. O vizinho no mesmo tenant e o homônimo em outro tenant ficam intactos.
3. A fatura não muda.
4. Uma gravação concorrente não deixa linha órfã.
5. Falha ao refazer as exclusões numa restauração → o banco atual continua em uso.

## Tarefas

- [x] **1. Banco.** Migração `0018_client_erasure`: tabela, `erase_client`, `sweep_erased_threads`.
- [x] **2. API.** `modules/erasure` (serviço, rota), `ClientBusyError`, `ClientErasureSchema`.
- [x] **3. Worker.** `ErasureSweepJob`; o `NotificationEnqueuer` trava o cliente ao gravar a entrega.
- [x] **4. Restauração.** `restaurar.sh` migra a cópia e refaz as exclusões antes da troca; CI.
- [x] **5. Documentação.** README, ARCHITECTURE, DECISOES, IMPLANTACAO.
