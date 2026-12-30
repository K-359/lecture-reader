/**
 * API の中身。Node で動かす開発用（node.ts）と、Cloudflare Workers で動かす公開用（worker.ts）の両方から使う。
 * 環境変数は読み込み時ではなく使うときに読む（Node では .env を読む前に、このファイルが読み込まれるため）。
 */
import Anthropic from '@anthropic-ai/sdk'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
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
  buildGistPrompt,
  GIST_SCHEMA,
  GIST_SYSTEM_PROMPT,
  type GistItem,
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
  isTicks,
  timeTable,
  LECTURE_CHECK,
  LECTURE_TIME_TABLE,
  hasTimeTable,
  lectureSchema,
  LECTURE_SYSTEM_PROMPT,
  type LectureFormula,
  buildLecturePrompt,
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

/**
 * ほかのサイトのページから呼ばれたら断る（ログイン済みのブラウザや、開発中の PC を使って、料金のかかる API を勝手に使われないように）。
 * ブラウザは、だれのページからの依頼かを Origin と Sec-Fetch-Site で必ず伝え、ページの側では書き換えられない
 */
app.use('/api/*', async (c, next) => {
  const origin = c.req.header('Origin')
  const site = c.req.header('Sec-Fetch-Site')
  const own = c.req.header('Host') ?? new URL(c.req.url).host
  // どのサイトか分からない Origin（'null'）も、自分のページではない
  const foreign = origin !== undefined && origin !== `http://${own}` && origin !== `https://${own}`
  if (foreign || site === 'cross-site' || site === 'same-site') return c.json({ error: 'このアプリの画面から使ってください。' }, 400)
  await next()
})

/**
 * 受け取る大きさの上限（バイト）。画像は長い辺 1568px の JPEG を 2 枚まで送るので、いちばん重い写真でも 6MB ほど。
 * 読み上げは 1000 文字まで、声は 60 秒まで
 */
const MAX_BODY = 12 * 1024 * 1024
const MAX_TTS_BODY = 32 * 1024
const limitTo = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ error: '送るデータが大きすぎます。' }, 413) })
const [limitAny, limitTts, limitStt] = [limitTo(MAX_BODY), limitTo(MAX_TTS_BODY), limitTo(STT_MAX_BYTES)]
app.use('/api/*', (c, next) => (c.req.path === '/api/tts' ? limitTts : c.req.path === '/api/stt' ? limitStt : limitAny)(c, next))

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
  // 式の書き起こしで、入れないものに当たると気づいたときの独り言
  if (/(?:なので|ため)、?(?:除く|除外|省く|入れない|書かない)|図の中の字(?:は|なので)/.test(text)) return ''
  // 式を組み立てずに、部品の記号だけを 1 行ずつ並べたもの。その行は、あとで画像から読み直す
  const lines = text.split('\n').filter((s) => s.trim())
  if (lines.length >= 3 && lines.every((s) => /^\s*\$[^$=+\s]{1,12}\$\s*$/.test(s))) return ''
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
  /** 図の中の字と、その範囲（PDF から取り出したもの） */
  words?: unknown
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

/** 塗ったマスの時刻を言っている文（「時刻5に到着」「2から6まで」「3マス」） */
const TIME_SPAN = /時刻\s*\d|\d+\s*(?:時(?!間)|から|〜|まで|マス)/

/** 図の中の部品を数えた言葉。数え間違えやすく、なくても通じるので、数だけを除く */
const COUNT = '(?:\\d+|[一二三四五六七八九十])'
const PART = '(?:[上下左右]向きの|黒い|赤い|青い|黄色い)?(?:点|丸|円|矢印|線|直線|スレッド|棒|帯|柱|三角|四角|マス)'
const COUNT_BEFORE = new RegExp(`${COUNT}(?:つ|個|本|点)の(?=${PART})`, 'g')
const COUNT_AFTER = new RegExp(`(${PART})(?:が)?${COUNT}(?:つ|個|本)(?=[です、。でとが])`, 'g')
export const withoutCounts = (text: string): string => text.replace(COUNT_BEFORE, '').replace(COUNT_AFTER, '$1')

/** 向かい合う矢印と決めつけた文。交わっただけの線を、両向きの矢印と見間違えやすい */
const BOTH_WAYS = /両向き|双方向|両方向|両矢印|向きの両方|互いに(?:行き来|向き合)/

/**
 * くわしい説明の文を確かめて整える。source は、図とページに字で書かれていること。
 * noTimes: 時刻をマスで表した表（timeTable）。塗ったマスの時刻は、画像を見せても何度も読み違えるので、時刻を言う文は使わない
 */
export function toSteps(raw: unknown, size: ImageSize, source = '', noTimes = false): Step[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((s: unknown): Step[] => {
    const o = s as Record<string, unknown> | null
    const text = typeof o?.text === 'string' ? withoutCounts(plainSymbols(o.text.trim().replace(MARK_FRAME, '').replace(MARK_PLACE, 'ここは、').trim())) : ''
    // 押した位置の印を、図の一部のように話してしまった文は使わない
    if (!text || MARK_WORDS.test(text) || (noTimes && TIME_SPAN.test(text)) || (BOTH_WAYS.test(text) && !BOTH_WAYS.test(source))) return []
    return [{ text, box: toBox(o?.box, size) }]
  })
}

/**
 * 時刻をマスで表した表の説明を、図の中の字だけから作る。塗ったマスの時刻や切り替わる理由は、AI が何度も読み違えるので言わない。
 * 行の名前と見出しの長さ、マスの中の言葉の付いた字、右端の列の値を言う。言えることが少なければ null（AI の説明を使う）。
 * 入りきらない表は、下に続きを書くことがある。目盛りの行がもう一度出てきたら、そこで分け、行の名前は上の表のものを使う
 */
