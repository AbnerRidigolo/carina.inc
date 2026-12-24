# Os agentes do CARINA

O que cada agente do produto faz hoje. O fluxo (roteamento, execução em paralelo, síntese e aprovação)
está em [ARCHITECTURE.md](ARCHITECTURE.md); os limites de cada um, em
[DECISOES-E-GARANTIAS.md](DECISOES-E-GARANTIAS.md). Código em `apps/api/src/modules/agents`; prompts em
`prompts.ts` (identidade, contexto, tarefa e regra). O modelo de cada papel (`conversational` ou
`reasoning`) é configuração (`models.yaml`), nunca código.

## No chat

| Agente | Papel | O que faz | Saída |
| --- | --- | --- | --- |
| `navigator` | conversational | Responde perguntas gerais e escreve a síntese dos especialistas | texto |
| `insight` | conversational | Analisa carteira e gastos | texto |
| `researcher` | conversational | Responde pela base de conhecimento do cliente, com fontes; sem busca na web | texto |
| `assessor_liaison` | conversational | Redige o recado para o assessor humano; não envia nada | `AssessorBrief` |
| `predictor` | reasoning | Projeta o fluxo de caixa | `CashFlowForecast` |
| `strategist` | reasoning | Planeja o longo prazo | `StrategyPlan` |
| `tax` | reasoning | Analisa impostos | `TaxAdvice` |
| `risk` | reasoning | Avalia risco e concentração | `RiskAssessment` |
| `executor` | reasoning | Propõe uma ação; toda ação irreversível espera aprovação humana | `ActionProposal` |

## Sem modelo de linguagem

| Peça | O que faz |
| --- | --- |
| Monitor | Vigia a carteira durante o pregão e gera alertas de preço (sem notícias nem volume) |
| Sync | Grava no banco os dados que o tenant envia (API ou arquivos) |
| Categorizer | Classifica as transações por regras fixas na ingestão |
