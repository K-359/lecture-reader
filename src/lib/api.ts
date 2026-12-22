import { apiFetch } from './apiFetch'
import type { CapturedImages } from './capture'
import type { Box } from './textLayer'

/** 図の範囲・表の行の返事をこれ以上は待たず、失敗とみなす（つながったまま返事が来ないとき、次の機会に聞き直せるように） */
const REPLY_TIMEOUT_MS = 60_000

export type ReadUnit = 'line' | 'block'

export async function readAt(
  images: CapturedImages,
  x: number,
  y: number,
  unit: ReadUnit,
  signal: AbortSignal,
): Promise<string> {
  const res = await apiFetch('/api/read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...images, x, y, unit }),
    signal,
  })
  const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string }
  if (!res.ok || typeof data.text !== 'string') {
    throw new Error(data.error ?? '読み取りに失敗しました。')
  }
  return data.text
}

/** 説明してほしい場所。point: クリックした点（その点にある図全体を説明）、rect: ドラッグで選んだ範囲 */
export type ExplainTarget = ({ type: 'point'; x: number; y: number }) | ({ type: 'rect' } & Box)

export type FigureKind = 'graph' | 'table' | 'flow' | 'diagram' | 'photo' | 'code' | 'text' | 'other' | 'none'

/** くわしい説明の1文と、その文が話している部分の範囲 */
export type ExplainStep = { text: string; box: Box | null }

export type ExplainSummary = {
  kind: FigureKind
  /** 最初に読むひとこと */
  summary: string
  /** 説明した図の範囲。分からなかったときは null */
  bbox: Box | null
}

export type Explanation = ExplainSummary & {
  /** 「くわしく」で読む説明。文章だけの範囲などでは空 */
  steps: ExplainStep[]
}

type ExplainLine =
  | ({ type: 'summary' } & ExplainSummary)
  | ({ type: 'done' } & Explanation)
  | { type: 'error'; error: string }

/**
 * 図を説明させる。ひとこと（summary）が先に届いたら onSummary を呼び、くわしい説明まで全部そろったら返す。
 * 返事は1行1つの JSON（サーバーの /api/explain を参照）
 */
export async function explainAt(
  images: CapturedImages,
  target: ExplainTarget,
  signal: AbortSignal,
  onSummary?: (s: ExplainSummary) => void,
): Promise<Explanation> {
  const res = await apiFetch('/api/explain', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...images, target }),
    signal,
  })
  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error ?? '図の説明を作れませんでした。')
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (value) buffer += value
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line) as ExplainLine
      if (msg.type === 'summary') onSummary?.(msg)
      else if (msg.type === 'done') return msg
      else throw new Error(msg.error)
    }
    if (done) throw new Error('図の説明を作れませんでした。')
  }
}

/** ページの図の範囲と、図の種類（figures と同じ並び。表は 'table'）と、ページの要点のひとこと */
export type PageInfo = { figures: Box[]; kinds: string[]; summary: string }

/** 記号や式を含む行の、AI が直した読み方（元の行と、読み方） */
export type LineReading = { text: string; speech: string }

/**
 * ページの図の範囲（線や矢印で描いた図・グラフ・表・写真など）と、ページの要点のひとことを AI に聞く。
 * 順に読むとき、図をまとめて説明し、タイトルの次に要点を言うのに使う
 */
export async function findFigures(
  image: { pageImage: string; pageWidth: number; pageHeight: number },
  signal?: AbortSignal,
): Promise<PageInfo> {
  const res = await apiFetch('/api/figures', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(image),
    signal: signal ?? AbortSignal.timeout(REPLY_TIMEOUT_MS),
  })
  const data = (await res.json().catch(() => ({}))) as {
    figures?: { box: Box; kind?: string }[]
    summary?: string
    error?: string
  }
  if (!res.ok || !Array.isArray(data.figures)) throw new Error(data.error ?? '図の範囲を取れませんでした。')
  return {
    figures: data.figures.map((f) => f.box),
    kinds: data.figures.map((f) => f.kind ?? 'other'),
    summary: typeof data.summary === 'string' ? data.summary : '',
  }
}

/** 記号や式を含む行の読み方を AI に直してもらう。lines は行と、その行のはじめの位置（ページに対する割合） */
export async function findReadings(
  image: { pageImage: string; pageWidth: number; pageHeight: number },
  lines: { text: string; x: number; y: number }[],
  signal?: AbortSignal,
): Promise<LineReading[]> {
  const res = await apiFetch('/api/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...image, lines }),
    signal,
  })
  const data = (await res.json().catch(() => ({}))) as { speech?: LineReading[]; error?: string }
  if (!res.ok || !Array.isArray(data.speech)) throw new Error(data.error ?? '読み方を作れませんでした。')
  return data.speech
}

/** 声での質問のやり取り（同じページで続けて聞いたとき、前の質問を踏まえて答えてもらう） */
export type AskTurn = { question: string; answer: string }

/**
 * ページについての質問に答えてもらう。box は答えが話している場所（なければ null）。
 * 答えは書いている途中から少しずつ届くので、届くたびに onAnswer（今までに届いた答え全体）を呼ぶ。
 * 返事は1行1つの JSON（サーバーの /api/ask を参照）
 */
export async function askAbout(
  req: {
    pageImage: string
    detailImage?: string
    pageWidth: number
    pageHeight: number
    question: string
    pageText: string
    focusText: string
    history: AskTurn[]
  },
  signal?: AbortSignal,
  onAnswer?: (soFar: string) => void,
): Promise<{ answer: string; box: Box | null }> {
  const res = await apiFetch('/api/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
    signal,
  })
  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error ?? '答えを作れませんでした。')
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let soFar = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (value) buffer += value
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line) as
        | { type: 'answer'; text: string }
        | { type: 'done'; answer: string; box: Box | null }
        | { type: 'error'; error: string }
      if (msg.type === 'answer') {
        soFar += msg.text
        onAnswer?.(soFar)
      } else if (msg.type === 'done') return { answer: msg.answer, box: msg.box ?? null }
      else throw new Error(msg.error)
    }
    if (done) throw new Error('答えを作れませんでした。')
  }
}

/** 表の1行（声に出す文と、その行の範囲。範囲が分からなければ null） */
export type TableRow = { text: string; box: Box | null }

/** 表を1行ずつ声に出す文にしてもらう。images は表の範囲を囲んだページ全体と、表の拡大 */
export async function findTableRows(images: CapturedImages, signal?: AbortSignal): Promise<TableRow[]> {
  const res = await apiFetch('/api/table', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(images),
    signal: signal ?? AbortSignal.timeout(REPLY_TIMEOUT_MS),
  })
  const data = (await res.json().catch(() => ({}))) as { rows?: TableRow[]; error?: string }
  if (!res.ok || !Array.isArray(data.rows)) throw new Error(data.error ?? '表を読めませんでした。')
  return data.rows
}
