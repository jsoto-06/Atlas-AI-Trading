#!/usr/bin/env bash
# Copia de seguridad diaria de PostgreSQL (contenedor atlas_postgres) con retención.
# Uso: scripts/backup-db.sh [directorio_destino] [dias_retencion]
# Pensado para cron, p. ej.:  17 3 * * * /home/jony/apps/Atlas-AI-Trading/scripts/backup-db.sh >> /home/jony/backups/backup.log 2>&1
set -euo pipefail

DEST="${1:-$HOME/backups}"
KEEP_DAYS="${2:-14}"
CONTAINER="${ATLAS_DB_CONTAINER:-atlas_postgres}"
DB_USER="${ATLAS_DB_USER:-atlas_user}"
DB_NAME="${ATLAS_DB_NAME:-atlas_trading}"

# docker con sudo sólo si el usuario no tiene acceso directo al socket
DOCKER=(docker)
if ! docker info >/dev/null 2>&1; then DOCKER=(sudo -n docker); fi

mkdir -p "$DEST"
umask 077
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$DEST/atlas_trading_daily_$TS.sql.gz"
TMP="$OUT.partial"

# pg_dump dentro del contenedor (autenticación local por socket, sin contraseña en la línea de comandos)
"${DOCKER[@]}" exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" | gzip -9 > "$TMP"

# Validación mínima: el volcado no debe estar vacío y debe contener la tabla de trades
if [ "$(gzip -dc "$TMP" | grep -c '^COPY public.trades ')" -lt 1 ]; then
  echo "$(date -u +%FT%TZ) ERROR: volcado incompleto, se descarta $TMP" >&2
  rm -f "$TMP"
  exit 1
fi
mv "$TMP" "$OUT"
echo "$(date -u +%FT%TZ) OK $OUT ($(du -h "$OUT" | cut -f1))"

# Retención: sólo copias diarias automáticas (las manuales no se tocan)
find "$DEST" -maxdepth 1 -name 'atlas_trading_daily_*.sql.gz' -mtime +"$KEEP_DAYS" -print -delete
