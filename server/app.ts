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
  EXPLAIN_STEPS_SCHEMA,
  EXPLAIN_SUMMARY_SCHEMA,
  EXPLAIN_SYSTEM_PROMPT,
  FIGURE_KINDS,
  FIGURES_SCHEMA,
  ASK_SCHEMA,
  MATH_SCHEMA,
  TABLE_SCHEMA,
  TABLE_SYSTEM_PROMPT,
  MATH_SYSTEM_PROMPT,
  buildMathPrompt,
  buildReadRegionPrompt,
  type PageLine,
  ASK_SYSTEM_PROMPT,
  buildAskPrompt,
  type AskTurn,
  FIGURES_SYSTEM_PROMPT,
  buildFiguresPrompt,
  type ImageSize,
  STEPS_ONLY,
  SUMMARY_ONLY,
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
  /** true なら、クリックした位置ではなく、画像に描いた赤い四角の中をすべて書き起こす */
  region?: boolean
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
            { type: 'text', text: body.region ? buildReadRegionPrompt() : buildReadPrompt(body.x, body.y, body.unit) },
          ],
        },
      ],
    })

    if (response.stop_reason === 'refusal') {
      return c.json({ error: 'この部分は読み取れませんでした。' }, 422)
    }

    const text = withoutRemarks(
      response.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('')
        .trim(),
    )

    console.log(
      `[read] ${Date.now() - startedAt}ms model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    return c.json({ text })
  } catch (error) {
    return c.json(...apiErrorResponse('read', error))
  }
})

/** 書き起こしに混ざった、AI の断り書き（「見出しは赤い四角の外にあるため…」など）を除く。画像に描いた印は、資料には出てこない */
export function withoutRemarks(text: string): string {
  if (!/赤い(?:四角|丸|円|印|枠)/.test(text)) return text
  return text
    .split(/(?<=[。\n])/)
    .filter((s) => !/赤い(?:四角|丸|円|印|枠)|[12]枚目/.test(s))
    .join('')
    .trim()
}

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
  pageText?: string
}

const isUnit = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1
/** PDF から取り出した行の一覧。位置がおかしいものがあれば、番号がずれないよう、全体を使わない */
function pageLines(raw: unknown): PageLine[] {
  if (!Array.isArray(raw) || raw.length > 400) return []
  const lines = raw.flatMap((l: unknown) => {
    const o = l as Record<string, unknown> | null
    if (typeof o?.text !== 'string' || !['left', 'top', 'right', 'bottom'].every((k) => typeof o[k] === 'number' && Number.isFinite(o[k]))) return []
    const { left, top, right, bottom } = o as { left: number; top: number; right: number; bottom: number }
    return [{ text: o.text.slice(0, 200), left, top, right, bottom, formula: o.formula === true }]
  })
  return lines.length === raw.length ? lines : []
}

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
type Explanation = { kind: Kind; summary: string; bbox: Box | null }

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

/** モデルの答えた行の番号（1 から）を、0 からの番号にする。ない番号と重なりは除く */
function lineNumbers(raw: unknown, count: number): number[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((v): v is number => Number.isInteger(v) && v >= 1 && v <= count).map((v) => v - 1))]
}

function figureBox(raw: unknown, target: ExplainTarget, size: ImageSize): Box | null {
  // 範囲を選んだときは、選んだ範囲をそのまま枠にする
  if (target.type === 'rect') return { left: target.left, top: target.top, right: target.right, bottom: target.bottom }
  return toBox(raw, size)
}

/** くわしい説明の文を確かめて整える */
export function toSteps(raw: unknown, size: ImageSize): Step[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((s: unknown): Step[] => {
    const o = s as Record<string, unknown> | null
    const text = typeof o?.text === 'string' ? o.text.trim() : ''
    // 押した位置の印を、図の一部のように話してしまった文は使わない
    return text && !MARK_WORDS.test(text) ? [{ text, box: toBox(o?.box, size) }] : []
  })
}

/** 画像に描き足した印（capture.ts）のことを言っている言葉 */
const MARK_WORDS = /赤い?(?:丸|円|印)(?:の|が|は|で|を|に|付近)|指した(?:場所|位置|所)/

/** モデルの返した JSON を確かめて整える */
function toExplanation(raw: unknown, target: ExplainTarget, size: ImageSize): Explanation | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.summary !== 'string') return null
  const kind = FIGURE_KINDS.find((k) => k === r.kind) ?? 'other'
  return { kind, summary: r.summary.trim(), bbox: figureBox(r.box, target, size) }
}

/** 返事の文字の部分を JSON として読む。途切れていたら null */
function parseReply(response: Anthropic.Message): unknown {
  try {
    return JSON.parse(response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''))
  } catch {
    // max_tokens で途切れたときなど
    return null
  }
}

/** 書きかけの JSON から、配列の欄 key の、書き終わった要素（{…}）だけを取り出す */
export function finishedItems(snapshot: string, key: string): unknown[] {
  const m = new RegExp(`"${key}"\\s*:\\s*\\[`).exec(snapshot)
  if (!m) return []
  const out: unknown[] = []
  let depth = 0
  let start = -1
  let quoted = false
  for (let i = m.index + m[0].length; i < snapshot.length; i++) {
    const ch = snapshot[i]
    if (quoted) {
      if (ch === '\\') i++
      else if (ch === '"') quoted = false
    } else if (ch === '"') quoted = true
    else if (ch === '{' && depth++ === 0) start = i
    else if (ch === '}' && --depth === 0) {
      try {
        out.push(JSON.parse(snapshot.slice(start, i + 1)))
      } catch {
        return out
      }
    } else if (ch === ']' && depth === 0) break
  }
  return out
}

/** くわしい説明が要らないもの（書き起こしだけの文章と、何もない場所） */
const NO_STEPS: readonly Kind[] = ['text', 'none']

/**
 * 図を説明する。ひとこととくわしい説明を、別々に同時に頼む（SUMMARY_ONLY・STEPS_ONLY の説明を参照）。
 * 返事は1行1つの JSON（NDJSON）で、できたものから送る。
 * - {"type":"summary", kind, summary, bbox}: ひとことと図の範囲。先に送る
 * - {"type":"step", text, box}: くわしい説明の 1 文。書けたものから順に送る
 * - {"type":"done", kind, summary, bbox, steps}: くわしい説明までそろったら送る（step で送ったものも含む全部）
 * - {"type":"error", error}: 途中で失敗したとき
 */
app.post('/api/explain', async (c) => {
  const body: unknown = await c.req.json().catch(() => null)
  if (!isExplainRequest(body)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: body.pageWidth, height: body.pageHeight }
  const startedAt = Date.now()
  const stop = new AbortController()
  const prompt = buildExplainPrompt(body.target, size, typeof body.pageText === 'string' ? body.pageText.slice(0, 4000) : '')
  const messages = (only: string): Anthropic.MessageParam[] => [
    { role: 'user', content: [imageBlock(body.pageImage), imageBlock(body.detailImage), { type: 'text', text: prompt + only }] },
  ]
  const summarizing = client().messages.create(
    {
      model: model(),
      max_tokens: 4000,
      thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
      output_config: { effort: effort(), format: { type: 'json_schema', schema: EXPLAIN_SUMMARY_SCHEMA } },
      system: EXPLAIN_SYSTEM_PROMPT,
      messages: messages(SUMMARY_ONLY),
    },
    { signal: stop.signal },
  )
  const drafting = client().messages.stream(
    {
      model: model(),
      max_tokens: 8000,
      thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: EXPLAIN_STEPS_SCHEMA } },
      system: EXPLAIN_SYSTEM_PROMPT,
      messages: messages(STEPS_ONLY),
    },
    { signal: stop.signal, timeout: AI_LONG_TIMEOUT_MS },
  )
  // くわしい説明は、書けた文から順に送る（残りは、読んでいる間に届く）
  const drafted: Step[] = []
  let onStep: () => void = () => undefined
  let firstStepMs = 0
  drafting.on('text', (_delta, snapshot) => {
    const steps = toSteps(finishedItems(snapshot, 'steps'), size)
    if (steps.length <= drafted.length) return
    firstStepMs ||= Date.now() - startedAt
    drafted.push(...steps.slice(drafted.length))
    onStep()
  })
  const detailing = drafting.finalMessage()
  // ひとことを待つ間に失敗しても、だれも受け取っていない例外にしない（あとで受け取る）
  detailing.catch(() => undefined)
  c.req.raw.signal.addEventListener('abort', () => stop.abort(), { once: true })

  // ひとことが作れなかったら（APIキーの間違いや混雑など）、ふつうのエラーとして返す
  let first: Explanation | null
  try {
    const response = await summarizing
    if (response.stop_reason === 'refusal') {
      stop.abort()
      return c.json({ error: 'この部分は説明できませんでした。' }, 422)
    }
    first = toExplanation(parseReply(response), body.target, size)
  } catch (error) {
    stop.abort()
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    return c.json(...apiErrorResponse('explain', error))
  }
  if (!first) {
    stop.abort()
    console.error('[explain] 返事の形が正しくありません')
    return c.json({ error: '図の説明を作れませんでした。' }, 502)
  }
  const { kind, summary, bbox } = first
  const summaryMs = Date.now() - startedAt

  c.header('Content-Type', 'application/x-ndjson; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  return stream(c, async (out) => {
    // ブラウザが読み取りをやめたら（別の場所を押したなど）、モデルへの依頼も止める
    out.onAbort(() => stop.abort())
    const send = (obj: object) => out.write(`${JSON.stringify(obj)}\n`)
    await send({ type: 'summary', kind, summary, bbox })
    if (NO_STEPS.includes(kind)) {
      stop.abort()
      await send({ type: 'done', kind, summary, bbox, steps: [] })
      return
    }
    let sent = 0
    let sending = Promise.resolve()
    onStep = () => {
      for (; sent < drafted.length; sent++) {
        const step = drafted[sent]
        sending = sending.then(() => send({ type: 'step', ...step })).then(() => undefined)
      }
    }
    onStep()
    try {
      const response = await detailing
      await sending
      const steps = toSteps((parseReply(response) as Record<string, unknown> | null)?.steps, size)
      console.log(
        `[explain] summary ${summaryMs}ms / step1 ${firstStepMs}ms / done ${Date.now() - startedAt}ms ${body.target.type} ${kind} model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
      )
      if (response.stop_reason === 'refusal' || steps.length === 0) await send({ type: 'error', error: '図のくわしい説明を作れませんでした。' })
      else await send({ type: 'done', kind, summary, bbox, steps })
    } catch (error) {
      if (stop.signal.aborted) return
      await send({ type: 'error', error: apiErrorResponse('explain', error)[0].error })
    }
  })
})

