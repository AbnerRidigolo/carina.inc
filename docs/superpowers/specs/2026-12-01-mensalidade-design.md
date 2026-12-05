# Design: cobrança por mensalidade com franquia de créditos e excedente

Data: 2026-12-01. Origem: conversa com o usuário sobre o modelo de cobrança. Hoje cada resolução tem
preço fixo (`apps/api/src/modules/billing/pricing.ts`, de R$ 1,50 a R$ 75) e uma cota mensal de
quantidade (`tenant.monthly_quota`, `QuotaService`); não há plano com preço nem fatura. O usuário
escolheu: mensalidade como base, excedente cobrado (sem bloquear ao fim da franquia) e delegou os
valores ("escolha você os valores"). Os valores e as demais escolhas são nossos e estão marcados.

## 1. Intenção

Vender o CARINA a escritórios de assessoria e empresas por uma mensalidade previsível, que cubra o
custo e não faça o assessor hesitar antes de cada pergunta. Quem usa mais que a franquia continua
atendido e paga o excedente; um teto de gasto evita fatura surpresa. A fatura de cada mês é
calculada pelo próprio CARINA, auditável linha a linha (os `usage_record` que já existem).

## 2. Escopo

Entra: catálogo de planos; peso de cada tipo de trabalho em créditos; consumo de créditos por
resolução; excedente com teto por tenant; fatura do mês corrente (calculada) e das passadas
(fechadas e imutáveis); rotas para o tenant ver plano, fatura e ajustar o teto; seed e documentação.

Fora: cobrança efetiva (boleto, Pix, cartão, nota fiscal — fica com um meio de pagamento a escolher
depois); troca de plano pelo próprio tenant (é comercial: feita por admin/seed); proporcionalidade no
meio do mês (pró-rata); taxa de sucesso sobre lucro (avaliada à parte, depende de parecer jurídico);
tela na web; cobrança do monitor por cliente monitorado.

Anti-objetivos:
- cobrar o mesmo uso duas vezes, ou deixar uso sem cobrança;
- uma fatura fechada mudar depois (mudança de preço, de plano ou registro tardio);
- o assessor ser bloqueado no meio do mês sem ter atingido o teto que ele mesmo vê;
- dinheiro passar por `number` (tudo em decimal exato, como hoje);
- um tenant ver ou alterar plano/fatura de outro.

## 3. Abordagens

- **Planos no código + fatura fechada no banco (escolhida).** O catálogo fica versionado no código,
  como `PRICE_BRL`; o Enterprise grava valores próprios no tenant. Um job fecha a fatura de cada mês
  numa tabela imutável; o mês corrente é calculado na hora a partir de `usage_record`.
- **Planos editáveis em tabela com rota de admin.** Mais flexível, mas exige tela/rota de admin que
  não existe e mais superfície de erro; para três planos não compensa agora. Descartada.
- **Só calcular na hora, sem fechar fatura.** Simples, mas qualquer mudança de preço ou de plano
  reescreveria o passado. Descartada.

## 4. Desenho

### 4.1 Planos (decisão nossa)

| Plano (`plan`) | Mensalidade | Créditos incluídos | Excedente por crédito | Teto de excedente padrão |
|---|---|---|---|---|
| `essencial` | R$ 990,00 | 500 | R$ 2,50 | R$ 990,00 |
| `profissional` | R$ 2.990,00 | 2.000 | R$ 2,00 | R$ 2.990,00 |
| `enterprise` | por tenant | por tenant | por tenant | por tenant |

- `enterprise` lê mensalidade, créditos e preço do excedente de colunas do tenant
  (`contract_fee_brl`, `contract_credits`, `contract_overage_brl`), obrigatórias quando o plano é
  `enterprise` (CHECK).
- O tenant `demo` (seed) vira `profissional`. Tenants existentes com `plan` fora do catálogo são
  migrados para `essencial` (a migração lista quantos).

