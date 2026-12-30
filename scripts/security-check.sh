#!/usr/bin/env bash
# 週に 1 度のセキュリティの点検で見るものを、まとめて出す（README の「週に 1 度のセキュリティの点検」）。
#   bash scripts/security-check.sh    （gh のログインが要る。1 分ほど）
# 読み取りだけで、何も直さない。AI と声の API は呼ばない（料金はかからない）。
# 鍵の値・講義資料の文は出さない。1 つの項目が読めなくても、ほかの項目は続ける。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
APP="${APP_URL:-https://lecture-reader.lecture-reader.workers.dev}"

section() { printf '\n== %s\n' "$1"; }
failed() { echo "(読めませんでした: $1)"; }
none_or() { if [[ -z "$1" ]]; then echo "なし"; else echo "$1"; fi; }

section "Dependabot の開いているアラート（重さ・部品・本番用か開発用か・直った版）"
if out="$(gh api --paginate 'repos/{owner}/{repo}/dependabot/alerts?state=open&per_page=100' \
  --jq '.[] | [.security_advisory.severity, .dependency.package.name, .dependency.scope, (.security_vulnerability.first_patched_version.identifier // "直った版なし"), .security_advisory.ghsa_id] | @tsv' 2>/dev/null)"; then
  none_or "$out"
else
  failed "gh auth status と、リポジトリの Dependabot の設定を確かめる"
fi

section "シークレットスキャンの開いているアラート（数）"
gh api 'repos/{owner}/{repo}/secret-scanning/alerts?state=open&per_page=100' --jq length 2>/dev/null || failed "リポジトリの設定を確かめる"

section "npm audit（全部 / 本番用だけ）"
for scope in all prod; do
  args=()
  [[ $scope == prod ]] && args=(--omit=dev)
  # 穴があると 0 以外で終わるので、終わり方は見ずに JSON だけを読む。bash 3.2 は空の配列をそのまま展開すると止まる
  { npm audit ${args[@]+"${args[@]}"} --json 2>/dev/null || true; } | python3 -I -c '
import json, sys
d = json.load(sys.stdin)
n = d["metadata"]["vulnerabilities"]
print(sys.argv[1], {k: v for k, v in n.items() if v} or "なし")
for name, v in sorted(d.get("vulnerabilities", {}).items()):
    print("  ", v["severity"], name, "直せる" if v.get("fixAvailable") else "直った版なし")
' "$scope" 2>/dev/null || failed "npm audit"
done

section "npm outdated（部品 / 今の版 / 範囲の中の最新 / 最新）"
npm outdated 2>/dev/null | awk 'NR > 1 { print "  " $1, $2, $3, $4 }'
true

section "鍵らしい文字列（場所だけ。手元のファイル・公開用のファイル・git の履歴）"
KEYS='sk-ant-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|(ANTHROPIC_API_KEY|AZURE_SPEECH_KEY|GOOGLE_TTS_API_KEY)["'"'"']?[ ]*[=:][ ]*["'"'"']?[A-Za-z0-9_-]{20,}'
none_or "$( {
  git grep -lIE --untracked -e "$KEYS" -- 2>/dev/null
  [[ -d dist ]] && grep -rlE "$KEYS" dist 2>/dev/null
  git log --all --format='履歴 %h' -G"$KEYS" --extended-regexp -- 2>/dev/null
} | sort -u)"

section "git に入ってはいけないファイル（今と履歴）"
none_or "$(git log --all --name-only --format= -- | sort -u | grep -E '^samples/private/|(^|/)\.env($|\.)|(^|/)\.dev\.vars|\.(pem|key|p12|pfx)$' | grep -vx '\.env\.example')"

section "講義資料と重なる文（場所と長さだけ）"
node scripts/check-private-text.mjs || failed "scripts/check-private-text.mjs"

section "守りのテスト（e2e/server.test.ts）"
npx tsx --test --test-force-exit --test-reporter=tap e2e/server.test.ts 2>/dev/null | grep -E '^not ok|^# (pass|fail)' || failed "テストが動きませんでした"

section "公開版: ログインしていない人を、ログイン画面へ送るか（$APP）"
ask() { # 名前 期待する番号 curl の引数…
  local name="$1" want="$2" got to
  shift 2
  read -r got to < <(curl -s -o /dev/null -m 15 -w '%{http_code} %{redirect_url}\n' "$@")
  if [[ "$got" == "$want" && "$to" == https://*.cloudflareaccess.com/* ]]; then echo "  ok   $name"; else echo "  NG   $name（${got:-返事なし}）"; fi
}
ask "画面" 302 "$APP/"
ask "Service Worker" 302 "$APP/sw.js"
ask "API" 302 "$APP/api/health"
ask "API（質問）" 302 -X POST -H 'Content-Type: application/json' -d '{}' "$APP/api/ask"
ask "API（偽のログインの証明）" 302 -H 'Cf-Access-Jwt-Assertion: eyJhbGciOiJub25lIn0.eyJhdWQiOiJ4In0.' "$APP/api/health"

section "この画面では調べられないもの（README の手順で、人が見る）"
echo "Cloudflare Access の入れる人・Anthropic の月の上限・Google の API キーの制限"
