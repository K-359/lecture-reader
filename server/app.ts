/**
 * API の中身。Node で動かす開発用（node.ts）と、Cloudflare Workers で動かす公開用（worker.ts）の両方から使う。
 * 環境変数は読み込み時ではなく使うときに読む（Node では .env を読む前に、このファイルが読み込まれるため）。
 */
import Anthropic from '@anthropic-ai/sdk'
import { Hono } from 'hono'
import { stream } from 'hono/streaming'
import {
  buildExplainPrompt,
  buildReadPrompt,
  EXPLAIN_SCHEMA,
  EXPLAIN_SYSTEM_PROMPT,
  FIGURE_KINDS,
  FIGURES_SCHEMA,
  ASK_SCHEMA,
  SPEECH_SCHEMA,
  TABLE_SCHEMA,
  TABLE_SYSTEM_PROMPT,
  SPEECH_SYSTEM_PROMPT,
  buildSpeechPrompt,
  ASK_SYSTEM_PROMPT,
  buildAskPrompt,
  type AskTurn,
  FIGURES_SYSTEM_PROMPT,
  buildFiguresPrompt,
  type ImageSize,
  SYSTEM_PROMPT,
  type ExplainTarget,
  type ReadUnit,
} from './prompt.ts'
import {
  AzureUnavailableError,
  azureVoiceGender,
  listAzureVoices,
  STT_MAX_BYTES,
  synthesizeAzure,
  transcribeAzure,
} from './azure.ts'
import { googleConfigured, synthesizeGoogle } from './googleTts.ts'
import { engineName, listStyles, synthesize, VoicevoxUnavailableError, type LocalEngine } from './voicevox.ts'

// 読み取りは書き起こしだけなので、速さを優先して Haiku の思考なしを既定にする
const model = () => process.env.READER_MODEL ?? 'claude-haiku-5-5'
const effort = () => (process.env.READER_EFFORT ?? 'low') as 'low' | 'medium' | 'high'
// Haiku 5.5 で思考を切れるのは effort が high 以下のとき。Opus 5.5 などは切れないので READER_THINKING=on にする
const thinkingOn = () => process.env.READER_THINKING === 'on'
// 声での質問に答えるモデル。考えて答える場面なので、別のモデルにしたいときは ASK_MODEL で変える
const askModel = () => process.env.ASK_MODEL ?? model()

export const hasCredentials = () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
export const NO_KEY_MESSAGE = 'APIキーが設定されていません。ANTHROPIC_API_KEY を設定してください。'
export const describeSettings = () => `model: ${model()}, effort: ${effort()}, thinking: ${thinkingOn() ? 'on' : 'off'}`

let anthropic: Anthropic | null = null
/**
 * AI の返事をこの時間（ミリ秒）待って来なければ、1 回だけ頼み直し、それでも来なければ失敗として返す。
 * SDK の既定（10 分 × 3 回）のままだと、画面が 30 分「読み取り中」のままになる
 */
const AI_TIMEOUT_MS = 25_000
/** 長い返事になることがあるもの（読み方・表）は、書き終わるまで長めに待つ */
const AI_LONG_TIMEOUT_MS = 50_000
const client = () => (anthropic ??= new Anthropic({ timeout: AI_TIMEOUT_MS, maxRetries: 1 }))

/**
 * 少しずつ届く返事の、最初の文字を待つ。それまでに失敗したら例外。
 * つながったまま何も届かないときも、待ち続けずにやめる（SDK の時間切れは、返事が始まるまでしか見ていない）
 */
function firstText(ms: ReturnType<Anthropic['messages']['stream']>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new AiTimeoutError())
      ms.abort()
    }, AI_TIMEOUT_MS * 2 + 5000)
    const settle = (then: () => void) => () => {
      clearTimeout(timer)
      then()
    }
    ms.on('text', settle(resolve))
    ms.on('end', settle(resolve))
    ms.on('error', (e: unknown) => settle(() => reject(e))())
    // 自分でやめたときの失敗を、だれも受け取っていない例外にしない
    ms.on('abort', settle(() => reject(new AiTimeoutError())))
  })
}