export function timeTableSteps(all: PageLine[][], names: string[] = []): Step[] | null {
  const next = all.findIndex((row, i) => i > 0 && isTicks(row))
  const rows = next < 0 ? all : all.slice(0, next)
  const BARE = /^[\d.\s]*$/
  const clean = (t: string) => t.replace(/[●○•]/g, ' ').replace(/\s+/g, ' ').trim()
  const head = clean(rows[0].map((w) => w.text).join(' '))
  const column = /([^\s\d・.…]+)$/.exec(head)?.[1] ?? ''
  const named = names.length === 0 && !/^\d/.test(head)
  const lines = rows.slice(1).flatMap((row, i) => {
    let cells = row.map((w) => clean(w.text)).filter(Boolean)
    // 凡例（「●:到着」）
    if (cells.length === 0 || /^[:：]/.test(cells[0])) return []
    let result = ''
    if (column) {
      // 右端の値が、間のマスの数字と 1 つにつながって取り出されていることがある。式なら、答えだけにする
      result = /(\d+(?:\.\d+)?)$/.exec(cells[cells.length - 1])?.[1] ?? cells[cells.length - 1]
      cells = cells.slice(0, -1)
    }
    let name = names[i] ?? `${i + 1}行目`
    let length = ''
    if (named && cells.length > 0) {
      const m = /^([^(（]+?)\s*[(（]\s*([^:：()（）]+)[:：]\s*([^()（）]+)[)）]\s*(.*)$/.exec(cells[0])
      name = m ? m[1] : cells[0].split(' ')[0]
      length = m ? `${m[2]}${m[3]}` : ''
      cells = [m ? m[4] : cells[0].split(' ').slice(1).join(' '), ...cells.slice(1)]
    }
    const parts = cells.flatMap((x) => x.split(' ')).filter(Boolean)
    const box = { left: Math.min(...row.map((w) => w.left)), top: Math.min(...row.map((w) => w.top)), right: Math.max(...row.map((w) => w.right)), bottom: Math.max(...row.map((w) => w.bottom)) }
    // 言葉の付いていない数字だけなら、何の数字か分からないので言わない
    return [{ name, length, parts: parts.some((x) => !BARE.test(x)) ? parts : [], result, box }]
  })
  if (lines.length < 2) return null
  const rest = next < 0 ? [] : timeTableSteps(all.slice(next), all.slice(next + 1).length === lines.length ? lines.map((l) => l.name) : [])
  if (!rest) return null
  if (rest.length > 0) rest[0] = { ...rest[0], text: `表の続きです。${rest[0].text}` }
  const around = {
    left: Math.min(...lines.map((l) => l.box.left)),
    top: Math.min(...lines.map((l) => l.box.top)),
    right: Math.max(...lines.map((l) => l.box.right)),
    bottom: Math.max(...lines.map((l) => l.box.bottom)),
  }
  const steps: Step[] = []
  const plain = lines.filter((l) => l.length && l.parts.length === 0)
  if (plain.length > 0) steps.push({ text: `${plain.map((l) => `${l.name}は${l.length}`).join('、')}です。`, box: around })
  for (const l of lines) if (l.parts.length > 0) steps.push({ text: `${l.name}は${l.length && `${l.length}で、`}左から順に、${l.parts.join('、')}です。`, box: l.box })
  const results = lines.filter((l) => l.result)
  if (results.length > 0) {
    const right = Math.max(...rows.flat().map((w) => w.right))
    steps.push({ text: `右端の${column}は、${results.map((l) => `${l.name}が${l.result}`).join('、')}です。`, box: { ...around, left: Math.max(around.left, right - 0.2), right } })
  }
  steps.push(...rest)
  return steps.length > 0 ? steps : null
}

const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff]/g
const japanese = (s: string) => s.match(JAPANESE)?.length ?? 0

/** 折り返した行をつなげて、1 つの文にする（吹き出しや枠の中の文は、行ごとに分かれて取り出される） */
function paragraphs(words: PageLine[]): PageLine[] {
  const out: (PageLine & { height: number })[] = []
  for (const w of [...words].sort((a, b) => a.top - b.top)) {
    const height = w.bottom - w.top
    const above = out.find(
      (o) =>
        w.top > o.top && w.top - o.bottom < height * 0.6 && Math.abs(o.height - height) < height * 0.2 && w.left < o.right && w.right > o.left &&
        // 同じ枠の文は、左か中央がそろっている
        (Math.abs(w.left - o.left) < 0.03 || Math.abs(w.left + w.right - o.left - o.right) < 0.04) &&
        !/[。．!！?？]\s*$/.test(o.text) && !/^\s*[•・●○■①-⑳]/.test(w.text),
    )
    if (!above) out.push({ ...w, height })
    else {
      above.text += w.text
      above.left = Math.min(above.left, w.left)
      above.right = Math.max(above.right, w.right)
      above.bottom = Math.max(above.bottom, w.bottom)
      above.formula ||= w.formula
    }
  }
  return out
}

/** 文として終わっていない切れはし（助詞や読点で終わる・助詞で始まる）と、凡例の札（「:待機中」） */
const FRAGMENT = /(?:[、,，をがにはのとでも:：]|から|まで|より|により)\s*$|^\s*(?:[:：=→⇒)）、,，。]|を|が|により)/

/**
 * 図の中に文として書かれているのに、説明 told に出てこなかった言葉を、最後に言う文にする。
 * 図の中の行は本文としては読まないので、説明で落とすと、だれにも読まれなくなる
 */
