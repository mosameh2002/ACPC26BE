#!/bin/sh
set -eu
if [ "${CONFIRM_RESTORE:-}" != acpc ] || [ "$#" != 1 ] || [ ! -f "$1" ]; then
  echo 'Restore replaces the database. Usage: CONFIRM_RESTORE=acpc sh deploy/restore.sh /absolute/path/to/backup.dump' >&2
  exit 1
fi
backup="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
cd "$(dirname "$0")/.."
# Validate the archive before stopping the application.
docker compose exec -T db pg_restore --list < "$backup" > /dev/null
docker compose stop app
docker compose exec -T db pg_restore -U postgres -d acpc --role=acpc --clean --if-exists --no-owner --single-transaction < "$backup"
docker compose start app
echo 'Database restored. Users will need to sign in again. Check /api/health.'