class AiTimeoutError extends Error {}
const AI_TIMEOUT_MESSAGE = 'AI の返事が来ませんでした。もう一度押してください。'

export const app = new Hono()

type ReadRequest = {
  /** ページ全体の画像（JPEG の base64、data URL の接頭辞なし）。クリック位置に印を描いてある */
  pageImage: string
  /** クリック位置の周りを拡大した画像（同上） */
  detailImage: string
  /** クリック位置。ページの左上を (0, 0)、右下を (1, 1) とする */
  x: number
  y: number
  unit: ReadUnit
}

function isReadRequest(body: unknown): body is ReadRequest {
  if (typeof body !== 'object' || body === null) return false
  const b = body as Record<string, unknown>
  return (
    typeof b.pageImage === 'string' &&
    typeof b.detailImage === 'string' &&
    typeof b.x === 'number' &&
    typeof b.y === 'number' &&
    (b.unit === 'line' || b.unit === 'block')
  )
}

app.get('/api/health', (c) => c.json({ ok: true, model: model() }))

// ---------- VOICEVOX・AivisSpeech ----------

/** ?engine=aivis なら AivisSpeech、それ以外は VOICEVOX の話者一覧 */
app.get('/api/tts/speakers', async (c) => {
  const engine: LocalEngine = c.req.query('engine') === 'aivis' ? 'aivis' : 'voicevox'
  try {
    return c.json({ styles: await listStyles(engine) })
  } catch (error) {
    if (error instanceof VoicevoxUnavailableError) return c.json({ error: error.message }, 503)
    console.error(`[tts] ${engine} の話者一覧の取得に失敗:`, error)
    return c.json({ error: `${engineName(engine)} の話者一覧を取れませんでした。` }, 502)
  }
})

app.get('/api/tts/azure/voices', async (c) => {
  try {
    return c.json({ voices: await listAzureVoices() })
  } catch (error) {
    if (error instanceof AzureUnavailableError) return c.json({ error: error.message }, 503)
    console.error('[tts] Azure の声の一覧の取得に失敗:', error)
    return c.json({ error: 'Azure の声の一覧を取れませんでした。' }, 502)
  }
})

/**
 * Azure が失敗したら、この時間（ミリ秒）は Azure を試さずに、はじめから Google で作る
 * （無料プランの「60 秒に 20 回まで」に届いたときなど、続けて頼んでも失敗して、その分だけ声が遅れるため）
 */
const AZURE_COOLDOWN_MS = 20_000
let azureSkipUntil = 0

/**
 * 文章を音声にする。engine: voicevox・aivis（speaker でスタイルを指定、WAV を返す）または azure（voice で声を指定、MP3 を返す）。
 * azure が使えないとき（混み合い・返事が遅い・つながらない）は、すぐに Google の声で作って返す（X-TTS-Engine: google）
 */