### 4.2 Créditos por tipo de trabalho (decisão nossa)

| `WorkType` | Créditos |
|---|---|
| `query` | 1 |
| `analysis` | 3 |
| `multi_agent_analysis` | 6 |
| `optimization` | 6 |
| `evaluation` | 2 |
| `backtest` | 3 |
| `execution` | 20 (a taxa sobre o valor, `EXECUTION_FEE_PCT`, continua cobrada à parte) |
| `data_query`, `data_ingestion` | 0 |

Cada `usage_record` passa a gravar `credits` no INSERT (o peso vigente naquele momento), e o
`price_brl` antigo deixa de ser o valor faturado (continua gravado como referência de "preço de
tabela" para relatório). A fatura soma `credits`, não recalcula pelo peso atual.

### 4.3 Fatura

- Período: mês civil em `America/Sao_Paulo` (o mesmo `monthKey` que o `QuotaService` usa hoje;
  confirmar no código e manter uma única definição de mês).
- Cálculo: `creditsUsed = Σ credits`; `overageCredits = max(0, creditsUsed − includedCredits)`;
  `overageBrl = overageCredits × overagePrice`; `executionFeesBrl = Σ fee_brl`;
  `totalBrl = monthlyFee + overageBrl + executionFeesBrl`. Linhas por `WorkType` (quantidade,
  créditos). Decimal exato, 2 casas, arredondamento só no total por linha.
- Mês corrente: calculado na hora com o plano atual do tenant (`status: "open"`).
- Meses passados: tabela `invoice` (migração nova) com tudo acima congelado, mais o plano e os preços
  usados, `status: "closed"`, `closed_at`. Um job no worker fecha, a cada volta, os meses passados
  ainda sem fatura de cada tenant (idempotente: único `(tenant_id, month)`), com lock como os demais
  jobs. Tenant sem uso no mês ainda recebe fatura com a mensalidade (a mensalidade é devida).
  Tenant suspenso: fatura fechada normalmente.
- Registro de uso que chegar com `created_at` de um mês já fechado não pode acontecer na prática
  (o INSERT usa `now()`); se acontecer, não altera a fatura fechada — fica só em `usage_record`.

### 4.4 Teto de excedente e bloqueio

- Coluna `overage_cap_brl` no tenant (padrão: a da tabela 4.1; `NULL` = sem teto, só por admin).
- Antes de cada resolução cobrável (onde hoje se chama `QuotaService.reserve`), checa se o excedente
  do mês já atingiu o teto. Atingido → 429 `overage_cap_reached` (mesmo formato do 429 de cota de
  hoje), sem executar e sem cobrar. Como o peso só é conhecido depois, o teto pode ser ultrapassado
  em no máximo uma resolução (até 20 créditos) — aceito e documentado.
- A checagem precisa ser barata e resistente a corrida entre réplicas: contador de créditos do mês
  no Redis (padrão do `QuotaService`: `INCRBY` depois do registro, chave por tenant e mês, TTL), com
  o banco como fonte da verdade da fatura. Divergência do contador nunca muda a fatura, só o
  bloqueio. A reserva/estorno de hoje (1 unidade) é substituída por essa checagem + incremento.
- `monthly_quota` (cota em quantidade) deixa de existir como limite de cobrança: removida, ou mantida
  só como limite técnico anti-abuso se o código depender dela (decisão de quem implementa, registrada).
- Resoluções de dados (`data_*`, 0 crédito) nunca são bloqueadas pelo teto.

### 4.5 Rotas (escopo: `chat`, como o `/api/usage` de hoje, para leitura; `admin` para mudar teto)

- `GET /api/billing/plan` → plano, mensalidade, créditos incluídos, preço do excedente, teto.
- `GET /api/billing/invoice?month=YYYY-MM` (padrão: mês corrente) → a fatura (`open` ou `closed`),
  com linhas por tipo. Mês futuro → 422; mês antes do tenant existir → 404.
- `GET /api/billing/invoices?cursor=&limit=` → faturas fechadas, mais novas primeiro.
- `PATCH /api/billing/overage-cap` `{ capBrl }` (escopo `admin`) → define o teto (0 = bloqueia todo
  excedente; não aceita `null` pela API).
- `GET /api/usage` continua igual (compatibilidade), mas a documentação passa a apontar para a fatura.

### 4.6 Web

Fora (sem tela nova). O card de custo por resposta no chat, se mostrar BRL, passa a mostrar créditos.

## 5. Testes e aceite

Unidade: tabela de créditos; cálculo da fatura (sem uso; dentro da franquia; excedente exato; taxa de
execução; enterprise); arredondamento. Int: `invoice` sob RLS; fechamento idempotente (dois workers,
uma fatura); fatura fechada não muda depois de novo uso ou mudança de plano; tenant sem uso recebe
mensalidade; migração dos planos existentes. E2E: rotas e escopos; 404 entre tenants; teto atingido →
429 sem cobrança; `data_*` não bloqueia; PATCH do teto só com `admin`; o 429 de cota de hoje deixa de
ocorrer por quantidade.

## 6. O que fica com quem implementa

Nomes internos, formato do cursor, onde mora o catálogo, a forma exata do contador no Redis, e se
`monthly_quota` some ou vira limite técnico (registrado no relatório).

## 7. Decisões tomadas depois da revisão do design (nossas)

1. **Início da cobrança:** variável `BILLING_START_MONTH` (`YYYY-MM`); padrão: o mês seguinte ao da
   migração. Não há fatura antes dele (nada retroativo, nenhum mês parcial cobrado). A migração
   preenche `credits` dos `usage_record` antigos pelo peso da tabela 4.2, só para relatório.
2. **Teto sem corrida:** reserva atômica (Lua, como o `QuotaService` de hoje) do pior caso do ponto
   de entrada antes do trabalho — chat e AOP por cliente: 6 créditos; evaluation: 2; backtest: 3;
   execução: 20 no momento da execução — e acerto para o valor real depois do registro; estorno
   integral se o trabalho falhar sem registro. Assim o teto nunca é ultrapassado por concorrência.
3. **Contador no Redis:** chave por tenant e mês; ausente (flush, TTL, deploy no meio do mês) →
   semeada com `SUM(credits)` do mês no banco via `SET NX` antes da reserva. Bloqueia quando
   `créditos do mês + reserva > créditos incluídos + floor(teto ÷ preço do excedente)`.
4. **Definição do teto:** só o excedente de créditos conta; a taxa sobre valor de execução
   (`fee_brl`) é sempre cobrada e não entra no teto. Teto 0 bloqueia só o excedente (dentro da franquia
   segue). Mudança de plano ou de teto vale na hora para o mês aberto.
5. **Quem muda o teto:** chave com escopo `admin` do próprio tenant, de 0 até R$ 1.000.000,00; cada
   mudança gera evento de auditoria. `NULL` (sem teto) só por seed/SQL.
6. **Fechamento e RLS:** função SECURITY DEFINER no padrão de `aop_tenant_ids()` para listar
   tenants com mês a fechar; o fechamento de cada tenant roda sob o tenant (RLS). `invoice` só tem
   INSERT e SELECT para `carina_app` (sem UPDATE/DELETE): imutável por permissão.
7. **Virada do mês:** o mês M só é fechado 1 h depois do início de M+1 (no fuso de São Paulo), para
   registros em voo terminarem.
8. **Dados:** `data_*` custam 0 crédito e nunca são bloqueados pelo teto; o rate limit por minuto
   continua valendo.
9. **`monthly_quota`:** deixa de ser limite de cobrança; continua como limite técnico opcional
   anti-abuso (0 = sem limite, que já é o padrão), contado em resoluções como hoje.
10. **Falha:** sem `usage_record`, sem cobrança (como hoje: o registro só acontece no sucesso).
