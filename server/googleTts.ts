/**
 * Google Cloud Text-to-Speech への中継。Azure の声が使えないとき（混み合い・返事が遅い・つながらない）の予備。
 * キーをブラウザに渡さないよう、API サーバーから呼ぶ。.env の GOOGLE_TTS_API_KEY を使う
 */

const key = () => process.env.GOOGLE_TTS_API_KEY ?? ''
export const googleConfigured = () => Boolean(key())

/**
 * 予備に使う声。Neural2 は 1 文を 0.3〜0.5 秒ほどで返す（Chirp 3 HD は約 1 秒かかるので、待たせないほうを選ぶ）。
 * 無料枠は月 100 万文字
 */
const GOOGLE_VOICE = { female: 'ja-JP-Neural2-B', male: 'ja-JP-Neural2-C' } as const

/** 文章を MP3 にする。speed は 1 が標準 */
export async function synthesizeGoogle(
  text: string,
  gender: 'female' | 'male',
  speed: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const timeout = AbortSignal.timeout(10000)
  const res = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(key())}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: { text },
      voice: { languageCode: 'ja-JP', name: GOOGLE_VOICE[gender] },
      audioConfig: { audioEncoding: 'MP3', speakingRate: speed },
    }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    console.error('[google] 合成に失敗:', res.status, detail.slice(0, 300))
    throw new Error(`Google の音声合成が ${res.status} を返しました`)
  }
  // Google の REST は音声を base64 の JSON で一度に返す
  const data = (await res.json()) as { audioContent?: string }
  if (!data.audioContent) throw new Error('Google から音声が返りませんでした')
  const bin = atob(data.audioContent)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}
