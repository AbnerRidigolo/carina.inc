# Design: limpeza dos Redis Streams

Data: 2026-12-24. Escolha delegada pelo usuário ("escolha você o próximo passo"). Origem: itens 1 e 2 dos
próximos passos em [DECISOES-E-GARANTIAS](../../DECISOES-E-GARANTIAS.md).

## 1. Problema

O `XACK` confirma um evento, mas não o apaga. `jobs`, `notifications`, `inbox.events` e as DLQs crescem
para sempre, e o Redis de produção usa `noeviction`: com a memória cheia, ele passa a recusar escritas e
o serviço para. Cada processo também deixa um consumidor novo em cada grupo.

## 2. Abordagens

| Opção | Troca |
| --- | --- |
| `MAXLEN` no `XADD` | Simples, mas cego: um pico de eventos poderia descartar a retomada de uma ordem aprovada |
| Apagar cada evento ao confirmar | Quebra com vários grupos no mesmo stream (`jobs` tem quatro) |
| **Limpeza periódica por idade, limitada pelo que falta processar (escolhida)** | Nunca perde evento; um grupo parado segura o stream, com aviso no log |

## 3. Desenho

- `StreamsService.trim`: `XTRIM MINID` até o menor valor entre o corte por idade, a entrada pendente mais
  antiga e a posição de cada grupo atrasado. `jobs` e `notifications` sem grupo algum não são tocados.
- `StreamsService.removeIdleConsumers`: script Lua que remove quem está parado e sem pendências.
- `StreamCleanupJob` no worker, de hora em hora, com lock global.
- Prazos no código: `inbox.events` 1 dia; `jobs` e `notifications` 7 dias; DLQs 30 dias; consumidor parado
  1 dia.
- Offset inicial: um grupo novo em `jobs` continua começando em `0`, agora com no máximo 7 dias de
  histórico já processado pelos outros.

## 4. Tarefas

- [x] `trim` e `removeIdleConsumers`, com teste contra o Redis real.
- [x] `StreamCleanupJob` e `StreamsCoreModule`, na API e no worker.
- [x] Documentação.
