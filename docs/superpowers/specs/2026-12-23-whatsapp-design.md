# Design: notificações por WhatsApp (entrega 2)

Data: 2026-12-23. Origem: roadmap da Fase 3 e a entrega 1 das notificações
([spec](2026-11-27-notificacoes-design.md)), que deixou o WhatsApp de fora por depender de template
aprovado pela Meta. É também a última função do Python sem equivalente
(`legacy/python/carina/integrations/notify.py::WhatsAppChannel`): com ela, o critério de aceite da
Fase 3 permite remover `legacy/python` (trabalho seguinte, em PR próprio).

## 1. Intenção

A equipe do tenant recebe no WhatsApp os mesmos avisos que hoje chegam por webhook e e-mail: alerta
do monitor, fim de AOP e ação executada. Vale a regra da entrega 1: quem recebe é o **tenant**
(assessor, operação), nunca o investidor.

## 2. O que a Meta exige

Conferido na documentação da Cloud API em 2026-12:

- Fora da janela de 24 h aberta pelo destinatário só passa **template aprovado**. O Python mandava
  texto livre, então seria recusado em quase todo aviso.
- É obrigatório ter o **opt-in** de quem recebe.
- O valor de uma variável não pode ter quebra de linha, tab nem mais de 4 espaços seguidos; o
  template não pode começar nem terminar com variável.
- No máximo 1 mensagem a cada 6 s para o mesmo número (erro 131056).
- O número precisa do `+` e do código do país.
- A API v19.0, que o Python usava, expirou em 2026-05-21. A v25.0 vale até 2028-07-29.
- Cada mensagem de template é **cobrada** pela Meta da conta que envia.

## 3. Escopo

Entra: destino `whatsapp` com um número; quatro templates (os três eventos e o `ping`) com o texto
pronto para submeter à Meta; envio pela Cloud API no worker, com as mesmas novas tentativas,
histórico, validade e expurgo da entrega 1; limite diário por destino; modo `mock`.

Fora: receber mensagens; confirmação de entrega e leitura (exige webhook de entrada); conta da Meta
por tenant; criar templates pela API; botões e mídia; outros idiomas; cobrar do tenant o custo da Meta.

Anti-objetivos:

- mensagem duplicada porque um número da lista falhou e os outros não;
- um dia de mercado agitado virar centenas de mensagens pagas;
- token, número ou conteúdo da mensagem em log;
- mudar o comportamento dos destinos webhook e e-mail existentes.

## 4. Abordagens

- **Novo tipo de destino com uma conta da CARINA na Meta (escolhida).** Reaproveita fila, tentativas,
  histórico e rotas da entrega 1. Uma conta e quatro templates servem todos os tenants.
- **Conta da Meta por tenant.** O tenant pagaria a própria conta e a mensagem sairia com a marca dele,
  mas cada um precisaria verificar a empresa, aprovar templates e nos entregar um token. Descartada
  agora; cabe depois como opção do Enterprise.
- **Intermediário (Twilio, Zenvia).** Simplifica a conta, mas soma outro contrato e custo por
  mensagem, e os templates continuam obrigatórios. Descartada.

## 5. Desenho

### 5.1 Destino

- `DestinationCreateSchema` ganha `{ kind: "whatsapp", name, phone, optIn: true, events }`. `phone` em
  E.164 (`^\+[1-9]\d{7,14}$`). `optIn` precisa ser literalmente `true`: o tenant declara que a pessoa
  aceitou receber; sem ele → 422.
- **Um número por destino.** O e-mail manda uma mensagem só para até 5 endereços; o WhatsApp faz uma
  chamada por número, e uma lista em que só parte falhou reenviaria para quem já recebeu. Quem quer
  avisar três pessoas cria três destinos (o limite de 10 por tenant continua).
- `DestinationSchema` ganha `phone: string | null`. O número não muda depois de criado, como a URL.
- Migração 0017 (a 0012 já foi publicada): colunas `phone` e `opt_in_at` (preenchida com `now()` na
  criação), CHECK do formato do número, e os CHECKs `kind`, `shape` e `last_error` refeitos com os
  valores novos. `carina_app` não ganha UPDATE nessas colunas.

### 5.2 Templates

Categoria Utility, idioma `pt_BR`, variáveis nomeadas. O nome é `WHATSAPP_TEMPLATE_PREFIX` (padrão
`carina_`) mais o sufixo:

| Sufixo           | Evento            | Corpo                                                                                                                                                                      |
| ---------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alerta_carteira` | `monitor.alert`   | `Alerta de {{direcao}} na carteira do cliente {{cliente}}: {{ativo}} variou {{variacao}}% no pregão de {{pregao}}, a R$ {{preco}}. Consulte os detalhes na CARINA.`          |
| `rotina_concluida` | `aop.finished`    | `A rotina {{rotina}} terminou: {{concluidos}} concluídos, {{falhas}} com falha e {{ignorados}} ignorados. Consulte os detalhes na CARINA.`                                  |
| `acao_executada` | `action.executed` | `A ação {{acao}} foi executada para o cliente {{cliente}}. Consulte os detalhes na CARINA.`                                                                                |
| `teste`          | `ping`            | `Teste de notificação da CARINA para o destino {{destino}}. Nenhuma ação é necessária.`                                                                                     |

- Os corpos ficam em um só arquivo no código, com a lista de variáveis de cada um; um teste garante
  que o texto e as variáveis enviadas batem. A documentação traz a tabela para copiar no WhatsApp
  Manager.
- Os valores vêm só do payload que já existe (e do nome do destino, no `ping`). Todo valor passa por
  uma limpeza: espaços em sequência viram um, e o texto é cortado em 128 caracteres.

### 5.3 Envio

- `POST {WHATSAPP_BASE_URL}/{WHATSAPP_PHONE_NUMBER_ID}/messages`, com `Authorization: Bearer`, tipo
  `template`. Timeout de 10 s, sem seguir redirecionamento, resposta lida até 64 KB.
- Resultado, lido do `error.code` da resposta:

| Resposta                                               | Resultado | `last_error`         |
| ------------------------------------------------------ | --------- | -------------------- |
| 2xx com id de mensagem                                 | enviada   | —                    |
| 4, 80007, 130429, 131048, 131056 (limites); HTTP 429   | tenta de novo | `http_4xx`       |
| 0, 10, 190, HTTP 401 ou 403 (token ou permissão)       | tenta de novo | `provider_auth`  |
| 131064 e 132000 a 132999 (template)                    | falha     | `template_rejected`  |
| 131021, 131026, 131049, 131050 (destinatário)          | falha     | `recipient_rejected` |
| Timeout, rede, HTTP 5xx                                | tenta de novo | os códigos de hoje |
| Outro 4xx                                              | falha     | `http_4xx`           |

- Token inválido tenta de novo porque é problema nosso, não do tenant: dá até 2 h 36 min para trocar o
  token. Ele e `template_rejected` geram log de nível `error`, com o código da Meta.
- 2xx significa que a Meta **aceitou**, não que a pessoa recebeu. Isso fica documentado.
- Falta de configuração → `config_missing`, como no e-mail.

### 5.4 Limite diário

`WHATSAPP_DAILY_LIMIT` (padrão **50**, de 1 a 1.000) mensagens enviadas por destino em 24 h corridas.
Acima disso a entrega falha com `daily_limit`, sem nova tentativa, e continua no histórico. A contagem
sai do banco antes de cada envio; como há até 5 envios simultâneos, pode passar em até 4 mensagens.
Os outros destinos do tenant não são afetados.

### 5.5 Configuração

`WHATSAPP_TOKEN` (segredo), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BASE_URL` (padrão
`https://graph.facebook.com/v25.0`), `WHATSAPP_TEMPLATE_PREFIX`, `WHATSAPP_DAILY_LIMIT`. Token e id do
número só valem juntos: um sem o outro → erro no boot. Com token, a URL precisa ser `https:` em
produção. `docker-compose.yml` repassa as variáveis.

### 5.6 Privacidade

O número é da equipe do tenant, sai na resposta da API (como os e-mails de hoje) e nunca vai para log.
O `clientExternalId` aparece na mensagem, então passa pela Meta. A documentação avisa: tenant que usa
CPF como id externo não deve ligar este canal.

### 5.7 Rotas

As mesmas da entrega 1, com o escopo `notifications:manage`. `rotate-secret` em destino `whatsapp` →
422, como no e-mail. Nada é cobrado do tenant.

## 6. Testes e aceite

- Paridade com `test_notify.py`: envia com token e número; sem credencial → erro explícito; erro HTTP
  → código fixo; um canal falhando não derruba o outro.
- Unidade: cada template com as variáveis certas; limpeza dos valores (quebra de linha, tab, 5
  espaços, 200 caracteres); cada linha da tabela de resultados; timeout; redirecionamento não
  seguido; nada sensível no log; regras de env.
- Integração: migração sobre banco com destinos webhook e e-mail existentes; CHECKs recusam forma
  errada; limite diário com janela de 24 h; `opt_in_at` gravado.
- E2E, com receptor local no lugar da Meta: criar, testar e receber; `optIn` ausente ou `false`, número
  sem `+` e lista de números → 422; alerta do monitor chega; 190 → pendente; 132001 → falha.
- **Não coberto:** envio real pela Meta, que exige conta e templates aprovados. Fica um passo manual
  documentado.

## 7. O que fica com quem implementa

Nomes internos, como a contagem diária é consultada e o formato do comando manual de verificação.
