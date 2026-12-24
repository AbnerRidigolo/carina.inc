#!/usr/bin/env bash
# Restaura uma cópia feita por deploy/backup.sh. Uso: deploy/restaurar.sh <arquivo.dump> --confirmo
#
# A cópia é restaurada num banco NOVO; só depois de dar certo os nomes são trocados. O banco que estava
# em uso não é apagado: fica como carina_antes_<data>. Se algo falhar, o serviço volta com ele.
set -euo pipefail
cd "$(dirname "$0")/.."

arquivo="${1:-}"
if [ ! -f "$arquivo" ] || [ "${2:-}" != "--confirmo" ]; then
  echo "Uso: deploy/restaurar.sh <arquivo.dump> --confirmo" >&2
  echo "O serviço fica fora do ar durante a restauração." >&2
  exit 1
fi
# O pg_restore não acusa uma cópia cortada perto do fim: restauraria sem os últimos dados.
soma="$(sha256sum <"$arquivo")"
if [ ! -f "$arquivo.sha256" ] || [ "${soma%% *}" != "$(tr -d '[:space:]' <"$arquivo.sha256")" ]; then
  echo "Cópia incompleta ou alterada: $arquivo não confere com $arquivo.sha256. Nada foi mudado." >&2
  exit 1
fi
compose=(docker compose -f docker-compose.prod.yml --env-file producao.env)
psql() { "${compose[@]}" exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
antes="carina_antes_$(date -u +%Y%m%d%H%M%S)"

"${compose[@]}" up -d --wait postgres
"${compose[@]}" exec -T postgres pg_restore --list <"$arquivo" >/dev/null

parado=""
ao_sair() {
  local codigo=$?
  if [ "$codigo" -ne 0 ] && [ -n "$parado" ]; then
    echo "A restauração falhou; o banco anterior continua em uso. Religando o serviço." >&2
    "${compose[@]}" up -d || true
  fi
  exit "$codigo"
}
trap ao_sair EXIT
parado=sim
"${compose[@]}" stop api worker

psql -d postgres -c 'DROP DATABASE IF EXISTS carina_restauracao WITH (FORCE)'
psql -d postgres -c 'CREATE DATABASE carina_restauracao OWNER carina_migrator TEMPLATE template0'
"${compose[@]}" exec -T postgres \
  pg_restore -U postgres -d carina_restauracao --exit-on-error <"$arquivo"
# Uma cópia sem o histórico de migrações não é do CARINA.
psql -d carina_restauracao -c 'SELECT count(*) FROM _prisma_migrations' >/dev/null

# Troca numa transação só: ou os dois nomes mudam, ou nenhum.
psql -d postgres <<SQL
-- No SELECT, não no WHERE: ali o Postgres poderia avaliá-la antes do filtro e derrubar esta conexão.
SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = 'carina';
BEGIN;
ALTER DATABASE carina RENAME TO $antes;
ALTER DATABASE carina_restauracao RENAME TO carina;
COMMIT;
SQL
echo "Banco restaurado. O anterior ficou guardado como $antes."
parado=""
# Aplica as migrações que faltarem na cópia e religa tudo.
"${compose[@]}" up -d --wait
