/**
 * 読み上げ。4種類の声を切り替えられる。
 * - browser: ブラウザ内蔵の音声合成（Web Speech API）。待ち時間がほぼない
 * - voicevox: API サーバー経由の VOICEVOX。日本語が自然だが、1文ごとに合成の待ちがある
 * - aivis: API サーバー経由の AivisSpeech。VOICEVOX と同じ形の API で、抑揚がより自然。合成の待ちは VOICEVOX と同じくらい
 * - azure: API サーバー経由の Azure AI Speech。日本語が自然で、合成も速い（1文 0.3 秒ほど）
 */
import { apiFetch, messageOf } from './apiFetch'
import { toSpeakable } from './speechText'

export type VoiceEngine = 'browser' | 'voicevox' | 'aivis' | 'azure'

/** 手元の PC で動かすエンジン（VOICEVOX と、同じ形の API を持つ AivisSpeech） */
export type LocalEngine = 'voicevox' | 'aivis'

export const ENGINE_NAMES: Record<LocalEngine, string> = { voicevox: 'VOICEVOX', aivis: 'AivisSpeech' }

export type SpeakOptions = {
  engine: VoiceEngine
  rate: number
  /** VOICEVOX・AivisSpeech のスタイル ID（選んでいるエンジンのもの） */
  speaker: number
  /** Azure の声（例: ja-JP-NanamiNeural） */
  azureVoice: string
  /** 声が出始めたとき */
  onStart?: () => void
  /**
   * 読んでいる場所が進んだとき。読み上げる文字列の中で、今読み始めた部分の先頭の位置（文字の番号）。
   * 読んでいる行や図の部品を光らせるのに使う
   */
  onProgress?: (offset: number) => void
  /**
   * 光らせる部分が切り替わる位置（文字の番号）。VOICEVOX・Azure では1つの区切りの中に行の切れ目があると、
   * 音声の長さを文字数で割って、その位置を読むころに onProgress を呼ぶ（だいたいの時刻）
   */
  marks?: number[]
  /** 読み終わった、または止めたとき */
  onEnd: () => void
  /** VOICEVOX・AivisSpeech・Azure が使えず、ブラウザの声に切り替えたとき */
  onFallback?: (message: string) => void
  /** Azure が使えず、サーバーが Google の声で作ったとき（声は出るので、知らせるだけ） */
  onNotice?: (message: string) => void
}

// ---------- ブラウザの声 ----------

let browserVoice: SpeechSynthesisVoice | null = null

function pickVoice() {
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.replace('_', '-').startsWith('ja'))
  // 自然に聞こえることが多い声を優先する
  const preferred = ['Kyoko', 'O-ren', 'Google 日本語', 'Nanami', 'Haruka']
  browserVoice =
    preferred.map((name) => voices.find((v) => v.name.includes(name))).find((v) => v !== undefined) ??
    voices[0] ??
    null
}

export const speechSupported = typeof window !== 'undefined' && 'speechSynthesis' in window

if (speechSupported) {
  pickVoice()
  speechSynthesis.addEventListener('voiceschanged', pickVoice)
}

// ---------- 共通 ----------

/**
 * VOICEVOX でかたまりを切ってよい助詞（は・が・を・に・で・も・と・の）。
 * 「では」「ときに」のような言い回しの中で切らないよう、前後が漢字・カタカナ（後ろは数字も可）のところに限る。
 * 例: 「エントロピーは｜情報量の…」「レポートの｜締め切りは…」
 */