// ---------- ページの図の範囲（順に読むとき用） ----------

/**
 * ページ全体の画像から、図（線や矢印で描いた図・グラフ・表・写真など）の範囲と、ページの要点のひとことを答えさせる。
 * ↓で順に読むとき、図の中のラベルをばらばらに読まず、図をまとめて説明するのに使う。
 * lines（PDF から取り出した行の一覧）を渡すと、図の部品になっている行の番号（0 から）も labels に入れる。
 * 返事: { figures: [{ kind, box, labels }], summary }（box はページに対する 0〜1 の割合）
 */
app.post('/api/figures', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body.pageImage !== 'string' || !isSize(body.pageWidth) || !isSize(body.pageHeight)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: body.pageWidth, height: body.pageHeight }
  const lines = pageLines(body.lines)
  const startedAt = Date.now()
  try {
    const response = await client().messages.create(
      {
        model: model(),
        max_tokens: 4000,
        thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
        output_config: { effort: effort(), format: { type: 'json_schema', schema: FIGURES_SCHEMA } },
        system: FIGURES_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [imageBlock(body.pageImage), { type: 'text', text: buildFiguresPrompt(size, lines) }],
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
          return box ? [{ kind: typeof o?.kind === 'string' ? o.kind : 'other', box, labels: lineNumbers(o?.labels, lines.length) }] : []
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

// ---------- 式の書き起こし ----------

/**
 * ページの中の式を、まとまりごとに書き起こさせる。PDF の文字データは、式の添え字が別の字に化け、分数や行列がばらばらなので、
 * ページの画像を見せて読ませる。行の一覧（lines）は、どの行がどのまとまりに入るかを番号で答えさせるために渡す。
 * 返事: { items: [{ lines, text, say }] }（lines は行の番号（0 から）。text・say の中の式は $…$ の LaTeX。say は空のことが多い）
 */
app.post('/api/math', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  const lines = pageLines(body?.lines)
  if (!body || typeof body.pageImage !== 'string' || !isSize(body.pageWidth) || !isSize(body.pageHeight)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  if (lines.length === 0) return c.json({ items: [] })
  const size = { width: body.pageWidth, height: body.pageHeight }
  const startedAt = Date.now()
  try {
    const response = await client().messages.create(
      {
        model: model(),
        max_tokens: 8000,
        thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
        output_config: { effort: effort(), format: { type: 'json_schema', schema: MATH_SCHEMA } },
        system: MATH_SYSTEM_PROMPT,
        messages: [
          { role: 'user', content: [imageBlock(body.pageImage), { type: 'text', text: buildMathPrompt(size, lines) }] },
        ],
      },
      { signal: c.req.raw.signal, timeout: AI_LONG_TIMEOUT_MS },
    )
    if (response.stop_reason === 'refusal') return c.json({ items: [] })
    const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    let parsed: { items?: unknown } = {}
    try {
      parsed = JSON.parse(json) as { items?: unknown }
    } catch {
      console.error('[math] 返事の形が正しくありません:', json.slice(0, 200))
      return c.json({ error: '式を書き起こせませんでした。' }, 502)
    }
    const used = new Set<number>()
    const items = (Array.isArray(parsed.items) ? parsed.items : []).flatMap((r: unknown) => {
      const o = r as Record<string, unknown> | null
      const text = typeof o?.text === 'string' ? o.text.trim() : ''
      // 2 つのまとまりに入った行は、先のほうのものとする
      const own = lineNumbers(o?.lines, lines.length).filter((n) => !used.has(n))
      if (!text || own.length === 0) return []
      own.forEach((n) => used.add(n))
      return [{ lines: own, text, say: typeof o?.say === 'string' ? o.say.trim() : '' }]
    })
    console.log(
      `[math] ${Date.now() - startedAt}ms ${items.length}個 ${lines.length}行 model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    return c.json({ items })
  } catch (error) {
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    return c.json(...apiErrorResponse('math', error))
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
