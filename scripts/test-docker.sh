#!/usr/bin/env bash
#
# Starts MySQL 8.4 in Docker, seeds a test database, runs the live suite and
# removes the container and its volume.
#
#   npm run test:docker
#
set -euo pipefail
cd "$(dirname "$0")/.."

STORE="${TMPDIR:-/tmp}/mcp-mysql-live-store.json"
rm -f "$STORE"

docker compose up -d --wait
trap 'docker compose down -v --remove-orphans' EXIT

MYSQL_HOST=127.0.0.1 \
MYSQL_PORT=3307 \
MYSQL_USER=mcp \
MYSQL_PASSWORD=mcp-test-pass \
MYSQL_DATABASE=mcp_test \
MYSQL_SSL=false \
MCP_MYSQL_STORE="$STORE" \
MCP_MYSQL_LANG=en \
MCP_MYSQL_NO_BROWSER=1 \
MYSQL_PROMPT_ON_START=false \
npm run test:live