const SPLIT_PARTICLE = /(?<=[\u4e00-\u9fff\u30a0-\u30ff])[はがをにでもとの](?=[\u4e00-\u9fff\u30a0-\u30ff0-9])/g
const COMMA = /、|，|,(?!\d)/g
/** 読点のすぐ前がこれなら、文の切れ目（「…では、」「…して、」「その後、」）。名詞なら、「A、B、C」のような並びの途中 */
const CLAUSE_END = /(?:[ぁ-ゖ]|[後時際上中間前]|場合|結果|今回|一方|以降|最近|現在|実際|通常|普段|微分)$/
/** かなで終わっていても、文の切れ目ではないもの（式の「とじ」「てんてんてん」、「矢印」の前後） */
const NOT_CLAUSE = /(?:とじ|てんてんてん|かっこ)$/
/** 式の途中の言葉。このあとで区切ると、式が割れて聞こえる */
const OPERATOR_END = /(?:イコール|プラス|マイナス|かける|割る)$/
/** 主題や主語の終わり（「入力層には｜x₀…」）。読点がなくても、間をあけて自然に聞こえる */
const TOPIC = /(?<=[\u4e00-\u9fff\u30a0-\u30ffA-Za-z0-9)）」])(?:には|では|は|が)(?=[\s\u4e00-\u9fff\u30a0-\u30ffA-Za-z0-9「(（])/g
/** at の位置の読点が、並びの途中（「A、B、Cの3つ」「座標が 2、4」）か。続きが届く前でも決まるよう、前だけを見る */
const inList = (s: string, at: number) => {
  const before = s.slice(0, at).trimEnd()
  return !CLAUSE_END.test(before) || NOT_CLAUSE.test(before)
}

/** VOICEVOX で2つ目以降のかたまりの長さの目安。続けてクリックしたとき、作りかけの音声を待つ時間がこれで決まる */
const MAX_CHUNK = 16
/** 切った後に残る部分の最小の長さ（「です」だけのような細切れにしない） */
const MIN_PIECE = 3

/** 切れ目（読点か助詞の直後）の位置を、前から順に返す。文の切れ目の読点、助詞、並びの読点の順に使う */
function cutPoints(s: string): { comma: number[]; list: number[]; particle: number[] } {
  const ok = (e: number) => e >= MIN_PIECE + 1 && s.length - e >= MIN_PIECE
  const commas = [...s.matchAll(COMMA)].map((m) => m.index)
  return {
    comma: commas.filter((i) => !inList(s, i)).map((i) => i + 1).filter(ok),
    list: commas.filter((i) => inList(s, i)).map((i) => i + 1).filter(ok),
    particle: [...s.matchAll(SPLIT_PARTICLE)].map((m) => m.index + 1).filter(ok),
  }
}

/** 最初のかたまりはできるだけ早く鳴らしたいので、14文字以内で一番前の切れ目で切る */
function splitFirstChunk(first: string): string[] {
  if (first.length <= 8) return [first]
  const { comma, list, particle } = cutPoints(first)
  const cut = comma.find((e) => e < 20) ?? particle.find((e) => e <= 14) ?? list.find((e) => e < 20)
  return cut ? [first.slice(0, cut), first.slice(cut)] : [first]
}

/** 2つ目以降は MAX_CHUNK 文字以内の一番後ろの切れ目で切る（切れ目を増やしすぎないため）。なければその先の最初の切れ目 */
function splitShort(s: string): string[] {
  const out: string[] = []
  let rest = s
  while (rest.length > MAX_CHUNK) {
    const { comma, list, particle } = cutPoints(rest)
    const within = (points: number[]) => points.filter((e) => e <= MAX_CHUNK).at(-1)
    const cut = within(comma) ?? within(particle) ?? within(list) ?? [...comma, ...list, ...particle].sort((a, b) => a - b)[0]
    if (!cut) break
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  out.push(rest)
  return out
}

/** 文の終わり。「wake up!で起こす」「何通り?と聞く」のように、文の途中で使った「!」「?」では切らない */
const SENTENCE_END = /(?<=[。．])(?![」』）)])|(?<=[！？!?])(?![！？!?」』）)、。]|\s*(?:で|と|の|を|に|は|が)[^す])|\n+/

/** 1 度に声にする長さのめやす。これより長い文は、読点などで区切る */
const LONG = 40
/** 並びの読点や「イコール」でしか区切れないときは、この長さまでは区切らずに読む */
const LONGEST = 72
/** かっこ・行列・分数などの、始まりと終わりの言葉（mathText.ts）。間で区切ると、組が分からなくなる */
const NESTED = /(かっこ|縦ベクトル|横ベクトル|行列、|分数、|(?<!とじ)ノルム(?!とじ)|つの場合分け|[（(「『｛{［[])|(とじ|かっこ閉じ|ベクトルおわり|行列おわり|分数おわり|場合分けおわり|[）)」』｝}］\]])/g

