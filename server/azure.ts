/**
 * Azure AI Speech（音声合成）への中継。キーをブラウザに渡さないよう、API サーバーから呼ぶ。
 * .env の AZURE_SPEECH_KEY と AZURE_SPEECH_REGION（例: japaneast）を使う。
 */

export const AZURE_NOT_CONFIGURED_MESSAGE = 'Azure の音声のキーが設定されていません。.env に AZURE_SPEECH_KEY と AZURE_SPEECH_REGION を書いてください。'

/** Azure が使えない（キーがない・つながらない）。呼び出し側でブラウザの声に切り替えてもらう */
export class AzureUnavailableError extends Error {}

const key = () => process.env.AZURE_SPEECH_KEY ?? ''
const region = () => process.env.AZURE_SPEECH_REGION ?? ''
export const azureConfigured = () => Boolean(key() && region())

export type AzureVoice = { id: string; label: string; hd: boolean }

type VoiceListItem = { ShortName: string; LocalName?: string; Gender?: string; Locale: string }

let voicesCache: AzureVoice[] | null = null

/** 日本語の声の一覧。高音質（DragonHD）の声を先に並べる */
export async function listAzureVoices(): Promise<AzureVoice[]> {
  if (!azureConfigured()) throw new AzureUnavailableError(AZURE_NOT_CONFIGURED_MESSAGE)
  if (voicesCache) return voicesCache
  let res: Response
  try {
    res = await fetch(`https://${region()}.tts.speech.microsoft.com/cognitiveservices/voices/list`, {
      headers: { 'Ocp-Apim-Subscription-Key': key() },
      signal: AbortSignal.timeout(10000),
    })
  } catch {
    throw new AzureUnavailableError('Azure の音声につながりません。')
  }
  if (!res.ok) throw new AzureUnavailableError(`Azure の声の一覧を取れませんでした（${res.status}）。`)
  const list = (await res.json()) as VoiceListItem[]
  voicesCache = list
    .filter((v) => v.Locale === 'ja-JP')
    .map((v) => {
      const hd = v.ShortName.includes('DragonHD')
      const gender = v.Gender === 'Female' ? '女性' : v.Gender === 'Male' ? '男性' : ''
      return { id: v.ShortName, hd, label: `${v.LocalName ?? v.ShortName}${gender ? `（${gender}）` : ''}${hd ? '・高音質' : ''}` }
    })
    .sort((a, b) => Number(b.hd) - Number(a.hd))
  return voicesCache
}

const escapeXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

/**
 * Azure の返事（音声の始まり）をこの時間（ミリ秒）まで待つ。ふつうは 1 秒もかからない。
 * 超えたら予備の声（Google）で作り直したほうが、声が早く出る
 */
const AZURE_FIRST_BYTE_MS = 2500

/** 声が男性か女性か（予備の声を合わせるため）。一覧をまだ取っていなければ、名前で見分ける */
export function azureVoiceGender(voice: string): 'female' | 'male' {
  const known = voicesCache?.find((v) => v.id === voice)
  if (known) return known.label.includes('（男性）') ? 'male' : 'female'
  return /Keita|Daichi|Naoki|Masaru/i.test(voice) ? 'male' : 'female'
}

/**
 * 読む速さを付ける。prosody の rate に数字を書くと、標準の速さに対する倍率になる。
 * このタグも料金の文字数（無料枠は月 50 万文字）に数えられ、短く区切った文では本文と同じくらいになるので、標準の速さなら付けない
 */
const withSpeed = (xml: string, speed: number) => (speed.toFixed(2) === '1.00' ? xml : `<prosody rate="${speed.toFixed(2)}">${xml}</prosody>`)

export type AzureAudio = {
  /** MP3 */
  audio: ArrayBuffer
  /** Azure から最初の1バイトが届くまでの時間（Azure は合成しながら少しずつ返す） */
  firstByteMs: number
}

/**
 * 文章を MP3 にする。speed は 1 が標準（0.5〜2）。
 * signal: ブラウザ側で読み上げを止めたら、Azure への依頼もやめる
 */
export async function synthesizeAzure(text: string, voice: string, speed: number, signal?: AbortSignal): Promise<AzureAudio> {
  if (!azureConfigured()) throw new AzureUnavailableError(AZURE_NOT_CONFIGURED_MESSAGE)
  const startedAt = Date.now()
  const ssml = `<speak version="1.0" xml:lang="ja-JP"><voice name="${escapeXml(voice)}">${withSpeed(escapeXml(text), speed)}</voice></speak>`
  // 返事（音声の始まり）が AZURE_FIRST_BYTE_MS 以内に来なければ、あきらめて予備の声に回す。
  // 来たあとは、音声を最後まで受け取るのに 15 秒まで待つ
  const firstByte = new AbortController()
  const firstByteTimer = setTimeout(() => firstByte.abort(), AZURE_FIRST_BYTE_MS)
  const timeout = AbortSignal.any([AbortSignal.timeout(15000), firstByte.signal])
  let res: Response
  try {
    res = await fetch(`https://${region()}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key(),
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
        'User-Agent': 'lecture-reader',
      },
      body: ssml,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (e) {
    clearTimeout(firstByteTimer)
    if (signal?.aborted) throw e
    if (firstByte.signal.aborted) throw new AzureUnavailableError('Azure の音声の返事が遅すぎます。')
    throw new AzureUnavailableError('Azure の音声につながりません。')
  }
  clearTimeout(firstByteTimer)
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '')
    console.error('[azure] 合成に失敗:', res.status, detail.slice(0, 300))
    if (res.status === 401 || res.status === 403) throw new AzureUnavailableError('Azure の音声のキーが正しくありません。')
    if (res.status === 429) throw new AzureUnavailableError('Azure の音声が混み合っています（無料枠の回数の上限かもしれません）。')
    throw new Error(`Azure の音声合成が ${res.status} を返しました`)
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let firstByteMs = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (value && value.length > 0) {
      if (chunks.length === 0) firstByteMs = Date.now() - startedAt
      chunks.push(value)
    }
    if (done) break
  }
  const audio = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let offset = 0
  for (const c of chunks) {
    audio.set(c, offset)
    offset += c.length
  }
  return { audio: audio.buffer, firstByteMs }
}

// ---------- 音声認識（声で質問するとき） ----------

/** 1回に聞き取る声の長さの上限（Azure の短い音声用の窓口は 60 秒まで） */
export const STT_MAX_BYTES = 16000 * 2 * 60 + 44

/**
 * 声（16kHz・16bit・モノラルの WAV）を文字にする。何も聞き取れなければ空文字。
 * Azure の短い音声用の窓口を使う（ストリーミングより手軽で、質問くらいの長さなら十分に速い）
 */
export async function transcribeAzure(wav: ArrayBuffer, signal?: AbortSignal): Promise<string> {
  if (!azureConfigured()) throw new AzureUnavailableError(AZURE_NOT_CONFIGURED_MESSAGE)
  let res: Response
  try {
    res = await fetch(
      `https://${region()}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=ja-JP&format=simple`,
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': key(),
          'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
          Accept: 'application/json',
        },
        body: wav,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
      },
    )
  } catch (e) {
    if (signal?.aborted) throw e
    throw new AzureUnavailableError('Azure の音声認識につながりません。')
  }
  if (!res.ok) throw new AzureUnavailableError(`Azure で声を聞き取れませんでした（${res.status}）。`)
  const data = (await res.json()) as { RecognitionStatus?: string; DisplayText?: string }
  return data.RecognitionStatus === 'Success' ? (data.DisplayText ?? '').trim() : ''
}
