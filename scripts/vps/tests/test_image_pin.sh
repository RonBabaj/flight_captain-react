#!/usr/bin/env bash
# Guard: pull-main must never pin Fly-Fix images to :latest.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
PM="$ROOT/scripts/vps/pull-main.sh"
COMPOSE="$ROOT/docker-compose.yml"
ENSURE="$ROOT/scripts/vps/ensure-flight-stack.sh"
SHIP_WF=""
for f in "$ROOT/.github/workflows/"*.yml; do
  if grep -q 'Ship to VPS' "$f" 2>/dev/null; then
    SHIP_WF="$f"
    break
  fi
done

fail() { echo "FAIL: $*" >&2; exit 1; }

[[ -n "$SHIP_WF" ]] || fail "missing Ship to VPS workflow"
grep -q 'default_images_from_sha latest' "$PM" && fail "pull-main still calls default_images_from_sha latest"
grep -q 'refusing to pin Fly-Fix images to :latest' "$PM" || fail "missing :latest refusal"
grep -q 'persist_image_pins' "$PM" || fail "pull-main does not persist SHA pins"
grep -q 'sha_image "$service" "$sha"' "$PM" || fail "pin_image_var does not always rewrite to the git SHA"
grep -Eq 'image: \$\{FLYFIX_FRONTEND_IMAGE:-ghcr.io/.*:latest\}' "$COMPOSE" && fail "compose still defaults frontend to GHCR :latest"
grep -Eq 'image: \$\{FLYFIX_API_IMAGE:-ghcr.io/.*:latest\}' "$COMPOSE" && fail "compose still defaults api to GHCR :latest"
grep -Eq 'image: \$\{FLYFIX_SCRAPER_IMAGE:-ghcr.io/.*:latest\}' "$COMPOSE" && fail "compose still defaults scraper to GHCR :latest"
grep -q 'flyfix-frontend:local' "$COMPOSE" || fail "compose frontend fallback is not *:local"
grep -q '*:latest) export FLYFIX_FRONTEND_IMAGE' "$ENSURE" || fail "ensure-flight-stack does not rewrite :latest frontend pin"
grep -q 'EXPECT_SHA or latest' "$SHIP_WF" && fail "ship confirm still accepts :latest"

echo "ok: Fly-Fix image pin guards"