/** 長い文を、文の切れ目の読点で区切る。なければ、並びの長い項目の間、それもなければ式の「イコール」の前などで区切る */
function cutLong(s: string): string[] {
  if (s.length <= LONG) return [s]
  const depth: number[] = Array.from({ length: s.length }, () => 0)
  let level = 0
  let at = 0
  for (const m of s.matchAll(NESTED)) {
    depth.fill(level, at, m.index)
    if (m[2] || m[0] === 'かっこ閉じ') level = Math.max(0, level - 1)
    else level++
    at = m.index
    if (m[2]) depth.fill(level, at)
  }
  depth.fill(level, at)
  const commas = [...s.matchAll(COMMA)].map((m) => m.index).filter((i) => !OPERATOR_END.test(s.slice(0, i)))
  const outside = (i: number) => depth[Math.max(0, i - 1)] === 0
  /** 読点の両側の項目の、短いほうの長さ。「A、B、C」より「部品の名前と形、部品の大きさ」のほうが、間があいても並びと分かる */
  const itemLength = (i: number) => {
    const k = commas.indexOf(i)
    return Math.min(i - (commas[k - 1] ?? -1) - 1, (commas[k + 1] ?? s.length) - i - 1)
  }
  const after = (list: number[]) => list.map((i) => i + 1).filter((i) => i > 0 && i < s.length)
  const clauses = after(commas.filter((i) => outside(i) && !inList(s, i)))
  const items = after(commas.filter((i) => outside(i) && inList(s, i) && itemLength(i) >= 6))
  const topics = [...s.matchAll(TOPIC)].map((m) => m.index + m[0].length).filter((i) => outside(i) && s.length - i >= MIN_CUT)
  // 等号の左が長いときだけ、等号の前で区切る（「count ／ イコール 0」のように、短い式を割らない）
  const equals = [...s.matchAll(/ イコール /g)].map((m) => m.index).filter((i) => i > 0 && outside(i))
  const rest = after(commas)
  const out: string[] = []
  let from = 0
  while (s.length - from > LONG) {
    const within = (list: number[], max: number) => list.filter((i) => i - from >= MIN_CUT && i - from <= max).at(-1)
    // 最初の声を早く出すため、始めのかたまりは、読点がなければ「…は」のあとででも区切る
    let cut = within(clauses, LONG) ?? within(items, LONG) ?? (from === 0 ? within(topics, LONG) : undefined)
    if (!cut && s.length - from > LONGEST) {
      cut =
        within(clauses, LONGEST) ?? within(items, LONGEST) ??
        within(equals.filter((i) => i - from >= 16), LONGEST) ?? within(rest.filter(outside), LONGEST) ??
        // かっこの中でしか切れない
        within(rest, LONGEST) ?? [...rest, ...equals].filter((i) => i - from >= MIN_CUT).sort((a, b) => a - b)[0]
    }
    if (!cut) break
    out.push(s.slice(from, cut))
    from = cut
  }
  out.push(s.slice(from))
  return out.filter((p) => /[\p{L}\p{N}]/u.test(p))
}
/** これより短い所では区切らない（「この表では、」だけを離さない） */
const MIN_CUT = 8

/**
 * 長い文を一度に渡すと途中で止まったり、最初の声が出るまで待たされたりするので、短く区切る。
 * voicevox: VOICEVOX は1文字あたり約50ミリ秒かけて合成してから鳴らすので、さらに短く切る。
 * 声が出るまでの時間は最初のかたまりの長さで、続けてクリックしたときの待ちは作りかけのかたまりの長さで決まる。
 * （ブラウザの声では不要な間ができるだけなので切らない）
 */
function splitText(text: string, voicevox: boolean, shortFirst = false): string[] {
  const sentences = text
    .split(SENTENCE_END)
    .map((s) => s.trim())
    // 句点や記号だけのものは、声にならない
    .filter((s) => /[\p{L}\p{N}]/u.test(s))
  // 長い文は読点で区切る
  const parts = sentences.flatMap(cutLong)
  if (!voicevox) {
    // 少しずつ届く答えでは、最初の読点までを先に声にする（文が書き終わるのを待たずに作り始められる）
    const cut = shortFirst && parts.length > 0 ? firstCommaCut(parts[0]) : 0
    if (cut > 0 && cut < parts[0].length) parts.splice(0, 1, parts[0].slice(0, cut), parts[0].slice(cut))
    return parts
  }
  if (parts.length > 0) parts.splice(0, 1, ...splitFirstChunk(parts[0]))
  return parts.flatMap(splitShort).filter((p) => p.trim().length > 0)
}

