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
const COMMA = /[、，,]/g

/** VOICEVOX で2つ目以降のかたまりの長さの目安。続けてクリックしたとき、作りかけの音声を待つ時間がこれで決まる */
const MAX_CHUNK = 16
/** 切った後に残る部分の最小の長さ（「です」だけのような細切れにしない） */
const MIN_PIECE = 3

/** 切れ目（読点か助詞の直後）の位置を、前から順に返す。読点を先に探す */
function cutPoints(s: string): { comma: number[]; particle: number[] } {
  const ok = (e: number) => e >= MIN_PIECE + 1 && s.length - e >= MIN_PIECE
  return {
    comma: [...s.matchAll(COMMA)].map((m) => m.index + 1).filter(ok),
    particle: [...s.matchAll(SPLIT_PARTICLE)].map((m) => m.index + 1).filter(ok),
  }
}

/** 最初のかたまりはできるだけ早く鳴らしたいので、14文字以内で一番前の切れ目で切る */
function splitFirstChunk(first: string): string[] {
  if (first.length <= 8) return [first]
  const { comma, particle } = cutPoints(first)
  const cut = comma.find((e) => e < 20) ?? particle.find((e) => e <= 14)
  return cut ? [first.slice(0, cut), first.slice(cut)] : [first]
}

/** 2つ目以降は MAX_CHUNK 文字以内の一番後ろの切れ目で切る（切れ目を増やしすぎないため）。なければその先の最初の切れ目 */
function splitShort(s: string): string[] {
  const out: string[] = []
  let rest = s
  while (rest.length > MAX_CHUNK) {
    const { comma, particle } = cutPoints(rest)
    const within = (list: number[]) => list.filter((e) => e <= MAX_CHUNK).at(-1)
    const cut = within(comma) ?? within(particle) ?? [...comma, ...particle].sort((a, b) => a - b)[0]
    if (!cut) break
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  out.push(rest)
  return out
}

/**
 * 長い文を一度に渡すと途中で止まったり、最初の声が出るまで待たされたりするので、短く区切る。
 * voicevox: VOICEVOX は1文字あたり約50ミリ秒かけて合成してから鳴らすので、さらに短く切る。
 * 声が出るまでの時間は最初のかたまりの長さで、続けてクリックしたときの待ちは作りかけのかたまりの長さで決まる。
 * （ブラウザの声では不要な間ができるだけなので切らない）
 */
function splitText(text: string, voicevox: boolean, shortFirst = false): string[] {
  const sentences = text
    .split(/(?<=[。．！？!?])|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  // 長い文は読点で区切る
  const parts = sentences.flatMap((s) => {
    if (s.length <= 40) return [s]
    const out: string[] = []
    let buf = ''
    for (const piece of s.split(/(?<=[、，,])/)) {
      if (buf && buf.length + piece.length > 40) {
        out.push(buf)
        buf = ''
      }
      buf += piece
    }
    if (buf) out.push(buf)
    return out
  })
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
  let end = 0
  for (const m of text.matchAll(/[。．！？!?]|\n+/g)) end = m.index + m[0].length
  return end
}

/**
 * 最初のかたまりを切る位置（最初の読点の直後）。6〜25文字目にあるときだけ切る（短すぎ・長すぎは切らない）。
 * 書きかけの文でも、読点まで届いていれば同じ位置になる（あとから文が続いても、切る位置が変わらない）
 */
function firstCommaCut(s: string): number {
  const m = /[、，,]/.exec(s.slice(6))
  const at = m ? 6 + m.index + 1 : 0
  return at > 0 && at <= 25 ? at : 0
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
      const buffer = await getAudioContext().decodeAudioData(await res.arrayBuffer())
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
    const to = Math.min(buffer.duration, voiced.end + (last ? PAD_END : PAD_BETWEEN))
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