app.post('/api/tts', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    engine?: unknown
    text?: unknown
    speaker?: unknown
    voice?: unknown
    speed?: unknown
  } | null
  const engine = body?.engine === 'azure' ? 'azure' : body?.engine === 'aivis' ? 'aivis' : 'voicevox'
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  const speed = typeof body?.speed === 'number' ? Math.min(2, Math.max(0.5, body.speed)) : 1
  const speaker = typeof body?.speaker === 'number' ? body.speaker : NaN
  const voice = typeof body?.voice === 'string' ? body.voice : ''
  const validVoice = engine === 'azure' ? /^[\w:-]{3,80}$/.test(voice) : Number.isInteger(speaker)
  if (!text || text.length > 1000 || !validVoice) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const signal = c.req.raw.signal
  try {
    const startedAt = Date.now()
    if (engine === 'azure') {
      if (Date.now() >= azureSkipUntil || !googleConfigured()) {
        try {
          const out = await synthesizeAzure(text, voice, speed, signal)
          console.log(`[tts] azure ${Date.now() - startedAt}ms (first ${out.firstByteMs}ms) ${text.length}文字`)
          return c.body(out.audio, 200, { 'Content-Type': 'audio/mpeg', 'X-TTS-Engine': 'azure' })
        } catch (error) {
          if (signal.aborted || !googleConfigured()) throw error
          azureSkipUntil = Date.now() + AZURE_COOLDOWN_MS
          console.error(`[tts] Azure が使えないので Google で作る（${Date.now() - startedAt}ms）:`, error instanceof Error ? error.message : error)
        }
      }
      const audio = await synthesizeGoogle(text, azureVoiceGender(voice), speed, signal)
      console.log(`[tts] google ${Date.now() - startedAt}ms ${text.length}文字`)
      return c.body(audio, 200, { 'Content-Type': 'audio/mpeg', 'X-TTS-Engine': 'google' })
    }
    const wav = await synthesize(text, speaker, speed, signal, engine)
    console.log(`[tts] ${engine} ${Date.now() - startedAt}ms ${text.length}文字`)
    return c.body(wav, 200, { 'Content-Type': 'audio/wav' })
  } catch (error) {
    if (signal.aborted) return c.body(null, 204) // ブラウザ側が止めたので返す中身はない
    if (error instanceof VoicevoxUnavailableError || error instanceof AzureUnavailableError) {
      return c.json({ error: error.message }, 503)
    }
    console.error(`[tts] ${engine} の音声の合成に失敗:`, error)
    return c.json({ error: `${engine === 'azure' ? 'Azure' : engineName(engine)} で音声を作れませんでした。` }, 502)
  }
})

// ---------- VLM での読み取り ----------