/** 文の区切り（splitText と同じ）で、最後の区切りの直後の位置。区切りがなければ 0 */
function lastSentenceEnd(text: string): number {
  // 「!」のあとに何が続くかで、文の終わりかどうかが変わるので、続きが届くまでは決めない
  const known = /[！？!?]$/.test(text) ? text.slice(0, -1) : text
  const parts = known.split(new RegExp(`(${SENTENCE_END.source})`))
  const last = parts.at(-1) ?? ''
  return /[。．]$/.test(known) ? known.length : parts.length > 1 ? known.length - last.length : 0
}

/**
 * 最初のかたまりを切る位置（最初の、文の切れ目の読点の直後）。8〜25文字目にあるときだけ切る
 * （「この図は、」だけで切ると、間があいて、続きとのつながりが分からなくなる。長すぎるものも切らない）。
 * 「A、B、C」のような並びの途中では切らず、その前の「…は」で切る。書きかけの文でも、読点まで届いていれば同じ位置になる（あとから文が続いても、切る位置が変わらない）
 */
const FIRST_MIN = 8
function firstCommaCut(s: string): number {
  for (const m of s.matchAll(COMMA)) {
    if (m.index + 1 > 25) return 0
    if (m.index >= FIRST_MIN - 1 && !inList(s, m.index)) return m.index + 1
    // 「Aは長さ7、Bは長さ4」のように、1 つずつが「…は…」の形なら、読点のほうで切る（「Bは」のあとで切らない）
    const item = s.slice(0, m.index).split(/[、，,]/).at(-1) ?? ''
    if (m.index >= FIRST_MIN - 1 && item.search(TOPIC) >= 0) return m.index + 1
    // 並びの途中の読点なら、待たせないように、その前の「…は」で切る
    const topic = [...s.slice(0, m.index).matchAll(TOPIC)].map((t) => t.index + t[0].length).filter((i) => i >= FIRST_MIN).at(-1)
    if (topic) return topic
  }
  return 0
}

/**
 * アプリが最初に合成する「かたまり」（声が出るまでの時間は、これの合成時間で決まる）。
 * 声の聞き比べで、エンジンごとの「声が出るまで」を同じ条件で測るのに使う
 */
export function firstChunkOf(text: string): string {
  return splitText(text, true)[0] ?? text
}

let session = 0
/** 読み上げを止めたら、まだ返ってきていない VOICEVOX への依頼も取り消す */
let sessionAbort = new AbortController()
let audioCtx: AudioContext | null = null
let currentSource: AudioBufferSourceNode | null = null
/** 区切りの途中で光らせる部分を進めるためのタイマー。止めたら取り消す */
let markTimers: number[] = []

function getAudioContext(): AudioContext {
  audioCtx ??= new AudioContext()
  return audioCtx
}

/** 声の出口を作り直しているあいだ、終わるまで待つもの（ふだんは待たない） */
let audioReady: Promise<void> = Promise.resolve()
let renewing = 0
/** マイクを離してから、声の出口を閉じるまでの間（ミリ秒）。離しきる前に閉じると、通話用の音のまま残ることがある */
const MIC_SETTLE_MS = 200

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * マイクを離したあと、声の出口（AudioContext）を閉じて作り直す。
 * iPad の Safari は、マイクを使うと「通話用」の音（小さい）に切り替え、マイクを離しても、声の出口が 1 つでも開いている間は戻さない。
 * 待っている間に次の録音が始まったら（micFree が false）、何もしない。reset は、出口が閉じている間に呼ぶ（音の種類を指定する）。
 * 答えを考えている間に終わるので、声が出るまでの時間は延びない
 */
export function renewAudio(micFree: () => boolean, reset: () => void) {
  renewing++
  audioReady = audioReady
    .then(async () => {
      await pause(MIC_SETTLE_MS)
      if (!micFree()) return
      const old = audioCtx
      // 新しい出口は、画面を押した直後（5 秒以内）でないと音を出せない。録音が 30 秒で打ち切られたときなどは、同じ出口を止めて動かし直すだけにする
      const renew = navigator.userActivation?.isActive ?? false
      if (old) await Promise.race([renew ? old.close() : old.suspend(), pause(500)])
      if (renew) audioCtx = null
      if (!micFree()) return
      reset()
      await Promise.race([getAudioContext().resume(), pause(500)])
    })
    .catch((e: unknown) => console.warn('声の出口を作り直せませんでした', e))
    .finally(() => {
      renewing--
    })
}

