#!/usr/bin/env bash
# Backup diario comprimido de PostgreSQL (retiene los últimos 14 días).
# Ejemplo en crontab (sudo crontab -e):
#   0 4 * * * /opt/cinecast/deploy/backup-db.sh >> /var/log/cinecast-backup.log 2>&1
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/srv/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
# Cargar variables de deploy/.env
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

PG_USER="${POSTGRES_USER:-cinecast}"
PG_DB="${POSTGRES_DB:-cinecast}"
STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
OUT="$BACKUP_DIR/cinecast_${STAMP}.sql.gz"

cd "$SCRIPT_DIR"
docker compose exec -T postgres pg_dump -U "$PG_USER" -d "$PG_DB" --no-owner --no-acl | gzip -9 > "$OUT"
chmod 600 "$OUT"

find "$BACKUP_DIR" -name "cinecast_*.sql.gz" -type f -mtime +"$KEEP_DAYS" -delete
echo "[$(date -Is)] Backup OK: $OUT ($(du -h "$OUT" | cut -f1))"