export function untold(words: PageLine[], told: string): Step[] {
  const plain = (s: string) => s.replace(/[\s、。，．,.「」『』()（）!！?？:：・•→]/g, '')
  const said = plain(told)
  const left = paragraphs(words).filter((w) => {
    const own = plain(w.text)
    // プログラムの行は、読む順のほうで読む
    if (w.formula || japanese(w.text) < 8 || /[;{}]/.test(w.text) || FRAGMENT.test(w.text)) return false
    // 目盛りや表のマスを 1 行に並べたもの（「0 1 2 3 …」）は、聞いても分からない
    if (japanese(w.text) < own.length * 0.6 || (w.text.match(/\d+/g)?.length ?? 0) >= 4) return false
    // 「横取り（プリエンプション）」は、かっこの前の言葉を言っていれば、もう伝わっている
    const head = plain(w.text.replace(/[(（].*$/, ''))
    if (head.length >= 2 && head.length < own.length && said.includes(head)) return false
    let hit = 0
    for (let i = 0; i + 2 <= own.length; i++) if (said.includes(own.slice(i, i + 2))) hit++
    return hit / (own.length - 1) < 0.4
  })
  if (left.length === 0 || left.length > 4) return []
  const box = {
    left: Math.min(...left.map((w) => w.left)),
    top: Math.min(...left.map((w) => w.top)),
    right: Math.max(...left.map((w) => w.right)),
    bottom: Math.max(...left.map((w) => w.bottom)),
  }
  // 他人の資料を読み上げるような「〜とあります」は付けず、講師の補足として、その文をそのまま言う
  return [{ text: `補足です。${left.map((w) => `${w.text.replace(/^\s*[•・]\s*/, '').replace(/[。.．]\s*$/, '')}。`).join('')}`, box }]
}

/** 選んだ範囲に描き足した四角のことを言っている、文の頭の言葉（「赤枠の中は、」）。続きは使える。「赤い四角は、」だけなら、図の中の赤い四角のこともあるので外さない */
const MARK_FRAME = /^赤い?(?:(?:枠|四角)(?:の?[内中]|の範囲|の部分|で囲んだ[^、]{1,6})|枠)(?:は|では|には|の)、?/

/**
 * 「赤い丸のところは、〜です」のように、押した位置の印（capture.ts）で場所を言った、文の頭の言葉。
 * 続きは、押した所の正しい説明なので、「ここは、」に言いかえて使う（文ごと捨てると、説明が 1 文だけのとき、何も残らない）
 */
const MARK_PLACE = /^赤い?(?:丸|円|印)(?:の?(?:ところ|所|あたり|辺り|付近|部分|位置|場所|中)|で(?:囲ん|示し|指し)[だた](?:の|ところ|所|部分|場所|あたり))は、?/

/** 画像に描き足した印（capture.ts）のことを言っている言葉 */
const MARK_WORDS = /赤い?(?:丸|円|印)(?:の|が|は|で|を|に|付近)|指した(?:場所|位置|所)/

/** モデルの返した JSON を確かめて整える */
function toExplanation(raw: unknown, target: ExplainTarget, size: ImageSize): Explanation | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.summary !== 'string') return null
  const kind = FIGURE_KINDS.find((k) => k === r.kind) ?? 'other'
  return { kind, summary: withoutCounts(plainSymbols(r.summary.replace(MARK_FRAME, '').trim())), bbox: figureBox(r.box, target, size) }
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
  const words = pageLines(body.words)
  const pageText = typeof body.pageText === 'string' ? body.pageText.slice(0, 4000) : ''
  const source = `${words.map((w) => w.text).join('\n')}\n${pageText}`
  const schedule = body.target.type === 'rect' ? timeTable(words) : null
  const noTimes = schedule !== null
  /** 図の中の字だけから作れた説明。あれば、くわしい説明を AI に頼まない */
  const ready = schedule && timeTableSteps(schedule)
  const prompt = buildExplainPrompt(body.target, size, { pageText, words })
  const messages = (only: string): Anthropic.MessageParam[] => [
    {
      role: 'user',
      content: [
        { type: 'text', text: '1枚目（ページ全体）:' },
        imageBlock(body.pageImage),
        { type: 'text', text: body.target.type === 'rect' ? '2枚目（説明する図。これだけを説明する）:' : '2枚目（指した場所の拡大）:' },
        imageBlock(body.detailImage),
        { type: 'text', text: prompt + only },
      ],
    },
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
  const drafting = ready ? null : client().messages.stream(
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
  drafting?.on('text', (_delta, snapshot) => {
    const steps = toSteps(finishedItems(snapshot, 'steps'), size, source, noTimes)
    if (steps.length <= drafted.length) return
    firstStepMs ||= Date.now() - startedAt
    drafted.push(...steps.slice(drafted.length))
    onStep()
  })
  const detailing = drafting?.finalMessage()
  // ひとことを待つ間に失敗しても、だれも受け取っていない例外にしない（あとで受け取る）
  detailing?.catch(() => undefined)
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
    if (ready || !detailing) {
      const steps = ready ?? []
      for (const step of steps) await send({ type: 'step', ...step })
      console.log(`[explain] summary ${summaryMs}ms / 図の中の字だけで説明 ${steps.length}文 ${kind}`)
      await send({ type: 'done', kind, summary, bbox, steps })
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
      const steps = toSteps((parseReply(response) as Record<string, unknown> | null)?.steps, size, source, noTimes)
      if (steps.length > 0) {
        const left = untold(words, [summary, ...steps.map((s) => s.text), body.pageText ?? ''].join(''))
        for (const step of left) await send({ type: 'step', ...step })
        steps.push(...left)
      }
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
 * 読む順（reading）と題（title）も、行の番号で答えさせる。
 * 返事: { figures: [{ kind, box, labels }], summary, title: number[], reading: ({ figure } | { lines })[] }（box はページに対する 0〜1 の割合。番号は 0 から）
 */
app.post('/api/figures', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body.pageImage !== 'string' || !isSize(body.pageWidth) || !isSize(body.pageHeight)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: body.pageWidth, height: body.pageHeight }
  const given = pageLines(body.lines)
  // 左右の段の行が高さの順に混ざっていると、「9-13」のような番号の範囲に、隣の段の行が入る。段ごとに並べ直して番号を付ける
  const order = columnOrder(given)
  const lines = order.map((n) => given[n])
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
    if (response.stop_reason === 'refusal') return c.json({ figures: [], summary: '', title: [], reading: [] })
    const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    let parsed: { figures?: unknown; summary?: unknown; title?: unknown; reading?: unknown } = {}
    try {
      parsed = JSON.parse(json) as typeof parsed
    } catch {
      console.error('[figures] 返事の形が正しくありません', `${json.length}文字`)
      return c.json({ error: '図の範囲を取れませんでした。' }, 502)
    }
    const found = Array.isArray(parsed.figures)
      ? parsed.figures.map((f: unknown): FoundFigure | null => {
          const o = f as Record<string, unknown> | null
          const box = toBox(o?.box, size)
          return box && { kind: typeof o?.kind === 'string' ? o.kind : 'other', box, labels: lineNumbers(o?.labels, lines.length) }
        })
      : []
    const { figures, numbers } = distinctFigures(found)
    console.log(
      `[figures] ${Date.now() - startedAt}ms ${figures.length}個 model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
    const labels = new Set(figures.flatMap((f) => (f.kind === 'formula' ? [] : f.labels)))
    const title = titleLines(parsed.title, lines)
    const reading = titleFirst(readingOrder(parsed.reading, numbers, lines.length, labels), title, lines)
    // 番号を、受け取った一覧の番号に戻す
    const back = (ns: number[]) => ns.map((n) => order[n])
    return c.json({
      figures: figures.map((f) => ({ ...f, labels: back(f.labels) })),
      summary,
      title: back(title),
      reading: reading.map((r) => ('lines' in r ? { lines: back(r.lines) } : r)),
    })
  } catch (error) {
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    return c.json(...apiErrorResponse('figures', error))
  }
})

type FoundFigure = { kind: string; box: Box; labels: number[] }
type ReadingPart = { figure: number } | { lines: number[] }

/** b のうち、a に重なっている割合 */
function insideRatio(b: Box, a: Box): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left)
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
  return w > 0 && h > 0 ? (w * h) / ((b.right - b.left) * (b.bottom - b.top)) : 0
}

/**
 * 同じ図を 2 回答えたり、図の一部（凡例・吹き出し）を別の図としても答えたりしたものを、1 つにまとめる（同じ説明を 2 回聞かせないため）。
 * numbers は、答えの中の図の番号（1 から）→ 返す一覧の番号（0 から）
 */
export function distinctFigures(found: (FoundFigure | null)[]): { figures: FoundFigure[]; numbers: Map<number, number> } {
  const figures: FoundFigure[] = []
  const numbers = new Map<number, number>()
  found.forEach((f, i) => {
    if (!f) return
    const at = figures.findIndex((o) => (o.kind === 'formula') === (f.kind === 'formula') && Math.max(insideRatio(f.box, o.box), insideRatio(o.box, f.box)) > 0.75)
    if (at < 0) {
      numbers.set(i + 1, figures.push(f) - 1)
      return
    }
    const o = figures[at]
    const big = insideRatio(f.box, o.box) >= insideRatio(o.box, f.box) ? o : f
    const box = { left: Math.min(o.box.left, f.box.left), top: Math.min(o.box.top, f.box.top), right: Math.max(o.box.right, f.box.right), bottom: Math.max(o.box.bottom, f.box.bottom) }
    figures[at] = { kind: big.kind, box, labels: [...new Set([...o.labels, ...f.labels])] }
    numbers.set(i + 1, at)
  })
  return { figures, numbers }
}

/** 文とみなす行の、かな・漢字の数 */
const SENTENCE_CHARS = 8
/** 文の行がこれより少ない所は、図や式の部品が並んでいるだけなので、段とはみなさない */
const SENTENCE_SHARE = 0.15

/**
 * 行を、左右の段ごとにまとめて並べた順（番号の並び）。一覧は高さの順なので、段組みのページでは左右の行が交互になっている。
 * 段とみなすのは、どの行もまたがない縦の空きの両側に、文の行が 2 つ以上ずつ並んでいる所だけ（式の部品や、項目名と値の並びは動かさない）
 */
export function columnOrder(lines: PageLine[]): number[] {
  const arrange = (ns: number[]): number[] => {
    let best: { run: number[]; x: number } | null = null
    for (let x = 0.25; x <= 0.75; x += 0.01) {
      let run: number[] = []
      const runs = [run]
      for (const n of ns) {
        if (lines[n].left < x && lines[n].right > x) runs.push((run = []))
        else run.push(n)
      }
      for (const r of runs) {
        const texts = r.filter((n) => japanese(lines[n].text) >= SENTENCE_CHARS)
        const onLeft = texts.filter((n) => lines[n].right <= x).length
        if (onLeft >= 2 && texts.length - onLeft >= 2 && texts.length >= r.length * SENTENCE_SHARE && r.length > (best?.run.length ?? 0)) best = { run: r, x }
      }
    }
    if (!best) return ns
    const { run, x } = best
    const from = ns.indexOf(run[0])
    return [
      ...arrange(ns.slice(0, from)),
      ...arrange(run.filter((n) => lines[n].right <= x)),
      ...arrange(run.filter((n) => lines[n].right > x)),
      ...arrange(ns.slice(from + run.length)),
    ]
  }
  return arrange(lines.map((_, n) => n).sort((a, b) => lines[a].top - lines[b].top || a - b))
}

/** 番号の代わりに、題の文字を答えていたら（「練習4-5」など。そのまま番号とみなすと、4〜5 行目になる）、その字の行 */
function linesNamed(raw: string, lines: PageLine[]): number[] {
  const plain = (s: string) => s.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')
  const name = plain(raw)
  return lines.flatMap((l, n) => (l.top < 0.3 && plain(l.text).length >= 2 && name.includes(plain(l.text)) ? [n] : []))
}

/** 題の行。題と本文をまとめて答えていたら、箇条書きや文の手前まで */
export function titleLines(raw: unknown, lines: PageLine[]): number[] {
  const title = typeof raw === 'string' && /\p{L}/u.test(raw) ? linesNamed(raw, lines) : lineRange(raw, lines.length)
  const body = title.findIndex((n, i) => i > 0 && /^\s*[•・●○■①-⑳]|[。．.]\s*$/.test(lines[n].text))
  return body < 0 ? title : title.slice(0, body)
}

/** 題を最初に読む。題をほかの行とまとめて答えていたら、題だけを取り出す */
function titleFirst(reading: ReadingPart[], title: number[], lines: PageLine[]): ReadingPart[] {
  // ページの上のほうにないものは、題の答え間違いかもしれないので動かさない
  if (title.length === 0 || reading.length === 0 || title.some((n) => lines[n].top > 0.25)) return reading
  const rest = reading.flatMap((r): ReadingPart[] => {
    if (!('lines' in r)) return [r]
    const own = r.lines.filter((n) => !title.includes(n))
    return own.length ? [{ lines: own }] : []
  })
  return [{ lines: title }, ...rest]
}

/** 「3」「5-8」「2,4-6」のような行の番号（1 から）を、0 からの番号の並びにする */
export function lineRange(raw: unknown, count: number): number[] {
  if (typeof raw !== 'string') return []
  const out = new Set<number>()
  for (const m of raw.matchAll(/(\d+)(?:\s*[-–~〜]\s*(\d+))?/g)) {
    const from = Number(m[1])
    const to = Math.min(count, Number(m[2] ?? m[1]))
    for (let n = Math.max(1, from); n <= to; n++) out.add(n - 1)
  }
  return [...out]
}

/**
 * 読む順の答え（["1-2", "F1", "5"] など）を確かめて整える。同じ行と同じ図は、先に出てきた 1 回だけにする。
 * 本文の行の範囲に、図の部品の行 labels が挟まっていたら、部品のほうは除く（図の説明で話す）
 */
export function readingOrder(raw: unknown, figures: Map<number, number>, count: number, labels: Set<number> = new Set()): ReadingPart[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const fresh = (key: string) => !seen.has(key) && Boolean(seen.add(key))
  return raw.flatMap((r: unknown): ReadingPart[] => {
    if (typeof r !== 'string') return []
    const f = /^\s*F\s*(\d+)/i.exec(r)
    if (f) {
      const figure = figures.get(Number(f[1]))
      return figure !== undefined && fresh(`F${figure}`) ? [{ figure }] : []
    }
    const all = lineRange(r, count)
    const own = all.some((n) => !labels.has(n)) ? all.filter((n) => !labels.has(n)) : all
    const lines = own.filter((n) => fresh(String(n)))
    return lines.length ? [{ lines }] : []
  })
}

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
 * ページについての質問に答える。返事は 1 行 1 つの JSON（NDJSON）。
 * - {"type":"answer", text}: 答えの続き。書いている途中から送る
 * - {"type":"place", start, lines, box}: 答えの start 文字目からの文が話している場所。lines は行の番号（0 から）、box は行では表せない場所（なければ null）
 * - {"type":"done", answer, places}: 最後まで書けた。答えと場所の全部
 * - {"type":"error", error}: 途中で失敗した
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
  const lines = pageLines(b.lines)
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
          { type: 'text', text: buildAskPrompt({ size, question, pageText, focusText, history, lines }) },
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

  // 答えの文は、書いている途中から取り出して送る（ブラウザは届いた文から読み始める）。場所は、その文より先に送る
  let sentAnswer = ''
  let sentPlaces = 0
  let firstMs = 0
  ms.on('text', (_delta, snapshot) => {
    const { answer, places } = answerSoFar(snapshot, size, lines.length)
    // 前の版の画面は place を知らず、失敗とみなすので、行の一覧を送ってきた画面にだけ送る
    if (Array.isArray(b.lines)) for (; sentPlaces < places.length; sentPlaces++) emit({ type: 'place', ...places[sentPlaces] })
    if (answer.length > sentAnswer.length) {
      if (!firstMs) firstMs = Date.now() - startedAt
      emit({ type: 'answer', text: answer.slice(sentAnswer.length) })
      sentAnswer = answer
    }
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
        emit({ type: 'done', answer: 'この質問には答えられません。', places: [] })
        return
      }
      const json = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
      const { answer, places } = answerSoFar(json, size, lines.length)
      if (!answer.trim()) {
        console.error('[ask] 返事の形が正しくありません', `${json.length}文字`)
        emit({ type: 'error', error: '答えを作れませんでした。' })
        return
      }
      console.log(
        `[ask] first ${firstMs}ms / done ${Date.now() - startedAt}ms model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
      )
      emit({ type: 'done', answer, places })
    } catch (error) {
      if (ms.aborted) return
      emit({ type: 'error', error: apiErrorResponse('ask', error)[0].error })
    }
  })
})

