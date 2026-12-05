#!/usr/bin/env bash
# whopsdk-typescript's CI: .github/workflows/ci.yml runs it, publish-main.yml runs it before it packs
# a release, and whop-monorepo's SDK pipeline runs it over every build it delivers.
set -euo pipefail
cd "$(dirname "$0")/.."

# corepack fetches pnpm itself on this first pnpm call, and prints nothing while it does.
echo "scripts/ci.sh: installing pnpm and the dependencies at $(date -u +%T)"
pnpm install --frozen-lockfile
echo "scripts/ci.sh: installed the dependencies at $(date -u +%T)"
pnpm build
pnpm test