/** ブラウザの声を、押した操作の中で一度使ったか */
let browserVoiceUnlocked = false

/**
 * iOS の Safari では、タップの中で一度音を鳴らしておかないと、
 * 通信を待ってから鳴らした音が出ない。タップのたびに無音を流しておく。
 * ブラウザの声は最初の 1 回だけにする（一度使えば、あとはいつでも使える）。iPad は、ブラウザの声が無音でも、
 * その間ほかの音を小さくするので、毎回使うと、続けて鳴らす Azure の声の出だしが小さくなる
 */
export function unlockSpeech() {
  // 押した操作の中でないとき（自動で次へ進んだときなど）は、使ったことにならない
  const pressed = navigator.userActivation?.isActive ?? true
  if (speechSupported && !browserVoiceUnlocked && pressed) {
    browserVoiceUnlocked = true
    const u = new SpeechSynthesisUtterance('')
    u.volume = 0
    speechSynthesis.speak(u)
  }
  // 閉じている途中の出口には鳴らせない（作り直したあとで、自分で動き出す）
  if (renewing > 0) return
  const ctx = getAudioContext()
  if (ctx.state === 'suspended') void ctx.resume()
  const silent = ctx.createBufferSource()
  silent.buffer = ctx.createBuffer(1, 1, 22050)
  silent.connect(ctx.destination)
  silent.start()
}

export function stopSpeech() {
  session++
  sessionAbort.abort()
  sessionAbort = new AbortController()
  if (speechSupported) speechSynthesis.cancel()
  currentSource?.stop()
  currentSource = null
  markTimers.forEach((t) => clearTimeout(t))
  markTimers = []
}

/** 区切った部分それぞれが、元の文字列の何文字目から始まるか（区切った部分は元の文字列の一部をそのまま切り出したもの） */
function startsOf(text: string, parts: string[]): number[] {
  let cursor = 0
  return parts.map((part) => {
    const at = text.indexOf(part, cursor)
    if (at < 0) return cursor
    cursor = at + part.length
    return at
  })
}

export function speak(text: string, opts: SpeakOptions) {
  stopSpeech()
  // Azure は文全体でも速く合成できるので、VOICEVOX・AivisSpeech のように細かく切らず1文ずつにする（抑揚が自然になる）
  const parts = splitText(text, opts.engine === 'voicevox' || opts.engine === 'aivis')
  if (parts.length === 0) {
    opts.onEnd()
    return
  }
  const starts = startsOf(text, parts)
  if (opts.engine !== 'browser') void speakBuffered(fixedFeed(parts, starts), opts, session)
  else speakBrowser(parts, starts, opts)
}

/** 少しずつ届く文章を読むときの、受け口 */
export type SpeechStream = {
  /** 今までに届いた文章全体（前に渡したものの続き）。書き終わった文から読んでいく */
  update: (soFar: string) => void
  /** 文章がそろった（最後まで読んだら onEnd） */
  end: (full: string) => void
}

/**
 * 少しずつ届く文章（質問の答え）を、届いた文から順に読む。最初は読点までを先に声にして、早く読み始める。
 * ブラウザの声は、そろってから読む
 */
