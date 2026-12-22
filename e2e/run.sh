#!/bin/sh
# ブラウザのテストを 1 つずつ動かす（ほかで動いていれば、終わるまで待つ）
cd "$(dirname "$0")/.." || exit 1
exec /usr/bin/lockf -k "${TMPDIR:-/tmp}/lecture-reader-e2e.lock" npx playwright test --config e2e/playwright.config.ts "$@"
