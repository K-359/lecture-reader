/**
 * .env から公開版に要るキーだけを取り出して、Cloudflare の「シークレット」に登録する（npm run deploy:secrets）。
 * 値は画面に出さない。一時ファイルは登録が終わったら消す。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse } from 'dotenv'

const KEYS = ['ANTHROPIC_API_KEY', 'AZURE_SPEECH_KEY', 'AZURE_SPEECH_REGION', 'GOOGLE_TTS_API_KEY', 'READER_MODEL', 'READER_EFFORT', 'READER_THINKING', 'ASK_MODEL']
const REQUIRED = ['ANTHROPIC_API_KEY', 'AZURE_SPEECH_KEY', 'AZURE_SPEECH_REGION']

const env = parse(readFileSync('.env'))
const missing = REQUIRED.filter((k) => !env[k])
if (missing.length > 0) {
  console.error(`.env に次の値がありません: ${missing.join(', ')}`)
  process.exit(1)
}
const secrets = Object.fromEntries(KEYS.filter((k) => env[k]).map((k) => [k, env[k]]))

const dir = mkdtempSync(path.join(tmpdir(), 'lecture-reader-'))
const file = path.join(dir, 'secrets.json')
try {
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 })
  console.log(`登録するもの: ${Object.keys(secrets).join(', ')}`)
  execFileSync('npx', ['wrangler', 'secret', 'bulk', file], { stdio: 'inherit' })
} finally {
  rmSync(dir, { recursive: true, force: true })
}