export function speakStream(opts: SpeakOptions): SpeechStream {
  stopSpeech()
  const mySession = session
  const voicevox = opts.engine === 'voicevox' || opts.engine === 'aivis'
  const feed: PartFeed = { parts: [], starts: [], closed: false, next: () => Promise.resolve() }
  let wake: () => void = () => undefined
  feed.next = () => new Promise<void>((resolve) => (wake = resolve))
  const refresh = (text: string, closed: boolean) => {
    if (mySession !== session || feed.closed) return
    // 書き終わった文（と、最初の文の読点まで）だけを読む。文の途中で切ると抑揚が変になる
    let cut = closed ? text.length : lastSentenceEnd(text)
    if (!closed && cut === 0 && !voicevox) cut = firstCommaCut(text.trimStart()) + (text.length - text.trimStart().length)
    const ready = text.slice(0, cut)
    const parts = splitText(ready, voicevox, true)
    const starts = startsOf(ready, parts)
    // 答えに「→」や「×」などの記号が残っていたら、読み方に直す（文ごとに直すので、続きが届いても前の文は変わらない）
    feed.parts.push(...parts.slice(feed.parts.length).map((part) => toSpeakable(part) || part))
    feed.starts.push(...starts.slice(feed.starts.length))
    feed.closed = closed
    feed.onGrow?.()
    wake()
  }
  if (opts.engine !== 'browser') void speakBuffered(feed, opts, mySession)
  return {
    update: (soFar) => refresh(soFar, false),
    end: (full) => {
      refresh(full, true)
      if (opts.engine !== 'browser' || mySession !== session) return
      if (feed.parts.length === 0) opts.onEnd()
      else speakBrowser(feed.parts, feed.starts, opts)
    },
  }
}

/**
 * 次に読む文の、最初のかたまりの声を先に作っておく（できた声は覚えておき、読むときにそのまま使う）。
 * ブラウザの声は先に作れないので何もしない
 */
export function prefetchSpeech(text: string, opts: Pick<SpeakOptions, 'engine' | 'rate' | 'speaker' | 'azureVoice'>) {
  if (opts.engine === 'browser') return
  const first = splitText(text, opts.engine === 'voicevox' || opts.engine === 'aivis')[0]
  if (first) synthesizeCached(first, opts as SpeakOptions, new AbortController().signal).catch(() => undefined)
}

function speakBrowser(parts: string[], starts: number[], opts: SpeakOptions) {
  if (!speechSupported) {
    opts.onEnd()
    return
  }
  parts.forEach((part, i) => {
    const u = new SpeechSynthesisUtterance(part)
    u.lang = 'ja-JP'
    if (browserVoice) u.voice = browserVoice
    u.rate = opts.rate
    u.onstart = () => {
      if (i === 0) opts.onStart?.()
      opts.onProgress?.(starts[i])
    }
    // 単語ごとの位置を知らせてくれる声なら、文の途中でも読んでいる場所を進める
    u.onboundary = (e) => opts.onProgress?.(starts[i] + e.charIndex)
    if (i === parts.length - 1) {
      u.onend = opts.onEnd
      u.onerror = opts.onEnd
    }
    speechSynthesis.speak(u)
  })
}

// ---------- VOICEVOX ----------

const MAX_CACHE = 60
const audioCache = new Map<string, Promise<AudioBuffer>>()
/** Azure の代わりに Google の声で作られた音声 */
const googleBuffers = new WeakSet<AudioBuffer>()
/**
 * 音声が届くまでこの時間（ミリ秒）待って来なければ、あきらめてブラウザの声で読む
 * （サーバーは Azure を 2.5 秒待ち、だめならすぐ Google で作るので、ふつうはこれより十分早く届く）
 */
const TTS_TIMEOUT_MS = 6000

/** 同じ文はもう一度合成しない（「もう一度」ボタンや、同じ場所を押し直したとき用） */
function synthesizeCached(text: string, opts: SpeakOptions, signal: AbortSignal): Promise<AudioBuffer> {
  const azure = opts.engine === 'azure'
  const voice = azure ? { engine: 'azure', voice: opts.azureVoice } : { engine: opts.engine, speaker: opts.speaker }
  const rate = opts.rate
  const key = `${JSON.stringify(voice)}|${rate}|${text}`
  const hit = audioCache.get(key)
  if (hit) return hit
  // 取り消した依頼は、すぐ忘れる（残しておくと、同じ所をもう一度押したときに、取り消した依頼の失敗を受け取ってしまう）
  const forget = () => {
    if (audioCache.get(key) === p) audioCache.delete(key)
  }
  signal.addEventListener('abort', forget, { once: true })
  const timeout = new AbortController()
  const timer = window.setTimeout(() => timeout.abort(), TTS_TIMEOUT_MS)
  const p: Promise<AudioBuffer> = apiFetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...voice, text, speed: rate }),
    signal: anySignal(signal, timeout.signal),
  })
    .then(async (res) => {
      if (!res.ok || res.status === 204) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error ?? (azure ? 'Azure' : ENGINE_NAMES[opts.engine as LocalEngine]) + ' で音声を作れませんでした。')
      }
      const data = await res.arrayBuffer()
      await audioReady
      const buffer = await getAudioContext().decodeAudioData(data)
      if (res.headers.get('X-TTS-Engine') === 'google') googleBuffers.add(buffer)
      return buffer
    })
    .catch((e: unknown) => {
      forget()
      if (timeout.signal.aborted && !signal.aborted) throw new Error('音声が届くのが遅すぎます。')
      throw e
    })
    .finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', forget)
    })
  audioCache.set(key, p)
  if (audioCache.size > MAX_CACHE) audioCache.delete(audioCache.keys().next().value!)
  return p
}

