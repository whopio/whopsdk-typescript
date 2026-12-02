#!/usr/bin/env bash
# whopsdk-typescript's CI: .github/workflows/ci.yml runs it, publish-main.yml runs it before it packs
# a release, and whop-monorepo's SDK pipeline runs it over every build it delivers.
set -euo pipefail
cd "$(dirname "$0")/.."

pnpm install --frozen-lockfile
pnpm build
pnpm test
