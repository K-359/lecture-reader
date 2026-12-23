/**
 * API（/api/）を呼ぶときの共通の入口。公開版では Cloudflare Access のログインが切れると、
 * API の代わりにログイン画面への転送（別のドメイン）が返ってくる。そのまま追いかけると
 * 「Failed to fetch」のような分かりにくいエラーになるので、転送を追わずに見分けて「ログインし直して」と伝える。
 */

export const LOGIN_REQUIRED_EVENT = 'lecture-reader:login-required'
/** API が使えた（ログインできている） */
export const LOGIN_OK_EVENT = 'lecture-reader:login-ok'

export class LoginRequiredError extends Error {
  constructor() {
    super('ログインの期限が切れたようです。もう一度試して、だめなら「ログインし直す」を押してください。')
  }
}

const OFFLINE = 'つながりませんでした。電波を確かめて、もう一度試してください。'

/** 失敗を、画面と声で伝える日本語にする。ブラウザが出す英語のまま（「Load failed」など）では伝えない */
export function messageOf(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback
  if (/[ぁ-んァ-ヶ一-龠]/.test(err.message)) return err.message
  // 返事の途中で通信が切れたとき
  if (err instanceof TypeError) return OFFLINE
  return fallback
}

/** AI の返事をこれ以上は待たない（つながったまま返事が来ないとき、「読み取り中」のまま止まらないように） */
export const REPLY_TIMEOUT_MS = 60_000

/** signal が止められるか、ms ミリ秒たったら止まる signal */
export function withTimeout(signal: AbortSignal | undefined, ms = REPLY_TIMEOUT_MS): AbortSignal {
  const c = new AbortController()
  const timer = setTimeout(() => c.abort(new Error('返事が来ませんでした。もう一度試してください。')), ms)
  // 終わったあとにタイマーが残っても、何も起きない（もう使われていない signal が止まるだけ）
  const stop = () => {
    clearTimeout(timer)
    c.abort(signal?.reason)
  }
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })
  return c.signal
}

/** 最後にログイン切れになった時刻。それより前に頼んだ通信が後から届いても、ログインできている証拠にはしない */
let expiredAt = -Infinity

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const startedAt = performance.now()
  const res = await fetch(input, { ...init, redirect: 'manual' }).catch((e: unknown) => {
    // 自分で止めたとき・時間切れのときは、その理由のまま伝える
    if (init?.signal?.aborted) throw init.signal.reason ?? e
    throw e instanceof TypeError ? new Error(OFFLINE) : e
  })
  // opaqueredirect: Access がログイン画面へ転送しようとした。401/403: Worker がログインの証明を確かめられなかった
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) {
    expiredAt = performance.now()
    window.dispatchEvent(new Event(LOGIN_REQUIRED_EVENT))
    throw new LoginRequiredError()
  }
  if (res.ok && startedAt > expiredAt) window.dispatchEvent(new Event(LOGIN_OK_EVENT))
  return res
}