app.post('/api/read', async (c) => {
  const body: unknown = await c.req.json().catch(() => null)
  if (!isReadRequest(body)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }

  const startedAt = Date.now()
  try {
    const response = await client().messages.create({
      model: model(),
      max_tokens: 16000,
      thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
      output_config: { effort: effort() },
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [
            imageBlock(body.pageImage),
            imageBlock(body.detailImage),
            { type: 'text', text: buildReadPrompt(body.x, body.y, body.unit) },
          ],
        },
      ],
    })

    if (response.stop_reason === 'refusal') {
      return c.json({ error: 'この部分は読み取れませんでした。' }, 422)
    }

    const text = response.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('')
      .trim()

    console.log(
      `[read] ${Date.now() - startedAt}ms model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    return c.json({ text })
  } catch (error) {
    return c.json(...apiErrorResponse('read', error))
  }
})

/** Claude API のエラーを、画面に出す日本語のメッセージと HTTP の状態コードにする */
function apiErrorResponse(tag: string, error: unknown): [{ error: string }, 429 | 500 | 502] {
  if (error instanceof Anthropic.AuthenticationError) {
    console.error(`[${tag}] 認証エラー:`, error.message)
    return [{ error: 'APIキーが設定されていないか、正しくありません。' }, 500]
  }
  if (error instanceof Anthropic.RateLimitError) {
    return [{ error: '混み合っています。少し待ってからもう一度押してください。' }, 429]
  }
  if (error instanceof AiTimeoutError || error instanceof Anthropic.APIConnectionTimeoutError) {
    console.error(`[${tag}] 返事が来ませんでした`)
    return [{ error: AI_TIMEOUT_MESSAGE }, 502]
  }
  if (error instanceof Anthropic.APIError) {
    console.error(`[${tag}] APIエラー ${error.status}:`, error.message)
    return [{ error: '読み取りに失敗しました。' }, 502]
  }
  if (!hasCredentials()) {
    console.error(`[${tag}] ${NO_KEY_MESSAGE}`)
    return [{ error: NO_KEY_MESSAGE }, 500]
  }
  console.error(`[${tag}] 予期しないエラー:`, error)
  return [{ error: '読み取りに失敗しました。' }, 500]
}

function imageBlock(data: string): Anthropic.ImageBlockParam {
  return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }
}

// ---------- 図の説明 ----------

type ExplainRequest = {
  pageImage: string
  detailImage: string
  /** 1枚目の画像（ページ全体）の大きさ。モデルにピクセル座標で範囲を答えてもらうのに使う */
  pageWidth: number
  pageHeight: number
  target: ExplainTarget
}

const isUnit = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1
const isSize = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 16 && v <= 4096

function isExplainTarget(t: unknown): t is ExplainTarget {
  if (typeof t !== 'object' || t === null) return false
  const o = t as Record<string, unknown>
  if (o.type === 'point') return isUnit(o.x) && isUnit(o.y)
  if (o.type === 'rect') {
    return isUnit(o.left) && isUnit(o.top) && isUnit(o.right) && isUnit(o.bottom) && o.left < o.right && o.top < o.bottom
  }
  return false
}

function isExplainRequest(body: unknown): body is ExplainRequest {
  if (typeof body !== 'object' || body === null) return false
  const b = body as Record<string, unknown>
  return (
    typeof b.pageImage === 'string' &&
    typeof b.detailImage === 'string' &&
    isSize(b.pageWidth) &&
    isSize(b.pageHeight) &&
    isExplainTarget(b.target)
  )
}

type Box = { left: number; top: number; right: number; bottom: number }
type Kind = (typeof FIGURE_KINDS)[number]
type Step = { text: string; box: Box | null }
type Explanation = { kind: Kind; summary: string; bbox: Box | null; steps: Step[] }

/** モデルが返したピクセル座標 [左, 上, 右, 下] を、ページに対する 0〜1 の割合にする。おかしければ null */
function toBox(raw: unknown, size: ImageSize): Box | null {
  if (!Array.isArray(raw) || raw.length !== 4 || !raw.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return null
  }
  const [l, t, r, b] = raw as number[]
  const clampX = (v: number) => Math.min(1, Math.max(0, v / size.width))
  const clampY = (v: number) => Math.min(1, Math.max(0, v / size.height))
  const box = { left: clampX(Math.min(l, r)), top: clampY(Math.min(t, b)), right: clampX(Math.max(l, r)), bottom: clampY(Math.max(t, b)) }
  // 小さすぎる範囲は光らせても見えないので使わない
  return box.right - box.left > 0.01 && box.bottom - box.top > 0.01 ? box : null
}

function figureBox(raw: unknown, target: ExplainTarget, size: ImageSize): Box | null {
  // 範囲を選んだときは、選んだ範囲をそのまま枠にする
  if (target.type === 'rect') return { left: target.left, top: target.top, right: target.right, bottom: target.bottom }
  return toBox(raw, size)
}

/** モデルの返した JSON を確かめて整える */
function toExplanation(raw: unknown, target: ExplainTarget, size: ImageSize): Explanation | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.summary !== 'string') return null
  const kind = FIGURE_KINDS.find((k) => k === r.kind) ?? 'other'
  const steps = Array.isArray(r.steps)
    ? r.steps.flatMap((s: unknown): Step[] => {
        const o = s as Record<string, unknown> | null
        const text = typeof o?.text === 'string' ? o.text.trim() : ''
        return text ? [{ text, box: toBox(o?.box, size) }] : []
      })
    : []
  return { kind, summary: r.summary.trim(), bbox: figureBox(r.box, target, size), steps }
}

/**
 * 書きかけの JSON から、kind・summary・box がそろったらそれだけ取り出す。
 * スキーマでこの3つを steps より先に書かせているので、くわしい説明を待たずに読み始められる
 */
function parseEarly(partial: string): { kind: unknown; summary: string; box: unknown } | null {
  const kind = /"kind"\s*:\s*"(\w+)"/.exec(partial)
  const summary = /"summary"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(partial)
  const box = /"box"\s*:\s*(\[[^\]]*\])/.exec(partial)
  if (!kind || !summary || !box) return null
  try {
    return { kind: kind[1], summary: JSON.parse(summary[1]) as string, box: JSON.parse(box[1]) }
  } catch {
    return null
  }
}

/**
 * 図を説明する。返事は1行1つの JSON（NDJSON）で、少しずつ送る。
 * - {"type":"summary", kind, summary, bbox}: ひとことと図の範囲がそろった時点で、先に送る
 * - {"type":"done", kind, summary, bbox, steps}: 全部そろったら送る
 * - {"type":"error", error}: 途中で失敗したとき
 */
app.post('/api/explain', async (c) => {
  const body: unknown = await c.req.json().catch(() => null)
  if (!isExplainRequest(body)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: body.pageWidth, height: body.pageHeight }
  const startedAt = Date.now()

  const ms = client().messages.stream({
    model: model(),
    max_tokens: 4000,
    thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
    output_config: { effort: effort(), format: { type: 'json_schema', schema: EXPLAIN_SCHEMA } },
    system: EXPLAIN_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          imageBlock(body.pageImage),
          imageBlock(body.detailImage),
          { type: 'text', text: buildExplainPrompt(body.target, size) },
        ],
      },
    ],
  })

  // 送る準備ができる前に届いた行は、ためておく
  const queued: string[] = []
  let write: ((line: string) => Promise<void>) | null = null
  const emit = (obj: object) => {
    const line = `${JSON.stringify(obj)}\n`
    if (write) void write(line)
    else queued.push(line)
  }

  let sentSummary = false
  let summaryMs = 0
  ms.on('text', (_delta, snapshot) => {
    if (sentSummary) return
    const early = parseEarly(snapshot)
    if (!early) return
    sentSummary = true
    summaryMs = Date.now() - startedAt
    const kind = FIGURE_KINDS.find((k) => k === early.kind) ?? 'other'
    emit({ type: 'summary', kind, summary: early.summary.trim(), bbox: figureBox(early.box, body.target, size) })
  })

  // 最初の文字が届くまでに失敗したら（APIキーの間違いや混雑など）、ふつうのエラーとして返す
  try {
    await firstText(ms)
  } catch (error) {
    return c.json(...apiErrorResponse('explain', error))
  }

  c.header('Content-Type', 'application/x-ndjson; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  return stream(c, async (out) => {
    // ブラウザが読み取りをやめたら（別の場所を押したなど）、モデルへの依頼も止める
    out.onAbort(() => ms.abort())
    write = (line) => out.write(line).then(() => undefined)
    for (const line of queued.splice(0)) await out.write(line)
    try {
      const response = await ms.finalMessage()
      if (response.stop_reason === 'refusal') {
        emit({ type: 'error', error: 'この部分は説明できませんでした。' })
        return
      }
      const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
      let parsed: unknown = null
      try {
        parsed = JSON.parse(json)
      } catch {
        // max_tokens で途切れたときなど
      }
      const explanation = toExplanation(parsed, body.target, size)
      console.log(
        `[explain] summary ${summaryMs}ms / done ${Date.now() - startedAt}ms ${body.target.type} model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
      )
      if (!explanation) {
        console.error('[explain] 返事の形が正しくありません:', json.slice(0, 200))
        emit({ type: 'error', error: '図の説明を作れませんでした。' })
        return
      }
      emit({ type: 'done', ...explanation })
    } catch (error) {
      if (ms.aborted) return
      emit({ type: 'error', error: apiErrorResponse('explain', error)[0].error })
    }
  })
})