/** これより小さい音は無音とみなす（-46dB くらい） */
const SILENCE = 0.005
/** 無音を削ったあとに残す間（秒）。声の頭と、最後の文の終わり */
const PAD_HEAD = 0.05
const PAD_END = 0.08
/** 文と文の間に残す間（秒）。削りすぎると文がつながって聞こえる */
const PAD_BETWEEN = 0.35
/** 長い文を読点などで区切った所に残す間（秒）。文の終わりより短くして、続いていると分かるようにする */
const PAD_COMMA = 0.18
const padAfter = (part: string) => (/[。．！？!?]\s*$/.test(part) ? PAD_BETWEEN : PAD_COMMA)

const voicedCache = new WeakMap<AudioBuffer, { start: number; end: number }>()

/**
 * 声が入っている範囲（秒）。合成した音声は前後に無音が付いている（Azure の標準の声は後ろに約 1 秒）。
 * そのまま鳴らすと、声が終わってから「読み終わった」と分かるまで 1 秒ほど遅れ、カメラが戻るのも遅れる
 */
function voicedRange(buffer: AudioBuffer): { start: number; end: number } {
  let range = voicedCache.get(buffer)
  if (range) return range
  const data = buffer.getChannelData(0)
  let first = 0
  while (first < data.length && Math.abs(data[first]) < SILENCE) first++
  let last = data.length - 1
  while (last > first && Math.abs(data[last]) < SILENCE) last--
  range = first >= data.length ? { start: 0, end: buffer.duration } : { start: first / buffer.sampleRate, end: (last + 1) / buffer.sampleRate }
  voicedCache.set(buffer, range)
  return range
}

/** どちらかが止められたら止まる signal（AbortSignal.any が使えない古い Safari 向け） */
function anySignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (a.aborted) return a
  if (b.aborted) return b
  const c = new AbortController()
  a.addEventListener('abort', () => c.abort(), { once: true })
  b.addEventListener('abort', () => c.abort(), { once: true })
  return c.signal
}

/**
 * 音を出せる状態にする。止まっていたら（iPad で画面を消したあとなど）動かしてみて、
 * 0.5 秒たっても動かなければ false（そのまま鳴らすと、音が出ないまま「鳴り終わった」も来ずに止まってしまう）
 */
async function ensureAudioRunning(): Promise<boolean> {
  await audioReady
  const ctx = getAudioContext()
  if (ctx.state === 'running') return true
  await Promise.race([ctx.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 500))])
  return (ctx.state as AudioContextState) === 'running'
}

/** from 秒から to 秒までを鳴らす */
function play(buffer: AudioBuffer, from: number, to: number): Promise<void> {
  return new Promise((resolve) => {
    const ctx = getAudioContext()
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(ctx.destination)
    // 途中で音が止まって「鳴り終わった」が来なくても、長さ分（＋少し）たったら次へ進む
    const guard = window.setTimeout(() => resolve(), (to - from) * 1000 + 1500)
    source.onended = () => {
      clearTimeout(guard)
      resolve()
    }
    currentSource = source
    source.start(0, from, Math.max(0.01, to - from))
  })
}

/** 読むかたまりのならび。少しずつ届く文章（質問の答え）では、あとから足されていく */
type PartFeed = {
  parts: string[]
  /** それぞれのかたまりが、元の文章の何文字目から始まるか */
  starts: number[]
  /** もう増えない */
  closed: boolean
  /** かたまりが増えるか、閉じるまで待つ */
  next: () => Promise<void>
  /** かたまりが増えたとき（読んでいる間に、次のかたまりの声を作り始めるため） */
  onGrow?: () => void
}

