#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p backups
filename="backups/acpc-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
temporary="$filename.tmp"
trap 'rm -f "$temporary"' EXIT HUP INT TERM
docker compose exec -T db pg_dump -U postgres -d acpc --format=custom > "$temporary"
test -s "$temporary"
mv "$temporary" "$filename"
printf 'Backup saved: %s\n' "$filename"