// ---------- ページの図の範囲（順に読むとき用） ----------

/**
 * ページ全体の画像から、図（線や矢印で描いた図・グラフ・表・写真など）の範囲と、ページの要点のひとことを答えさせる。
 * ↓で順に読むとき、図の中のラベルをばらばらに読まず、図をまとめて説明するのに使う。
 * 返事: { figures: [{ kind, box }], summary }（box はページに対する 0〜1 の割合）
 */
app.post('/api/figures', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body.pageImage !== 'string' || !isSize(body.pageWidth) || !isSize(body.pageHeight)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: body.pageWidth, height: body.pageHeight }
  const startedAt = Date.now()
  try {
    const response = await client().messages.create(
      {
        model: model(),
        max_tokens: 2000,
        thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
        output_config: { effort: effort(), format: { type: 'json_schema', schema: FIGURES_SCHEMA } },
        system: FIGURES_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [imageBlock(body.pageImage), { type: 'text', text: buildFiguresPrompt(size) }],
          },
        ],
      },
      { signal: c.req.raw.signal },
    )
    if (response.stop_reason === 'refusal') return c.json({ figures: [], summary: '' })
    const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    let parsed: { figures?: unknown; summary?: unknown } = {}
    try {
      parsed = JSON.parse(json) as { figures?: unknown; summary?: unknown }
    } catch {
      console.error('[figures] 返事の形が正しくありません:', json.slice(0, 200))
      return c.json({ error: '図の範囲を取れませんでした。' }, 502)
    }
    const figures = Array.isArray(parsed.figures)
      ? parsed.figures.flatMap((f: unknown) => {
          const o = f as Record<string, unknown> | null
          const box = toBox(o?.box, size)
          return box ? [{ kind: typeof o?.kind === 'string' ? o.kind : 'other', box }] : []
        })
      : []
    console.log(
      `[figures] ${Date.now() - startedAt}ms ${figures.length}個 model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
    return c.json({ figures, summary })
  } catch (error) {
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    return c.json(...apiErrorResponse('figures', error))
  }
})

// ---------- 声で質問 ----------

/** 声（16kHz・16bit・モノラルの WAV）を文字にする。返事: { text }（聞き取れなければ空文字） */
app.post('/api/stt', async (c) => {
  const wav = await c.req.arrayBuffer().catch(() => null)
  if (!wav || wav.byteLength < 1000 || wav.byteLength > STT_MAX_BYTES) {
    return c.json({ error: '声を受け取れませんでした。もう一度、質問してください。' }, 400)
  }
  const startedAt = Date.now()
  try {
    const text = await transcribeAzure(wav, c.req.raw.signal)
    console.log(`[stt] ${Date.now() - startedAt}ms ${(wav.byteLength / 32000).toFixed(1)}秒 → ${text.length}文字`)
    return c.json({ text })
  } catch (error) {
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    if (error instanceof AzureUnavailableError) return c.json({ error: error.message }, 503)
    console.error('[stt] 声の聞き取りに失敗:', error)
    return c.json({ error: '声を聞き取れませんでした。' }, 502)
  }
})

function isAskTurn(t: unknown): t is AskTurn {
  const o = t as Record<string, unknown> | null
  return typeof o?.question === 'string' && typeof o.answer === 'string'
}

/**
 * ページについての質問に答える。返事: { answer, box }（box は答えが話している場所。ページに対する 0〜1 の割合、なければ null）
 */
app.post('/api/ask', async (c) => {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  const question = typeof b?.question === 'string' ? b.question.trim() : ''
  if (
    !b ||
    typeof b.pageImage !== 'string' ||
    (b.detailImage !== undefined && typeof b.detailImage !== 'string') ||
    !isSize(b.pageWidth) ||
    !isSize(b.pageHeight) ||
    !question ||
    question.length > 500
  ) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: b.pageWidth, height: b.pageHeight }
  const pageText = typeof b.pageText === 'string' ? b.pageText.slice(0, 4000) : ''
  const focusText = typeof b.focusText === 'string' ? b.focusText.slice(0, 1500) : ''
  const history = Array.isArray(b.history) ? b.history.filter(isAskTurn).slice(-4) : []
  const startedAt = Date.now()
  const ms = client().messages.stream({
    model: askModel(),
    max_tokens: 4000,
    thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
    output_config: { effort: effort(), format: { type: 'json_schema', schema: ASK_SCHEMA } },
    system: ASK_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          imageBlock(b.pageImage),
          ...(typeof b.detailImage === 'string' ? [imageBlock(b.detailImage)] : []),
          { type: 'text', text: buildAskPrompt({ size, question, pageText, focusText, history }) },
        ],
      },
    ],
  })

  // 送る準備ができる前に届いた行は、ためておく
  const queued: string[] = []
  let write: ((line: string) => Promise<void>) | null = null
  const emit = (obj: object) => {
    const line = `${JSON.stringify(obj)}\n`
    if (write) void write(line)
    else queued.push(line)
  }

  // 答え（answer）は JSON の最初の欄なので、書いている途中から取り出して送る（ブラウザは届いた文から読み始める）
  let sentAnswer = ''
  let firstMs = 0
  ms.on('text', (_delta, snapshot) => {
    const answer = partialJsonString(snapshot, 'answer')
    if (answer === null || answer === sentAnswer) return
    if (!firstMs) firstMs = Date.now() - startedAt
    emit({ type: 'answer', text: answer.slice(sentAnswer.length) })
    sentAnswer = answer
  })

  // 最初の文字が届くまでに失敗したら（APIキーの間違いや混雑など）、ふつうのエラーとして返す
  try {
    await firstText(ms)
  } catch (error) {
    return c.json(...apiErrorResponse('ask', error))
  }

  c.header('Content-Type', 'application/x-ndjson; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  return stream(c, async (out) => {
    // ブラウザが質問をやめたら（別の場所を押したなど）、モデルへの依頼も止める
    out.onAbort(() => ms.abort())
    write = (line) => out.write(line).then(() => undefined)
    for (const line of queued.splice(0)) await out.write(line)
    try {
      const response = await ms.finalMessage()
      if (response.stop_reason === 'refusal') {
        emit({ type: 'done', answer: 'この質問には答えられません。', box: null })
        return
      }
      const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
      let parsed: { answer?: unknown; box?: unknown } = {}
      try {
        parsed = JSON.parse(json) as { answer?: unknown; box?: unknown }
      } catch {
        console.error('[ask] 返事の形が正しくありません:', json.slice(0, 200))
      }
      const answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : ''
      if (!answer) {
        emit({ type: 'error', error: '答えを作れませんでした。' })
        return
      }
      console.log(
        `[ask] first ${firstMs}ms / done ${Date.now() - startedAt}ms model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
      )
      emit({ type: 'done', answer, box: toBox(parsed.box, size) })
    } catch (error) {
      if (ms.aborted) return
      emit({ type: 'error', error: apiErrorResponse('ask', error)[0].error })
    }
  })
})

