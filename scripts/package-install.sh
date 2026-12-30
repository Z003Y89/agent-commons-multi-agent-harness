#!/bin/sh
# Run inside a fresh, checksum-verified extracted bundle as an ordinary user. No system package changes.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
[ "$(id -u)" != 0 ] || { echo 'do not install as root' >&2; exit 64; }
[ ! -e "$ROOT/node_modules" ] || { echo 'fresh release directory required' >&2; exit 64; }
node --input-type=module -e 'import {pathToFileURL} from "node:url";const {requireRuntime}=await import(pathToFileURL(process.argv[1]).href);requireRuntime()' "$ROOT/deploy/config.mjs"
cd "$ROOT"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node --experimental-strip-types --input-type=module -e "import {createApi} from './src/core/server.ts';if(typeof createApi!=='function')process.exit(1)"
./deploy/agent-commons client --help >/dev/null
printf '%s\n' 'installed core and CLI dependency closure; run deploy/agent-commons migrate and start after dedicated database setup'
