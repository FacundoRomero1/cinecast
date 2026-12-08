#!/usr/bin/env bash
# Migra todas tus cuentas, perfiles, dispositivos y pagos desde Neon hacia el PostgreSQL local del VPS/Pi.
# Uso:
#   NEON_URL="postgresql://usuario:clave@ep-xxxx.neon.tech/neondb?sslmode=require" bash deploy/migrate-from-neon.sh
set -euo pipefail

if [[ -z "${NEON_URL:-}" ]]; then
  echo "Falta NEON_URL. Ejemplo:"
  echo '  NEON_URL="postgresql://usuario:clave@ep-xxxx.neon.tech/neondb?sslmode=require" bash deploy/migrate-from-neon.sh'
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

PG_USER="${POSTGRES_USER:-cinecast}"
PG_DB="${POSTGRES_DB:-cinecast}"
TMP_DUMP="/tmp/neon_export_$(date +%s).sql"
trap 'rm -f "$TMP_DUMP"' EXIT

cd "$SCRIPT_DIR"
echo "==> 1/3 Exportando base desde Neon..."
docker compose exec -T postgres pg_dump "$NEON_URL" --clean --if-exists --no-owner --no-acl > "$TMP_DUMP"

echo "==> 2/3 Restaurando en PostgreSQL local..."
docker compose stop license-server || true
docker compose exec -T postgres psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 < "$TMP_DUMP"

echo "==> 3/3 Reiniciando license-server..."
docker compose up -d license-server
echo "Migración completada con éxito. Verificá tus cuentas en http://${TAILSCALE_IP:-127.0.0.1}:4000/admin/"