/**
 * 書きかけの JSON から、文字列の欄 key の、今まで書かれた分を取り出す（まだ欄が始まっていなければ null）。
 * 書きかけのエスケープ（\ や \u の途中）は、続きが届くまで含めない
 */
function partialJsonString(snapshot: string, key: string): string | null {
  const m = new RegExp(`"${key}"\\s*:\\s*"`).exec(snapshot)
  if (!m) return null
  let raw = ''
  for (let i = m.index + m[0].length; i < snapshot.length; i++) {
    const ch = snapshot[i]
    if (ch === '"') break
    if (ch === '\\') {
      const next = snapshot[i + 1]
      if (next === undefined) break
      if (next === 'u') {
        if (i + 6 > snapshot.length) break
        raw += snapshot.slice(i, i + 6)
        i += 5
        continue
      }
      raw += ch + next
      i++
      continue
    }
    raw += ch
  }
  try {
    return JSON.parse(`"${raw}"`) as string
  } catch {
    return null
  }
}

// ---------- 記号や式を含む行の読み方 ----------

/**
 * 記号や式を含む行を、音声合成でそのまま読める日本語に直させる（「(10 + 15) / 3 = 20」→「10たす15を3で割ると、20」）。
 * 上付き・下付きなど PDF の文字データで崩れる所を確かめられるよう、ページ全体の画像も見せる。
 * 返事: { speech: [{ text, speech }] }（直せた行だけ）
 */
