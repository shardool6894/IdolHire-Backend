#!/usr/bin/env bash
# Creates judge0.conf with fresh random secrets, then prints the two lines the API needs.
set -euo pipefail
cd "$(dirname "$0")"
[ -f judge0.conf ] && { echo "judge0.conf already exists; delete it first to regenerate." >&2; exit 1; }
rand() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 40; }
TOKEN=$(rand)
sed -e "s/^AUTHN_TOKEN=.*/AUTHN_TOKEN=$TOKEN/" \
    -e "s/^REDIS_PASSWORD=.*/REDIS_PASSWORD=$(rand)/" \
    -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(rand)/" \
    judge0.conf.example > judge0.conf
chmod 600 judge0.conf
echo "Created judge0.conf. Now run:  docker compose up -d"
echo
echo "Put these in the API's .env:"
echo "JUDGE0_URL=http://<this-host-private-ip>:2358"
echo "JUDGE0_AUTH_TOKEN=$TOKEN"
