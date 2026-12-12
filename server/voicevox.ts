/**
 * VOICEVOX エンジン（既定は http://127.0.0.1:50021）と AivisSpeech エンジン（既定は http://127.0.0.1:10101）への中継。
 * AivisSpeech は VOICEVOX と同じ形の API（/speakers・/audio_query・/synthesis）を持つので、同じ処理で扱う。
 * ブラウザから直接つながず API サーバーを通すことで、タブレットからでも PC のエンジンを使える。
 */

export type LocalEngine = 'voicevox' | 'aivis'

const ENGINES: Record<LocalEngine, { name: string; env: string; defaultUrl: string }> = {
  voicevox: { name: 'VOICEVOX', env: 'VOICEVOX_URL', defaultUrl: 'http://127.0.0.1:50021' },
  aivis: { name: 'AivisSpeech', env: 'AIVIS_URL', defaultUrl: 'http://127.0.0.1:10101' },
}

export const engineName = (engine: LocalEngine) => ENGINES[engine].name

const engineUrl = (engine: LocalEngine) =>
  (process.env[ENGINES[engine].env] ?? ENGINES[engine].defaultUrl).replace(/\/$/, '')

export class VoicevoxUnavailableError extends Error {}

type SpeakerResponse = {
  name: string
  styles: { name: string; id: number; type?: string }[]
}[]

export type VoicevoxStyle = { id: number; speaker: string; style: string }

async function call(engine: LocalEngine, path: string, init?: RequestInit, signal?: AbortSignal): Promise<Response> {
  let res: Response
  // AivisSpeech は、しばらく使っていない話者を最初に使うとき、読み込みに数秒かかる
  const timeout = AbortSignal.timeout(engine === 'aivis' ? 30000 : 15000)
  try {
    res = await fetch(`${engineUrl(engine)}${path}`, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  } catch (e) {
    if (signal?.aborted) throw e
    const name = engineName(engine)
    throw new VoicevoxUnavailableError(`${name} につながりません。${name} を起動してください。`)
  }
  if (!res.ok) throw new Error(`${engineName(engine)} ${path} が ${res.status} を返しました`)
  return res
}

/** 話者とスタイルの一覧（歌唱用のスタイルは除く） */
export async function listStyles(engine: LocalEngine = 'voicevox'): Promise<VoicevoxStyle[]> {
  const speakers = (await (await call(engine, '/speakers')).json()) as SpeakerResponse
  return speakers.flatMap((sp) =>
    sp.styles
      .filter((st) => (st.type ?? 'talk').includes('talk')) // talk / streaming_talk。歌唱用は除く
      .map((st) => ({ id: st.id, speaker: sp.name, style: st.name })),
  )
}

/** 文章を WAV にする。signal: ブラウザ側で読み上げを止めたら、エンジンへの依頼もやめる */
export async function synthesize(
  text: string,
  speaker: number,
  speed: number,
  signal?: AbortSignal,
  engine: LocalEngine = 'voicevox',
): Promise<ArrayBuffer> {
  const params = new URLSearchParams({ text, speaker: String(speaker) })
  const query = (await (await call(engine, `/audio_query?${params}`, { method: 'POST' }, signal)).json()) as Record<
    string,
    unknown
  >
  query.speedScale = speed
  // 文の前後の無音を短くして、文と文の間の待ちを減らす（既定は 0.1 秒）
  query.prePhonemeLength = 0.05
  query.postPhonemeLength = 0.05
  const wav = await call(
    engine,
    `/synthesis?speaker=${speaker}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
    },
    signal,
  )
  return wav.arrayBuffer()
}
