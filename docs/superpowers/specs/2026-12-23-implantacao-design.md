# Design: implantação em produção

Data: 2026-12-23. Aprovado em 2026-12-23. Origem: com a migração para TypeScript concluída, falta o
caminho para atender um cliente de verdade.

## 1. Intenção

Uma pessoa com um servidor Linux alugado e um domínio coloca o CARINA no ar com HTTPS, cadastra o
primeiro cliente e sabe atualizar, voltar de versão e recuperar o banco.

## 2. Situação de hoje

- Só o seed de demo cria tenant e chave; suspender e revogar exigem SQL manual.
- O `docker-compose.yml` é da demo: senhas padrão, chaves públicas, sem HTTPS nem backup.
- O nginx do web recusa corpo acima de 1 MB (padrão dele); a API aceita importação de até 10 MB.

## 3. Abordagens

| Opção | Troca |
| --- | --- |
| **Um servidor com Docker Compose (escolhida)** | Barato e igual ao que o CI testa; se o servidor cai, o serviço para |
| Nuvem gerenciada | Backup e redundância prontos; mais cara e complexa para os primeiros clientes |

As imagens são as mesmas, então a troca continua possível.

## 4. Escopo

1. **`docker-compose.prod.yml`**, projeto `carina-prod`: Caddy (HTTPS automático) → web → api; worker,
   migrate, postgres e redis. Só o Caddy publica portas (80 e 443). Sem seed. Segredo ou modo ausente
   impede a subida. Postgres e Redis numa rede interna, sem saída para a internet. A credencial do
   migrator só vai para `migrate` e `admin`. Logs com rotação.
2. **Administração** (`node dist/admin/admin.js`, serviço `admin`): `tenant:create`, `tenant:list`,
   `tenant:suspend`, `tenant:resume`, `key:create`, `key:list`, `key:revoke`. Saída em JSON. A chave em
   texto aparece uma vez, no stdout de `key:create`; o banco guarda só o sha256.
3. **Backup e restauração** (`deploy/backup.sh`, `deploy/restaurar.sh`). A restauração vai para um
   banco novo e só então troca os nomes, e exige o sha256 da cópia: uma cópia ruim nunca destrói o banco atual.
4. **nginx**: `client_max_body_size 11m` em `/api/`.
5. **`docs/IMPLANTACAO.md`**.
6. **CI**: job `compose-prod` com `CARINA_DOMAIN=localhost` (certificado da CA interna do Caddy).

Fora: alta disponibilidade, cópia do backup para fora do servidor (só documentada), troca de plano por
comando, API administrativa em HTTP, exclusão de dados de cliente final (LGPD, trabalho seguinte),
corretora e pagamento reais.

Anti-objetivos: subir em produção com um segredo público; segredo em log; restauração que perde o
banco atual.

## 5. Decisões

- **Comando, não rota HTTP.** Uma rota administrativa atravessaria tenants e exigiria uma credencial
  nova exposta na internet. O comando usa o acesso que o operador já tem ao servidor.
- **Nome de tenant repetido é recusado** pelo `tenant:create` (sem diferenciar maiúsculas): rodar duas
  vezes por engano não cria duas cobranças.
- **Escopos explícitos** no `key:create`, sem padrão.
- **`producao.env`** guarda os segredos: o nome já é coberto por `.gitignore` e `.dockerignore`.
  `deploy/gerar-env.sh` o cria com segredos aleatórios e recusa sobrescrever.
- **Variáveis opcionais** passam para o contêiner só se definidas. Um teste compara a lista do compose
  com o `EnvSchema`, para uma variável nova não ficar de fora.
- **Ticket do WebSocket** mascarado nos logs do Caddy.
