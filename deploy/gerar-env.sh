#!/usr/bin/env bash
# Cria o producao.env a partir do exemplo, com segredos aleatórios. Uso: deploy/gerar-env.sh <domínio>
# Nunca sobrescreve um arquivo existente: trocar as senhas ali não as troca no banco.
set -euo pipefail
cd "$(dirname "$0")/.."

dominio="${1:-}"
if ! [[ "$dominio" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then
  echo "Uso: deploy/gerar-env.sh <domínio>, sem https:// (ex.: carina.suaempresa.com.br)" >&2
  exit 1
fi
if [ -e producao.env ]; then
  echo "producao.env já existe; nada foi alterado." >&2
  exit 1
fi

umask 077
# openssl fora do pipe do sed: se ele faltar, o script para antes de gravar.
pg="$(openssl rand -hex 32)"
migrator="$(openssl rand -hex 32)"
app="$(openssl rand -hex 32)"
cifra="$(openssl rand -base64 32)"
trap 'rm -f producao.env.parcial' EXIT
sed -e "s|^CARINA_DOMAIN=$|CARINA_DOMAIN=$dominio|" \
  -e "s|^POSTGRES_PASSWORD=$|POSTGRES_PASSWORD=$pg|" \
  -e "s|^CARINA_MIGRATOR_PASSWORD=$|CARINA_MIGRATOR_PASSWORD=$migrator|" \
  -e "s|^CARINA_APP_PASSWORD=$|CARINA_APP_PASSWORD=$app|" \
  -e "s|^NOTIFICATIONS_ENCRYPTION_KEY=$|NOTIFICATIONS_ENCRYPTION_KEY=$cifra|" \
  producao.env.example >producao.env.parcial
mv -n producao.env.parcial producao.env
echo "producao.env criado. Guarde uma cópia num cofre de senhas e revise os modos (LLM_MODE etc.)."
