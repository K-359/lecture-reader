/**
 * 公開用: Cloudflare Workers の入口（npm run deploy）。
 *
 * 画面（dist/ の HTML・JS など）は Cloudflare が静的ファイルとしてそのまま配り、/api/ だけがここに来る（wrangler.jsonc）。
 * VOICEVOX・AivisSpeech は手元の PC でしか動かないので、公開版では使えない（呼ばれても「つながりません」を返す）。
 *
 * 利用者を絞るのは Cloudflare Access（ダッシュボードで設定する）。Access を通ったリクエストには、
 * ログインした証明（Cf-Access-Jwt-Assertion ヘッダーの JWT）が付いてくる。ここでその署名・発行元・宛先を確かめ、
 * 確かめられないリクエストは API キーを使う処理に進ませずに断る。Access の設定を忘れても、API の料金を他人に使われないようにするため。
 */
import { Hono } from 'hono'
import { createRemoteJWKSet, errors, jwtVerify } from 'jose'
import { app } from './app.ts'

/** 回数の上限（wrangler.jsonc の ratelimits） */
type Limiter = { limit: (o: { key: string }) => Promise<{ success: boolean }> }
type Env = { Bindings: { AI_LIMIT?: Limiter; VOICE_LIMIT?: Limiter }; Variables: { user: string } }

const worker = new Hono<Env>()

/** Access の公開鍵の一覧。一度取ったら同じ Worker の中で使い回す（jose が期限を見て取り直す） */
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null

/** 証明そのものが正しくない（期限切れ・署名や宛先の違いなど）か。公開鍵を取れなかったときは false */
const isBadToken = (e: unknown) =>
  e instanceof errors.JOSEError && e.code !== 'ERR_JOSE_GENERIC' && e.code !== 'ERR_JWKS_TIMEOUT' && e.code !== 'ERR_JWKS_INVALID'

worker.use('/api/*', async (c, next) => {
  const host = new URL(c.req.url).hostname
  // 手元の wrangler dev では Access を通らないので確かめない
  if (host === 'localhost' || host === '127.0.0.1') return next()

  // wrangler.jsonc の vars。チームのドメイン（https://<チーム名>.cloudflareaccess.com）と、Access アプリの AUD タグ
  const team = process.env.ACCESS_TEAM_DOMAIN
  const aud = process.env.ACCESS_AUD
  if (!team || !aud) {
    console.error('[access] ACCESS_TEAM_DOMAIN と ACCESS_AUD が設定されていません')
    return c.json({ error: 'ログインの設定ができていません。' }, 503)
  }
  const token = c.req.header('Cf-Access-Jwt-Assertion')
  if (!token) return c.json({ error: 'ログインしていません。ページを開き直してください。' }, 403)
  try {
    jwks ??= createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`))
    const { payload } = await jwtVerify(token, jwks, { issuer: team, audience: aud })
    c.set('user', payload.sub ?? '')
  } catch (e) {
    console.warn('[access] ログインの証明を確かめられませんでした:', e instanceof Error ? e.message : e)
    // 公開鍵を取りに行けなかっただけなら、ログインが切れたとは言わない（通さないのは同じ）
    if (!isBadToken(e)) return c.json({ error: '通信がうまくいきませんでした。少し待って、もう一度試してください。' }, 503)
    return c.json({ error: 'ログインの期限が切れました。ページを開き直してください。' }, 403)
  }
  await next()
})

/**
 * 同じ人が短い間に呼べる回数を絞る（ログインを盗まれたり、画面の不具合で頼み続けたりしたときに、料金がふくらみ続けないように）。
 * ふつうに使う回数よりずっと多くしてある。数えるのに失敗したときは、読めなくなるほうが困るので通す
 */
worker.use('/api/*', async (c, next) => {
  const voice = c.req.path === '/api/tts' || c.req.path === '/api/stt'
  const limiter = voice ? c.env?.VOICE_LIMIT : c.env?.AI_LIMIT
  if (c.req.method === 'POST' && limiter) {
    const { success } = await limiter.limit({ key: c.get('user') || 'local' }).catch((e: unknown) => {
      console.error('[limit] 回数を数えられませんでした:', e instanceof Error ? e.message : e)
      return { success: true }
    })
    if (!success) {
      console.warn(`[limit] ${voice ? '声' : 'AI'} の回数の上限に届きました`)
      return c.json({ error: '短い間に使いすぎました。1 分ほど待って、もう一度試してください。' }, 429)
    }
  }
  await next()
})

worker.route('/', app)

export default worker
