#!/usr/bin/env bash
# Cópia do banco de produção. Uso: deploy/backup.sh [pasta]   (padrão: backups/)
# Grava carina-<data>.dump e o .dump.sha256 dele, que o restaurar.sh exige: copie sempre os dois.
# Com o serviço no ar. Apaga da pasta as cópias com mais de BACKUP_DIAS dias (padrão 14).
# A cópia tem dados de clientes: guarde-a cifrada e também fora deste servidor (docs/IMPLANTACAO.md).
set -euo pipefail
cd "$(dirname "$0")/.."

pasta="${1:-backups}"
dias="${BACKUP_DIAS:-14}"
[[ "$dias" =~ ^[0-9]+$ ]] || { echo "BACKUP_DIAS precisa ser um número de dias" >&2; exit 1; }
compose=(docker compose -f docker-compose.prod.yml --env-file producao.env)

umask 077
mkdir -p "$pasta"
arquivo="$pasta/carina-$(date -u +%Y%m%dT%H%M%SZ).dump"
[ ! -e "$arquivo" ] || { echo "já existe: $arquivo" >&2; exit 1; }
# O nome definitivo só aparece depois de a cópia terminar e ser lida de volta.
trap 'rm -f "$arquivo.parcial"' EXIT
"${compose[@]}" exec -T postgres pg_dump -U postgres -d carina -Fc >"$arquivo.parcial"
"${compose[@]}" exec -T postgres pg_restore --list <"$arquivo.parcial" >/dev/null
soma="$(sha256sum <"$arquivo.parcial")"
echo "${soma%% *}" >"$arquivo.sha256"
mv "$arquivo.parcial" "$arquivo"
find "$pasta" -maxdepth 1 -type f \( -name 'carina-*.dump' -o -name 'carina-*.dump.sha256' \) \
  -mtime "+$dias" -delete
echo "$arquivo"
