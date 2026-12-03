/**
 * 声の聞き比べ用（/compare.html）。VOICEVOX・Google Cloud Text-to-Speech・Azure AI Speech で
 * 同じ文を合成し、かかった時間を測る。本番の読み上げには使っていない。
 *
 * キーは .env から読む。キーがない声は「未設定」として一覧に出す。
 * - GOOGLE_TTS_API_KEY: Google Cloud の API キー（Text-to-Speech API を有効にしたもの）
 * - AZURE_SPEECH_KEY / AZURE_SPEECH_REGION: Azure の Speech リソースのキーとリージョン（例: japaneast）
 */
import type { Hono } from 'hono'
import { AzureUnavailableError, azureConfigured, listAzureVoices, synthesizeAzure } from './azure.ts'
import { listStyles, synthesize as voicevoxSynthesize, VoicevoxUnavailableError } from './voicevox.ts'

export type CompareEngine = 'voicevox' | 'google' | 'azure'

type Voice = { id: string; label: string }
type EngineInfo = { engine: CompareEngine; ready: boolean; message?: string; voices: Voice[] }

const googleKey = () => process.env.GOOGLE_TTS_API_KEY ?? ''

class CompareError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 502 | 503 = 502,
  ) {
    super(message)
  }
}

// ---------- 声の一覧 ----------

async function voicevoxVoices(): Promise<EngineInfo> {
  try {
    const styles = await listStyles()
    return {
      engine: 'voicevox',
      ready: true,
      voices: styles.map((s) => ({ id: String(s.id), label: `${s.speaker}（${s.style}）` })),
    }
  } catch (e) {
    const message = e instanceof VoicevoxUnavailableError ? e.message : 'VOICEVOX の話者一覧を取れませんでした。'
    return { engine: 'voicevox', ready: false, message, voices: [] }
  }
}

type GoogleVoice = { name: string; ssmlGender?: string }

/** 新しい世代の声ほど前に並べる（Chirp 3 HD → Chirp HD → Neural2 → WaveNet → Standard） */
function googleRank(name: string): number {
  const order = ['Chirp3-HD', 'Chirp-HD', 'Neural2', 'Wavenet', 'Standard']
  const i = order.findIndex((k) => name.includes(k))
  return i < 0 ? order.length : i
}

async function googleVoices(): Promise<EngineInfo> {
  if (!googleKey()) {
    return { engine: 'google', ready: false, message: '.env に GOOGLE_TTS_API_KEY がありません。', voices: [] }
  }
  const res = await fetch(
    `https://texttospeech.googleapis.com/v1/voices?languageCode=ja-JP&key=${encodeURIComponent(googleKey())}`,
  )
  if (!res.ok) {
    return { engine: 'google', ready: false, message: `Google の声の一覧を取れませんでした（${res.status}）。`, voices: [] }
  }
  const data = (await res.json()) as { voices?: GoogleVoice[] }
  const voices = (data.voices ?? [])
    .sort((a, b) => googleRank(a.name) - googleRank(b.name) || a.name.localeCompare(b.name))
    .map((v) => ({ id: v.name, label: `${v.name.replace('ja-JP-', '')}${v.ssmlGender ? `（${v.ssmlGender === 'FEMALE' ? '女性' : v.ssmlGender === 'MALE' ? '男性' : v.ssmlGender}）` : ''}` }))
  return { engine: 'google', ready: voices.length > 0, voices }
}

async function azureVoices(): Promise<EngineInfo> {
  try {
    const voices = await listAzureVoices()
    return { engine: 'azure', ready: voices.length > 0, voices: voices.map((v) => ({ id: v.id, label: `${v.label} ${v.id.replace('ja-JP-', '')}` })) }
  } catch (e) {
    return { engine: 'azure', ready: false, message: e instanceof Error ? e.message : 'Azure につながりません。', voices: [] }
  }
}

// ---------- 合成 ----------

type Synthesized = { audio: ArrayBuffer; contentType: string; firstByteMs: number }