app.post('/api/speech', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body.pageImage !== 'string' || !isSize(body.pageWidth) || !isSize(body.pageHeight)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: body.pageWidth, height: body.pageHeight }
  // 多すぎるときは先頭から
  const lines = (Array.isArray(body.lines) ? body.lines : [])
    .flatMap((l: unknown) => {
      const o = l as Record<string, unknown> | null
      return typeof o?.text === 'string' && isUnit(o.x) && isUnit(o.y) ? [{ text: o.text.slice(0, 300), x: o.x, y: o.y }] : []
    })
    .slice(0, 60)
  if (lines.length === 0) return c.json({ speech: [] })
  const startedAt = Date.now()
  try {
    const response = await client().messages.create(
      {
        model: model(),
        max_tokens: 6000,
        thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
        output_config: { effort: effort(), format: { type: 'json_schema', schema: SPEECH_SCHEMA } },
        system: SPEECH_SYSTEM_PROMPT,
        messages: [
          { role: 'user', content: [imageBlock(body.pageImage), { type: 'text', text: buildSpeechPrompt(size, lines) }] },
        ],
      },
      { signal: c.req.raw.signal, timeout: AI_LONG_TIMEOUT_MS },
    )
    if (response.stop_reason === 'refusal') return c.json({ speech: [] })
    const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    let parsed: { lines?: unknown } = {}
    try {
      parsed = JSON.parse(json) as { lines?: unknown }
    } catch {
      console.error('[speech] 返事の形が正しくありません:', json.slice(0, 200))
      return c.json({ error: '読み方を作れませんでした。' }, 502)
    }
    // 行の番号で、どの行の読み方かを決める（一部の行が抜けていても、ほかの行は使える）
    const speech = (Array.isArray(parsed.lines) ? parsed.lines : []).flatMap((r: unknown) => {
      const o = r as Record<string, unknown> | null
      const line = lines[(typeof o?.line === 'number' ? o.line : 0) - 1]
      const said = typeof o?.speech === 'string' ? o.speech.trim() : ''
      return line && said ? [{ text: line.text, speech: said }] : []
    })
    console.log(
      `[speech] ${Date.now() - startedAt}ms ${speech.length}/${lines.length}行 model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    return c.json({ speech })
  } catch (error) {
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    return c.json(...apiErrorResponse('speech', error))
  }
})

// ---------- 表を1行ずつ読む ----------

/**
 * 表を、1行ずつ声に出す文と、その行の範囲にする。順に読むとき、表の中を ▼ で1行ずつたどるのに使う。
 * 返事: { rows: [{ text, box }] }（box はページに対する 0〜1 の割合。分からなければ null）
 */
app.post('/api/table', async (c) => {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (
    !b ||
    typeof b.pageImage !== 'string' ||
    typeof b.detailImage !== 'string' ||
    !isSize(b.pageWidth) ||
    !isSize(b.pageHeight)
  ) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: b.pageWidth, height: b.pageHeight }
  const startedAt = Date.now()
  try {
    const response = await client().messages.create(
      {
        model: model(),
        max_tokens: 8000,
        thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
        output_config: { effort: effort(), format: { type: 'json_schema', schema: TABLE_SCHEMA } },
        system: TABLE_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [
              imageBlock(b.pageImage),
              imageBlock(b.detailImage),
              { type: 'text', text: `1枚目の画像の大きさは、横${size.width}ピクセル、縦${size.height}ピクセルです。赤い四角の表を、1行ずつ読み上げる文にしてください。` },
            ],
          },
        ],
      },
      { signal: c.req.raw.signal, timeout: AI_LONG_TIMEOUT_MS },
    )
    if (response.stop_reason === 'refusal') return c.json({ rows: [] })
    const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    let parsed: { rows?: unknown } = {}
    try {
      parsed = JSON.parse(json) as { rows?: unknown }
    } catch {
      console.error('[table] 返事の形が正しくありません:', json.slice(0, 200))
      return c.json({ error: '表を読めませんでした。' }, 502)
    }
    const rows = (Array.isArray(parsed.rows) ? parsed.rows : []).slice(0, 30).flatMap((r: unknown) => {
      const o = r as Record<string, unknown> | null
      const text = typeof o?.text === 'string' ? o.text.trim() : ''
      return text ? [{ text, box: toBox(o?.box, size) }] : []
    })
    console.log(
      `[table] ${Date.now() - startedAt}ms ${rows.length}行 model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    return c.json({ rows })
  } catch (error) {
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    return c.json(...apiErrorResponse('table', error))
  }
})