const fixedFeed = (parts: string[], starts: number[]): PartFeed => ({
  parts,
  starts,
  closed: true,
  next: () => Promise.resolve(),
})

/** VOICEVOX・AivisSpeech・Azure: サーバーで合成した音声を順に鳴らす */
async function speakBuffered(feed: PartFeed, opts: SpeakOptions, mySession: number) {
  // 今読んでいる文の再生中に、次の文を先に合成しておく
  const pending: (Promise<AudioBuffer> | undefined)[] = []
  const signal = sessionAbort.signal
  const get = (i: number) => (pending[i] ??= synthesizeCached(feed.parts[i], opts, signal))
  let i = 0
  // 届いたかたまりは、読んでいる途中でもすぐ声を作り始める（最初のかたまりと、今読んでいるものの次）
  feed.onGrow = () => {
    if (mySession !== session) return
    if (i < feed.parts.length) get(i).catch(() => undefined)
    if (i + 1 < feed.parts.length) get(i + 1).catch(() => undefined)
  }

  let noticed = false
  for (;;) {
    if (i >= feed.parts.length) {
      if (feed.closed) break
      await feed.next()
      if (mySession !== session) return
      continue
    }
    let buffer: AudioBuffer
    try {
      buffer = await get(i)
      if (i + 1 < feed.parts.length) get(i + 1).catch(() => undefined)
      if (!(await ensureAudioRunning())) throw new Error('音を出せませんでした。')
    } catch (e) {
      if (mySession !== session) return
      // VOICEVOX・AivisSpeech・Azure が使えないときは、残りを（そろうのを待って）ブラウザの声で読む
      opts.onFallback?.(messageOf(e, '音声を作れませんでした。'))
      while (!feed.closed) {
        await feed.next()
        if (mySession !== session) return
      }
      speakBrowser(feed.parts.slice(i), feed.starts.slice(i), { ...opts, onStart: i === 0 ? opts.onStart : undefined })
      return
    }
    if (mySession !== session) return
    if (!noticed && googleBuffers.has(buffer)) {
      noticed = true
      opts.onNotice?.('Azure の声が使えないので、Google の声で読んでいます')
    }
    if (i === 0) opts.onStart?.()
    const start = feed.starts[i]
    opts.onProgress?.(start)
    // 前後の無音を削って鳴らす（最後の文は終わりもすぐ切る。文と文の間は少し残す）
    const last = feed.closed && i === feed.parts.length - 1
    const voiced = voicedRange(buffer)
    const from = Math.max(0, voiced.start - PAD_HEAD)
    const to = Math.min(buffer.duration, voiced.end + (last ? PAD_END : padAfter(feed.parts[i])))
    // この区切りの中にある切れ目は、声の長さを文字数で割って、だいたいの時刻に進める
    const len = feed.parts[i].length
    for (const mark of opts.marks ?? []) {
      if (mark <= start || mark >= start + len) continue
      const delay = voiced.start - from + ((voiced.end - voiced.start) * (mark - start)) / len
      markTimers.push(window.setTimeout(() => mySession === session && opts.onProgress?.(mark), delay * 1000))
    }
    await play(buffer, from, to)
    if (mySession !== session) return
    i++
  }
  opts.onEnd()
}

// ---------- 声の一覧 ----------

export type AzureVoice = { id: string; label: string; hd: boolean }

export async function fetchAzureVoices(): Promise<AzureVoice[]> {
  const res = await apiFetch('/api/tts/azure/voices')
  const data = (await res.json().catch(() => ({}))) as { voices?: AzureVoice[]; error?: string }
  if (!res.ok || !data.voices) throw new Error(data.error ?? 'Azure の声の一覧を取れませんでした。')
  return data.voices
}


export type VoicevoxStyle = { id: number; speaker: string; style: string }

export async function fetchVoicevoxStyles(engine: LocalEngine = 'voicevox'): Promise<VoicevoxStyle[]> {
  const res = await apiFetch(`/api/tts/speakers?engine=${engine}`)
  const data = (await res.json().catch(() => ({}))) as { styles?: VoicevoxStyle[]; error?: string }
  if (!res.ok || !data.styles) throw new Error(data.error ?? `${ENGINE_NAMES[engine]} の話者一覧を取れませんでした。`)
  return data.styles
}