async function synthVoicevox(text: string, voice: string, signal: AbortSignal): Promise<Synthesized> {
  const startedAt = Date.now()
  try {
    const audio = await voicevoxSynthesize(text, Number(voice), 1, signal)
    // VOICEVOX は全部合成してから返すので、最初の1バイトが届く時間 = 全体の時間
    return { audio, contentType: 'audio/wav', firstByteMs: Date.now() - startedAt }
  } catch (e) {
    if (e instanceof VoicevoxUnavailableError) throw new CompareError(e.message, 503)
    throw e
  }
}

async function synthGoogle(text: string, voice: string, signal: AbortSignal): Promise<Synthesized> {
  const startedAt = Date.now()
  const res = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(googleKey())}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: { text },
      voice: { languageCode: 'ja-JP', name: voice },
      audioConfig: { audioEncoding: 'MP3' },
    }),
    signal,
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    console.error('[compare] Google の合成に失敗:', res.status, detail.slice(0, 300))
    throw new CompareError(`Google で合成できませんでした（${res.status}）。`)
  }
  // Google の REST は音声を base64 の JSON で一度に返す（少しずつは返さない）
  const data = (await res.json()) as { audioContent?: string }
  const firstByteMs = Date.now() - startedAt
  if (!data.audioContent) throw new CompareError('Google から音声が返りませんでした。')
  const buf = Buffer.from(data.audioContent, 'base64')
  return { audio: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), contentType: 'audio/mpeg', firstByteMs }
}

async function synthAzure(text: string, voice: string, signal: AbortSignal): Promise<Synthesized> {
  try {
    const out = await synthesizeAzure(text, voice, 1, signal)
    return { audio: out.audio, contentType: 'audio/mpeg', firstByteMs: out.firstByteMs }
  } catch (e) {
    if (e instanceof AzureUnavailableError) throw new CompareError(e.message, 503)
    throw e
  }
}

function isEngine(v: unknown): v is CompareEngine {
  return v === 'voicevox' || v === 'google' || v === 'azure'
}

export function registerCompareRoutes(app: Hono) {
  app.get('/api/compare/voices', async (c) => {
    const engines = await Promise.all([
      voicevoxVoices(),
      googleVoices().catch(() => ({ engine: 'google', ready: false, message: 'Google につながりません。', voices: [] }) as EngineInfo),
      azureVoices().catch(() => ({ engine: 'azure', ready: false, message: 'Azure につながりません。', voices: [] }) as EngineInfo),
    ])
    return c.json({ engines })
  })

  /**
   * 合成して音声をそのまま返す。かかった時間はヘッダーで返す。
   * - X-First-Byte-Ms: サービスから最初の1バイトが届くまで
   * - X-Total-Ms: 全部届くまで
   */
  app.post('/api/compare/tts', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { engine?: unknown; voice?: unknown; text?: unknown } | null
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    const voice = typeof body?.voice === 'string' ? body.voice : ''
    if (!isEngine(body?.engine) || !voice || !text || text.length > 1000) {
      return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
    }
    const signal = c.req.raw.signal
    const startedAt = Date.now()
    try {
      const run = { voicevox: synthVoicevox, google: synthGoogle, azure: synthAzure }[body.engine]
      if (body.engine === 'google' && !googleKey()) throw new CompareError('GOOGLE_TTS_API_KEY がありません。', 400)
      if (body.engine === 'azure' && !azureConfigured()) {
        throw new CompareError('AZURE_SPEECH_KEY と AZURE_SPEECH_REGION がありません。', 400)
      }
      const out = await run(text, voice, signal)
      const totalMs = Date.now() - startedAt
      console.log(`[compare] ${body.engine} ${voice} ${text.length}文字 first=${out.firstByteMs}ms total=${totalMs}ms`)
      return c.body(out.audio, 200, {
        'Content-Type': out.contentType,
        'X-First-Byte-Ms': String(out.firstByteMs),
        'X-Total-Ms': String(totalMs),
        'Access-Control-Expose-Headers': 'X-First-Byte-Ms, X-Total-Ms',
      })
    } catch (e) {
      if (signal.aborted) return c.body(null, 204)
      if (e instanceof CompareError) return c.json({ error: e.message }, e.status)
      console.error('[compare] 合成に失敗:', e)
      return c.json({ error: '合成できませんでした。' }, 502)
    }
  })
}
