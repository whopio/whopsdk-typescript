#!/usr/bin/env bash
# whopsdk-typescript's release build: publish-main.yml's build job runs it with VERSION, after which the
# npm job publishes the package it packs into dist-pack/.
set -euo pipefail
cd "$(dirname "$0")/.."

corepack enable
CI=true bash scripts/ci.sh

mkdir -p dist-pack
npm pack --pack-destination dist-pack
ls -l dist-pack

(
  tarball=$(ls "$PWD"/dist-pack/*.tgz)
  mkdir -p /tmp/smoke
  cd /tmp/smoke
  npm init -y >/dev/null
  npm install --no-audit --no-fund --ignore-scripts "$tarball"
  installed=$(node -p 'require("./node_modules/@whop/sdk/package.json").version')
  if [ "$installed" != "$VERSION" ]; then
    echo "::error::the package is $installed, expected $VERSION"
    exit 1
  fi
  node -e 'const { WhopClient } = require("@whop/sdk"); require("@whop/sdk/helpers"); new WhopClient({ token: "smoke-test" });'
  node --input-type=module -e 'import { WhopClient } from "@whop/sdk"; await import("@whop/sdk/helpers"); new WhopClient({ token: "smoke-test" });'
  echo "@whop/sdk $installed requires, imports and constructs"
)
