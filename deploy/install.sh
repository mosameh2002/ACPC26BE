#!/bin/sh
# Installs or updates the production deployment. Existing data and secrets are kept.
set -eu
cd "$(dirname "$0")/.."
umask 077

usage() {
  echo 'Usage:
  sh deploy/install.sh mc.example.com   Public HTTPS on this domain (needs free ports 80 and 443)
  sh deploy/install.sh --behind-proxy   Use the Nginx/Caddy already running on this server
  sh deploy/install.sh                  Update, using the choice saved in .env' >&2
  exit 1
}
stop() { printf 'Error: %s\n' "$1" >&2; exit 1; }
get_env() { sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '\r'; }
set_env() {
  sed "/^$1=/d" .env > .env.tmp
  printf '%s=%s\n' "$1" "$2" >> .env.tmp
  mv .env.tmp .env
}

[ "$#" -le 1 ] || usage
choice="${1:-}"
case "$choice" in
  ''|--behind-proxy) ;;
  -*|*[!A-Za-z0-9.-]*) usage ;;
esac

docker info > /dev/null 2>&1 || stop 'Docker is not running, or this user cannot use it. Try again with sudo.'
docker compose version > /dev/null 2>&1 || stop 'Docker Compose v2 is required.'

if [ ! -f .env ]; then
  [ -n "$choice" ] || usage
  if docker volume inspect acpc-movement_postgres-data > /dev/null 2>&1; then
    stop 'A database already exists but .env is missing. Put the original .env back; a new one would have the wrong database password.'
  fi
  docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/workspace" -w /workspace node:24-bookworm-slim node deploy/setup-env.mjs
fi
chmod 600 .env

if [ "$choice" = --behind-proxy ]; then
  set_env DOMAIN ''
  set_env TRUST_PROXY 1
elif [ -n "$choice" ]; then
  set_env DOMAIN "$choice"
fi
domain="$(get_env DOMAIN)"
port="$(get_env APP_PORT)"
port="${port:-8080}"

if [ -n "$domain" ]; then
  if command -v ss > /dev/null 2>&1 && [ -z "$(docker ps -q --filter label=com.docker.compose.project=acpc-movement --filter label=com.docker.compose.service=caddy)" ]; then
    if ss -ltnH | awk '{print $4}' | grep -qE ':(80|443)$'; then
      stop 'Port 80 or 443 is already in use. If this server has its own web server, run: sh deploy/install.sh --behind-proxy'
    fi
  fi
  docker compose -f compose.yaml -f compose.https.yaml up -d --build --wait
else
  [ "$(get_env TRUST_PROXY)" = 1 ] || usage
  docker compose up -d --build --wait
fi

echo
echo 'Movement Control is running, and its database is healthy.'
if [ -n "$domain" ]; then
  echo "Website: https://$domain"
  if command -v curl > /dev/null 2>&1; then
    if curl --silent --fail --output /dev/null --retry 10 --retry-delay 3 --retry-all-errors --max-time 10 "https://$domain/api/health"; then
      echo 'HTTPS: working'
    else
      echo "HTTPS: not ready yet. Check that $domain points to this server and that ports 80 and 443 are open, then run: docker compose -f compose.yaml -f compose.https.yaml logs caddy"
    fi
  fi
else
  echo "Point your HTTPS reverse proxy to http://127.0.0.1:$port and pass the X-Forwarded-For header."
fi
echo 'First admin code: run  grep INITIAL_ADMIN_PASSCODE .env'
echo 'Back up now:      run  sh deploy/backup.sh'