/** 答えの start 文字目からの文が話している場所 */
type AnswerPlace = { start: number; lines: number[]; box: Box | null }

/**
 * 書きかけの答えから、今までに書けた文と、文の前に付けた場所の印（⟦5,6⟧・⟦box 左,上,右,下⟧・⟦⟧）を取り出す。印は声にしない。
 * 続きが届いても、前に取り出した分は変わらない（書きかけの印は、閉じるまで待つ）
 */
export function answerSoFar(snapshot: string, size: ImageSize, count: number): { answer: string; places: AnswerPlace[] } {
  const raw = partialJsonString(snapshot, 'answer') ?? ''
  const open = raw.lastIndexOf('⟦')
  const whole = open > raw.lastIndexOf('⟧') ? raw.slice(0, open) : raw
  let answer = ''
  const places: AnswerPlace[] = []
  whole.split(/⟦([^⟦⟧]*)⟧/).forEach((part, i) => {
    if (i % 2 === 0) {
      answer += answer ? part : part.trimStart()
      return
    }
    const numbers = (part.match(/\d+/g) ?? []).map(Number)
    const box = /box/.test(part)
    places.push({ start: answer.length, lines: box ? [] : lineNumbers(numbers, count), box: box ? toBox(numbers, size) : null })
  })
  return { answer: answer.replace(/[⟦⟧]/g, ''), places }
}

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
      console.error('[math] 返事の形が正しくありません', `${json.length}文字`)
      return c.json({ error: '式を書き起こせませんでした。' }, 502)
    }
    const used = new Set<number>()
    const items = (Array.isArray(parsed.items) ? parsed.items : []).flatMap((r: unknown) => {
      const o = r as Record<string, unknown> | null
      const text = typeof o?.text === 'string' ? withoutRemarks(spacedTex(o.text.trim())) : ''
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

// ---------- 式・コードを意味で読む ----------

/** 「p^\\topx」のように、転置の印に次の字をくっつけて書いたもの（知らない命令になり、読めない）を離す */
const spacedTex = (s: string) => s.replace(/\\(top|intercal)(?=[A-Za-z])/g, '\\$1 ')

/** 番号の付いた記号（「x[n]」「\hat{w}_0[t-1]」）。1 つ目が記号、2 つ目が番号 */
const INDEXED = /^\s*((?:\\hat\{[A-Za-z]\}|[A-Za-z])(?:_(?:[A-Za-z0-9]|\{[^{}]*\}))?)\s*\[([^[\]]{1,8})\]\s*$/

/** 確率を 1 つだけ書いたもの（「\Pr(A|B)」「P(y) = 0.3」）。1 が中身、2 が条件、3 が値 */
const PROBABILITY = /^\s*(?:\\Pr|\\(?:mathrm|text)\{Pr?\}|Pr|P)\s*(?:\\left)?\(([^()|]+?)(?:(?:\\mid|\\middle\||\|)([^()|]+?))?(?:\\right)?\)\s*(?:=\s*(\d+(?:\.\d+)?)\s*)?$/
/** $ で囲まずに書いた条件付き確率 */
const BARE_PROBABILITY = /(?<![A-Za-z\\$])Pr?\(([^()|$、。]{1,24})\|([^()|$、。]{1,24})\)/g

/** 確率の中身を、声の文に入れる形にする。日本語はそのまま、記号は $ で囲む。「s_1 → s_2」は「s_1 から s_2 と進む」 */
function event(tex: string): string {
  const plain = tex.replace(/\\(?:text|mathrm|textbf)\s*\{([^{}]*)\}/g, '$1').trim()
  const steps = plain.split(/\s*(?:\\(?:rightarrow|to)(?![A-Za-z])|→)\s*/)
  const one = (s: string) => (/^[\u3040-\u30ff\u3400-\u9fff]+$/.test(s) ? s : `$${s}$`)
  return steps.length > 1 ? `${one(steps[0])} から ${steps.slice(1).map(one).join('、')} と進む` : one(plain)
}

/**
 * 「$\Pr(A|B)$」を「$B$ のときの $A$ の確率」にする（「ピーアール かっこ A、縦棒、B とじ」では、何の確率か分からない）。
 * 指示しても記号のまま書いてくることがあるので、ここで必ず直す
 */
export function plainProbability(say: string): string {
  return say
    .split(/(\$[^$]+\$)/)
    .map((part) => (part.startsWith('$') ? part : part.replace(BARE_PROBABILITY, (_, a: string, b: string) => `$P(${a}|${b})$`)))
    .join('')
    .replace(/\$([^$]+)\$/g, (whole, tex: string) => {
      const m = PROBABILITY.exec(tex)
      if (!m) return whole
      const [, what, given, value] = m
      // いくつも並んだ条件は、短い言葉にならない
      if (/[,=]/.test(given ?? '') || /\\(?:l|c)?dots/.test(tex)) return whole
      const when = given === undefined ? '' : event(given).endsWith('と進む') ? `${event(given)}ときの ` : `${event(given)} のときの `
      return `${when}${event(what)} の確率${value ? `は ${value} ` : ''}`
    })
    .replace(/の確率\s*(?:の|という|である)?\s*確率/g, 'の確率')
}

/**
 * 意味で読む文の中の「$x[n]$」を、「$n$ 番目の $x$」にする（1 字ずつ「角かっこ n とじ」と読むと、文が追えない）。
 * 番号が 1 種類だけの文では、番号を言うのは 1 回だけにする。ベクトルの太字の印も、声には出ないので外す
 */
export function plainSymbols(told: string): string {
  const say = spacedTex(told)
  // 「〜のとき〜になる確率 $\Pr(A|B)$ です」のように、言葉で言ったあとに付け足した記号は、もう一度は言わない
  const once = say.replace(/(確率|回数)\s*\$\s*(?:\\Pr|[A-Z])\s*\([^$=]*\)\s*\$\s*/g, '$1')
  const plain = plainProbability(once).replace(/\$([^$]+)\$/g, (_, tex: string) => '$' + tex.replace(/\\(?:mathbf|boldsymbol|bm)\s*\{([^{}]*)\}/g, '$1') + '$')
  const indexes = new Set([...plain.matchAll(/\$([^$]+)\$/g)].flatMap((m) => INDEXED.exec(m[1])?.[2].trim() ?? []))
  let said = false
  return plain.replace(/(番目の\s*)?\$([^$]+)\$/g, (whole, before: string | undefined, tex: string) => {
    const m = INDEXED.exec(tex)
    if (!m) return whole
    const again = said && indexes.size === 1
    said = true
    const name = '$' + m[1] + '$'
    // 「s[t]」の t は、何番目かではなく時刻のことが多い
    if (/^[tT](?:\s*[-+]\s*\d)?$/.test(m[2].trim())) return before ? before + name : again ? name : '時刻 $' + m[2].trim() + '$ の ' + name
    return before ? before + name : again ? name : '$' + m[2].trim() + '$ 番目の ' + name
  })
}

/** 一覧の項目を確かめる。1 つでもおかしければ、番号がずれないよう、全体を使わない */
function gistItems(raw: unknown): GistItem[] {
  if (!Array.isArray(raw) || raw.length > 40) return []
  const items = raw.flatMap((r: unknown): GistItem[] => {
    const o = r as Record<string, unknown> | null
    if (typeof o?.text !== 'string' || !o.text || (o.kind !== 'formula' && o.kind !== 'code' && o.kind !== 'text')) return []
    if (!isUnit(o.left) || !isUnit(o.top) || !isUnit(o.right) || !isUnit(o.bottom)) return []
    return [{ kind: o.kind, text: o.text.slice(0, 3000), left: o.left, top: o.top, right: o.right, bottom: o.bottom }]
  })
  return items.length === raw.length ? items : []
}

/**
 * 「$x = (a, b, c)^\top$」は縦のベクトルのこと。「a から c を縦に並べたベクトルを転置したもの」と言うと、横のベクトルになってしまう。
 * 指示しても直らないので、転置の言葉のほうを外す
 */
export function uprightVector(text: string, say: string): string {
  if (!/\)\s*\^\s*\{?\s*(?:\\top|\\intercal|[tT])(?![a-z])/.test(text)) return say
  return say.replace(/(縦に並べた(?:縦|列)?(?:ベクトル|もの))(?:を転置した|の転置の?)(?:もの|ベクトル)?/g, '$1')
}

/** 文と式がつながった項目で、前置きの文だけを言い、式の話を落としたか。落としていれば、意味では読まず、記号どおりに読む */
export function droppedFormula(item: Pick<GistItem, 'kind' | 'text'>, say: string): boolean {
  if (item.kind !== 'formula' || !/\$[^$]*=[^$]*\$/.test(item.text) || /[$\dA-Za-z０-９]/.test(say)) return false
  // 式の外の文とほぼ同じ長さしかなければ、式のことは言っていない（日本語だけで式の意味を言えていることもある）
  const prose = item.text.replace(/\$[^$]*\$/g, '').trim()
  return japanese(prose) >= 4 && say.length <= prose.length + 10
}

/**
 * 順に読むときに、式と長いコードを、記号の代わりに意味で読むための文を作る。
 * 返事: { says: string[] }（items と同じ並び。作れなかったものは空文字）
 */
app.post('/api/gist', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  const items = gistItems(body?.items)
  if (!body || typeof body.pageImage !== 'string' || !isSize(body.pageWidth) || !isSize(body.pageHeight) || items.length === 0) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: body.pageWidth, height: body.pageHeight }
  const startedAt = Date.now()
  try {
    const response = await client().messages.create(
      {
        model: model(),
        max_tokens: 6000,
        thinking: thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
        output_config: { effort: effort(), format: { type: 'json_schema', schema: GIST_SCHEMA } },
        system: GIST_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [
              imageBlock(body.pageImage),
              { type: 'text', text: buildGistPrompt(size, items, typeof body.pageText === 'string' ? body.pageText.slice(0, 4000) : '') },
            ],
          },
        ],
      },
      { signal: c.req.raw.signal, timeout: AI_LONG_TIMEOUT_MS },
    )
    const says = items.map(() => '')
    const parsed = response.stop_reason === 'refusal' ? null : (parseReply(response) as { items?: unknown } | null)
    for (const r of Array.isArray(parsed?.items) ? parsed.items : []) {
      const o = r as Record<string, unknown> | null
      if (typeof o?.say === 'string' && Number.isInteger(o.number) && items[(o.number as number) - 1]) {
        const n = (o.number as number) - 1
        const say = o.say.replace(/。{2,}/g, '。').trim()
        if (!droppedFormula(items[n], say)) says[n] = items[n].kind === 'code' ? say : plainSymbols(uprightVector(items[n].text, say))
      }
    }
    console.log(
      `[gist] ${Date.now() - startedAt}ms ${says.filter(Boolean).length}/${items.length}個 model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
    )
    return c.json({ says })
  } catch (error) {
    if (c.req.raw.signal.aborted) return c.body(null, 204)
    return c.json(...apiErrorResponse('gist', error))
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
      console.error('[table] 返事の形が正しくありません', `${json.length}文字`)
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

// ---------- ページを通して読む（1ページを1本の講義として話す） ----------

/** 講義の 1 文。lines は話している行の番号（0 から）、box は行では表せない場所（図の中など） */
type Talk = { text: string; lines: number[]; box: Box | null }

/**
 * 講義の文を、アプリが正しく声にできる書き方にそろえる。
 * 「||p||」は「または」、$ の外の「w^t」は「t乗」と読まれてしまう
 */
export function sayable(text: string): string {
  return text
    .replace(/\|\|([^|\s]{1,12})\|\|/g, '$1 の長さ')
    .replace(/½/g, '1/2')
    .split('$')
    .map((part, i) => (i % 2 ? part : part.replace(/(?<![\w\\^])([A-Za-z](?:_\w)?)\^[tT](?![\w(])/g, '$$$1^\\top$$')))
    .join('$')
}

export function toTalk(raw: unknown[], size: ImageSize, count: number): Talk[] {
  return raw.flatMap((r) => {
    const o = r as Record<string, unknown> | null
    const text = typeof o?.text === 'string' ? plainSymbols(sayable(o.text.trim())) : ''
    return text ? [{ text, lines: lineNumbers(o?.lines, count), box: toBox(o?.box, size) }] : []
  })
}

function lectureFormulas(raw: unknown, count: number): LectureFormula[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 100).flatMap((f: unknown) => {
    const o = f as Record<string, unknown> | null
    const lines = Array.isArray(o?.lines) ? o.lines.filter((n): n is number => Number.isInteger(n) && n >= 0 && n < count) : []
    return typeof o?.text === 'string' && lines.length > 0 ? [{ lines, text: o.text.slice(0, 1500) }] : []
  })
}

/**
 * ページ全体を、1 人の講師が続けて話す 1 本の講義にする。返事は 1 行 1 つの JSON（NDJSON）で、書けた文から順に送る。
 * - {"type":"talk", text, lines, box}: 1〜2 文と、話している場所
 * - {"type":"done"}: 最後まで書けた / {"type":"error", error}: 途中で失敗した
 * careful: 先に作っておくとき。よく考えてから書かせる（正しく、抜けも少ないが、最初の文まで 8 秒ほどかかる）。
 * そうでなければ、すぐ書かせる（最初の文まで 2 秒ほど）
 */
app.post('/api/lecture', async (c) => {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!b || typeof b.pageImage !== 'string' || !isSize(b.pageWidth) || !isSize(b.pageHeight)) {
    return c.json({ error: 'リクエストの形式が正しくありません。' }, 400)
  }
  const size = { width: b.pageWidth, height: b.pageHeight }
  const lines = pageLines(b.lines)
  const formulas = lectureFormulas(b.formulas, lines.length)
  const before = typeof b.before === 'string' ? b.before.slice(0, 2500) : ''
  const careful = b.careful === true
  const startedAt = Date.now()
  const stop = new AbortController()
  c.req.raw.signal.addEventListener('abort', () => stop.abort(), { once: true })
  const ms = client().messages.stream(
    {
      model: model(),
      max_tokens: careful ? 32000 : 8000,
      thinking: careful || thinkingOn() ? { type: 'adaptive' } : { type: 'disabled' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: lectureSchema(!careful) } },
      system: careful ? LECTURE_SYSTEM_PROMPT : LECTURE_SYSTEM_PROMPT + LECTURE_CHECK,
      messages: [
        {
          role: 'user',
          content: [
            imageBlock(b.pageImage),
            { type: 'text', text: buildLecturePrompt(size, lines, formulas, before) + (!careful && hasTimeTable(lines) ? LECTURE_TIME_TABLE : '') },
          ],
        },
      ],
    },
    { signal: stop.signal, timeout: AI_LONG_TIMEOUT_MS },
  )
  let written: Talk[] = []
  let firstMs = 0
  let onTalk: () => void = () => undefined
  ms.on('text', (_delta, snapshot) => {
    const talk = toTalk(finishedItems(snapshot, 'talk'), size, lines.length)
    if (talk.length <= written.length) return
    firstMs ||= Date.now() - startedAt
    written = talk
    onTalk()
  })

  c.header('Content-Type', 'application/x-ndjson; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  return stream(c, async (out) => {
    out.onAbort(() => stop.abort())
    const send = (obj: object) => out.write(`${JSON.stringify(obj)}\n`)
    let sent = 0
    let sending = Promise.resolve()
    onTalk = () => {
      for (; sent < written.length; sent++) {
        const talk = written[sent]
        sending = sending.then(() => send({ type: 'talk', ...talk })).then(() => undefined)
      }
    }
    onTalk()
    try {
      const response = await ms.finalMessage()
      await sending
      console.log(
        `[lecture] talk1 ${firstMs}ms / done ${Date.now() - startedAt}ms ${written.length}文 ${careful ? '先に' : 'すぐ'} model=${response.model} in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
      )
      // 断られた・途中で切れた（max_tokens）ときは、最後まで話せたことにしない
      if (response.stop_reason !== 'end_turn' || written.length === 0) await send({ type: 'error', error: 'このページの話を、最後まで作れませんでした。' })
      else await send({ type: 'done' })
    } catch (error) {
      if (stop.signal.aborted) return
      await sending
      await send({ type: 'error', error: apiErrorResponse('lecture', error)[0].error })
    }
  })
})
