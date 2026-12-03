/**
 * API（/api/）を呼ぶときの共通の入口。公開版では Cloudflare Access のログインが切れると、
 * API の代わりにログイン画面への転送（別のドメイン）が返ってくる。そのまま追いかけると
 * 「Failed to fetch」のような分かりにくいエラーになるので、転送を追わずに見分けて「ログインし直して」と伝える。
 */

export const LOGIN_REQUIRED_EVENT = 'lecture-reader:login-required'

export class LoginRequiredError extends Error {
  constructor() {
    super('ログインの期限が切れました。「ログインし直す」を押してください。')
  }
}

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, { ...init, redirect: 'manual' })
  // opaqueredirect: Access がログイン画面へ転送しようとした。401/403: Worker がログインの証明を確かめられなかった
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) {
    window.dispatchEvent(new Event(LOGIN_REQUIRED_EVENT))
    throw new LoginRequiredError()
  }
  return res
}
