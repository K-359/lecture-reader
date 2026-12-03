/**
 * VOICEVOX エンジン（既定は http://127.0.0.1:50021）への中継。
 * ブラウザから直接つながず API サーバーを通すことで、タブレットからでも PC の VOICEVOX を使える。
 */

const voicevoxUrl = () => (process.env.VOICEVOX_URL ?? 'http://127.0.0.1:50021').replace(/\/$/, '')

export const VOICEVOX_DOWN_MESSAGE = 'VOICEVOX につながりません。VOICEVOX を起動してください。'

export class VoicevoxUnavailableError extends Error {}

type SpeakerResponse = {
  name: string
  styles: { name: string; id: number; type?: string }[]
}[]

export type VoicevoxStyle = { id: number; speaker: string; style: string }

async function call(path: string, init?: RequestInit, signal?: AbortSignal): Promise<Response> {
  let res: Response
  const timeout = AbortSignal.timeout(15000)
  try {
    res = await fetch(`${voicevoxUrl()}${path}`, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  } catch (e) {
    if (signal?.aborted) throw e
    throw new VoicevoxUnavailableError(VOICEVOX_DOWN_MESSAGE)
  }
  if (!res.ok) throw new Error(`VOICEVOX ${path} が ${res.status} を返しました`)
  return res
}

/** 話者とスタイルの一覧（歌唱用のスタイルは除く） */
export async function listStyles(): Promise<VoicevoxStyle[]> {
  const speakers = (await (await call('/speakers')).json()) as SpeakerResponse
  return speakers.flatMap((sp) =>
    sp.styles
      .filter((st) => (st.type ?? 'talk').includes('talk')) // talk / streaming_talk。歌唱用は除く
      .map((st) => ({ id: st.id, speaker: sp.name, style: st.name })),
  )
}

/** 文章を WAV にする。signal: ブラウザ側で読み上げを止めたら、VOICEVOX への依頼もやめる */
export async function synthesize(
  text: string,
  speaker: number,
  speed: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const params = new URLSearchParams({ text, speaker: String(speaker) })
  const query = (await (await call(`/audio_query?${params}`, { method: 'POST' }, signal)).json()) as Record<
    string,
    unknown
  >
  query.speedScale = speed
  // 文の前後の無音を短くして、文と文の間の待ちを減らす（既定は 0.1 秒）
  query.prePhonemeLength = 0.05
  query.postPhonemeLength = 0.05
  const wav = await call(`/synthesis?speaker=${speaker}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(query),
  }, signal)
  return wav.arrayBuffer()
}
