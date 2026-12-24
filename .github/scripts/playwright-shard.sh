#!/usr/bin/env bash
# Run only on a fresh Linux runner. No repository secrets or external account.
set -euo pipefail

# Playwright assigns whole files to shards. Only the shard containing
# gitea-live needs a server, even when adding tests changes that assignment.
tests=(npx playwright test --workers=3 --shard="$1")
"${tests[@]}" --list --reporter=list > "$RUNNER_TEMP/playwright-tests.txt"
if ! grep -Fq 'gitea-live.spec.ts:' "$RUNNER_TEMP/playwright-tests.txt"; then
  exec "${tests[@]}"
fi

scratch=$(mktemp -d "${RUNNER_TEMP:?}/gitea-e2e.XXXXXXXX")
binary="$scratch/gitea"
curl --fail --silent --show-error --location --retry 2 --max-time 60 -o "$binary" \
  https://github.com/go-gitea/gitea/releases/download/v28.5.0/gitea-28.5.0-linux-amd64
echo "0f42727ad4b1ead8183b4dc73e6c5163a8c95ecb4317e766e6548cd81dc2c78b  $binary" | sha256sum --check
chmod 700 "$binary"
export STRIDETERM_TEST_GITEA_URL=http://127.0.0.1:3300
cat > "$scratch/app.ini" <<INI
RUN_MODE = prod
[database]
DB_TYPE = sqlite3
PATH = $scratch/gitea.db
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = 3300
ROOT_URL = $STRIDETERM_TEST_GITEA_URL/
DISABLE_SSH = true
[security]
INSTALL_LOCK = true
[service]
DISABLE_REGISTRATION = true
[log]
MODE = console
LEVEL = Warn
INI
gitea=("$binary" --work-path "$scratch" --config "$scratch/app.ini")
"${gitea[@]}" web > "$scratch/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
for i in {1..60}; do
  if curl -fs --max-time 2 "$STRIDETERM_TEST_GITEA_URL/api/v1/version" >/dev/null; then break; fi
  if ! kill -0 "$server" || [[ $i == 60 ]]; then tail -20 "$scratch/server.log"; exit 1; fi
  sleep 1
done
"${gitea[@]}" admin user create --username e2e-author --email author@example.invalid --random-password --must-change-password=false >/dev/null
token=$("${gitea[@]}" admin user generate-access-token --username e2e-author --token-name browser --scopes all --raw)
test -n "$token"
echo "::add-mask::$token"
STRIDETERM_TEST_GITEA_AUTHOR_TOKEN="$token" "${tests[@]}"
