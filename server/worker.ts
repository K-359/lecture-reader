/**
 * 公開用: Cloudflare Workers の入口（npm run deploy）。
 *
 * 画面（dist/ の HTML・JS など）は Cloudflare が静的ファイルとしてそのまま配り、/api/ だけがここに来る（wrangler.jsonc）。
 * VOICEVOX は手元の PC でしか動かないので、公開版では使えない（呼ばれても「つながりません」を返す）。
 *
 * 利用者を絞るのは Cloudflare Access（ダッシュボードで設定する）。Access を通っていないリクエストは、
 * API キーを使う処理に進ませずに断る。Access の設定を忘れても、API の料金を他人に使われないようにするため。
 */
import { Hono } from 'hono'
import { app } from './app.ts'

/** Cloudflare Access を通ったリクエストだけ、実行時の情報に access が入る */
type AccessContext = { access?: { aud: string } }

const worker = new Hono()

worker.use('/api/*', async (c, next) => {
  const host = new URL(c.req.url).hostname
  // 手元の wrangler dev では Access を通らないので確かめない
  const local = host === 'localhost' || host === '127.0.0.1'
  if (!local && !(c.executionCtx as unknown as AccessContext).access) {
    return c.json({ error: 'ログインしていません。ページを開き直してください。' }, 403)
  }
  await next()
})

worker.route('/', app)

export default worker
