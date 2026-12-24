# Implantação em produção

Como colocar o CARINA no ar num servidor alugado, com HTTPS, e cadastrar clientes reais. Para só
experimentar no seu computador, use a [demo local](../README.md#demo-local).

**Antes de receber dados reais, leia [O que ainda falta](#o-que-ainda-falta).**

## 1. O que você precisa

- **Um servidor Linux** ligado o tempo todo (VPS), com Docker e Compose 2.24 ou mais novo. Ponto de
  partida: 2 processadores, 4 GB de memória e 40 GB de disco. É uma estimativa: não houve teste de carga.
- **Um domínio** (ou subdomínio) com registro DNS do tipo A apontando para o IP do servidor.
- **Portas 80 e 443 abertas** no firewall do provedor, e a 22 para o seu acesso. Nenhuma outra: o banco,
  o Redis e a API não são publicados.
- Para os modos reais: chaves dos provedores de IA, da brapi.dev, SMTP e WhatsApp, conforme o uso.

## 2. Instalação

No servidor:

```bash
git clone https://github.com/AbnerRidigolo/carina.inc.git && cd carina.inc
```

Crie o arquivo de configuração, trocando pelo seu domínio. O script gera as senhas:

```bash
deploy/gerar-env.sh carina.suaempresa.com.br
```

Guarde uma cópia do `producao.env` num cofre de senhas. Sem a `NOTIFICATIONS_ENCRYPTION_KEY` dele, um
backup restaurado não consegue ler os destinos de notificação.

Para os comandos deste guia ficarem curtos, defina nesta sessão (e no `~/.bashrc`, se quiser):

```bash
export COMPOSE_FILE=docker-compose.prod.yml COMPOSE_ENV_FILES=producao.env
```

Suba. A primeira vez demora, porque as imagens são construídas no servidor:

```bash
docker compose up -d --build --wait
```

Confira (o certificado HTTPS pode levar alguns instantes na primeira vez):

```bash
curl https://carina.suaempresa.com.br/api/ready
```

A resposta esperada é `{"postgres":"ok","redis":"ok"}`.

## 3. Primeiro cliente

Os planos e preços estão em [ARCHITECTURE §20](ARCHITECTURE.md#20-mensalidade-créditos-e-fatura-billing).

```bash
docker compose run --rm admin tenant:create --name "Assessoria Exemplo" --plan essencial
```

O plano `enterprise` exige o contrato: `--fee 8000.00 --credits 9000 --overage 1.10`. Use o `id` da
resposta para criar as chaves. O ideal são duas, para quem pede uma ordem não ser quem a aprova:

```bash
docker compose run --rm admin key:create --tenant ID_DO_TENANT --label app --scopes chat,data:write,market:read
```

```bash
docker compose run --rm admin key:create --tenant ID_DO_TENANT --label aprovador --scopes chat,inbox:decide
```

O campo `key` **aparece só nessa hora**: o banco guarda apenas o hash. Entregue-o por um canal seguro.
O cliente entra com ele no endereço do site ou o usa na API (`Authorization: Bearer …`).

| Escopo | Permite |
| --- | --- |
| `chat` | conversar com os agentes |
| `inbox:decide` | aprovar ou recusar ações |
| `data:write` | enviar dados e importar arquivos |
| `market:read` | consultar cotações e indicadores |
| `builder:run`, `eval:run`, `aops:manage`, `notifications:manage` | estratégias, avaliação, rotinas agendadas e notificações |
| `admin` | administração do próprio tenant, como o teto de excedente e a exclusão de clientes finais |

Os outros comandos:

| Comando | Efeito |
| --- | --- |
| `tenant:list` | lista os clientes |
| `tenant:suspend ID` / `tenant:resume ID` | bloqueia ou libera todas as chaves do cliente |
| `key:list --tenant ID` | lista as chaves, sem o texto delas |
| `key:revoke ID_DA_CHAVE` | cancela uma chave, sem volta |

Suspender ou revogar vale na hora para novas requisições. Um chat já aberto perde o acesso em até
`API_KEY_REVALIDATE_TTL_MS` (1 minuto).

## 4. Ligar os provedores reais

A instalação começa em modo `mock`: nada é enviado e as respostas são simuladas. Edite o `producao.env`:

- **IA:** `LLM_MODE=live` e `OPENROUTER_API_KEY` (mais `GROQ_API_KEY` e `NVIDIA_API_KEY`, opcionais).
  Neste modo, dados da carteira do cliente vão para esses provedores.
- **Cotações:** `MARKET_MODE=live`, `BRAPI_TOKEN` e `MARKET_QUOTE_MAX_AGE_MS` compatível com o atraso do
  seu plano da brapi. Menor que o atraso, toda ordem em pregão é recusada.
- **Avisos:** `NOTIFY_MODE=live` com `SMTP_*` e/ou `WHATSAPP_*`.

Aplique com `docker compose up -d --wait`. Para testar as cotações reais:

```bash
docker compose run --rm api node dist/modules/market/smoke.js
```

### Pedido de exclusão (LGPD)

Quando um investidor pede para sair, a empresa cliente chama, com uma chave `admin` dela:

```bash
curl -X DELETE https://SEU_DOMINIO/api/clients/CODIGO_DO_CLIENTE -H "Authorization: Bearer CHAVE_ADMIN"
```

Não tem volta. Os backups ainda guardam os dados até vencerem (14 dias por padrão); apague também as cópias
de fora do servidor. O que fica de fora está nas
[limitações](DECISOES-E-GARANTIAS.md#limitações-da-exclusão).

## 5. Backup

```bash
deploy/backup.sh
```

Cria `backups/carina-<data>.dump` e um `.sha256`, que a restauração exige, e apaga os com mais de 14 dias
(`BACKUP_DIAS` muda isso). Para rodar todo dia às 3h20, abra `crontab -e` e acrescente, com o caminho do
seu clone:

```
20 3 * * * cd /root/carina.inc && deploy/backup.sh >> backups/backup.log 2>&1
```

**Copie os dois arquivos para fora do servidor, cifrados.** Um backup que só existe no mesmo servidor se
perde junto com ele. Confira também de vez em quando se o `backup.log` não tem erros.

### Restaurar

```bash
deploy/restaurar.sh backups/carina-20260101T032000Z.dump --confirmo
```

O serviço fica fora do ar durante a restauração. A cópia vai para um banco novo e só entra no lugar do
atual se tudo der certo; se falhar, o serviço volta como estava. O banco substituído fica guardado como
`carina_antes_<data>`. Quando não precisar mais dele:

```bash
docker compose exec postgres dropdb -U postgres carina_antes_AAAAMMDDHHMMSS
```

Ele guarda também os dados dos clientes finais apagados desde então: não o deixe para trás.

Os clientes finais apagados depois da cópia são apagados de novo nela, antes de ela entrar em uso.

Tudo o mais que aconteceu depois da cópia se perde. Uma ação executada depois dela pode voltar como
pendente: confira a lista de aprovações antes de liberar o uso.

**Em outro servidor:** clone o projeto, coloque o `producao.env` original e os dois arquivos do backup,
e rode o `restaurar.sh`. Aqui as exclusões feitas depois da cópia **não** são refeitas: peça aos clientes a
lista e repita. **Ensaie isso uma vez antes de ter clientes.**

## 6. Atualizar

Faça um backup, anote a versão atual e atualize:

```bash
deploy/backup.sh && git rev-parse HEAD
```

```bash
git pull --ff-only && docker compose up -d --build --wait
```

As migrações do banco rodam sozinhas. Há uma interrupção curta enquanto a API reinicia.

**Voltar de versão:** `git checkout <versão anotada>` e o mesmo `docker compose up`. As migrações não
voltam: se a atualização trouxe uma (`apps/api/prisma/migrations`) e a versão antiga não funcionar com
ela, restaure o backup feito antes da atualização, já na versão antiga.

## 7. Dia a dia

- **Está no ar?** Aponte um monitor externo para `https://SEU_DOMINIO/api/ready`.
- **Estado:** `docker compose ps`. O `migrate` aparece encerrado com código 0, o que é normal.
- **Logs:** `docker compose logs --tail 200 -f api worker`. Eles giram sozinhos (100 MB por serviço).
- **Disco:** `df -h`. Imagens antigas saem com `docker image prune`.
- **Trocar a senha do banco:** a do `producao.env` só vale na primeira subida. Troque no banco com
  `docker compose exec postgres psql -U postgres -c '\password carina_app'`, depois no arquivo (só letras
  e números) e aplique com `docker compose up -d --wait`.

**Nunca use `docker compose down -v`:** o `-v` apaga o banco.

### Problemas comuns

| Sintoma | Causa provável |
| --- | --- |
| `required variable … is missing` | falta um valor no `producao.env`, ou o `COMPOSE_ENV_FILES` não foi definido |
| Navegador acusa certificado inválido | o DNS ainda não aponta para o servidor, ou a porta 80 está fechada: `docker compose logs caddy` |
| `api` não fica saudável | variável inválida: `docker compose logs api` lista quais, sem os valores |
| 401 com uma chave certa | chave revogada ou cliente suspenso |
| Toda ordem recusada como `price_stale` | `MARKET_QUOTE_MAX_AGE_MS` menor que o atraso do plano da brapi |

## O que ainda falta

- **Ordens:** a execução na corretora é simulada.
- **Pagamento:** a fatura é calculada, mas não cobrada.
- **Um servidor só:** se ele cair, o serviço para. Não houve teste de carga.
- A troca de plano de um cliente ainda é feita direto no banco.

A lista completa está em
[DECISOES-E-GARANTIAS](DECISOES-E-GARANTIAS.md#limitações-conhecidas-e-próximos-passos).
