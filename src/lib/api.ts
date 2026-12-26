import { apiFetch, withTimeout } from './apiFetch'
import type { CapturedImages } from './capture'
import { markBareMath, markMath } from './mathText'
import type { Box, PageLine } from './textLayer'

export type ReadUnit = 'line' | 'block'

export async function readAt(
  images: CapturedImages,
  x: number,
  y: number,
  unit: ReadUnit,
  signal: AbortSignal,
  /** 画像に描いた四角の中を、すべて書き起こす（x, y の近くだけではなく） */
  region = false,
): Promise<string> {
  const res = await apiFetch('/api/read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...images, x, y, unit, region }),
    signal: withTimeout(signal),
  })
  const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string }
  if (!res.ok || typeof data.text !== 'string') {
    throw new Error(data.error ?? '読み取りに失敗しました。')
  }
  return markMath(data.text)
}

/** 説明してほしい場所。point: クリックした点（その点にある図全体を説明）、rect: ドラッグで選んだ範囲 */
export type ExplainTarget = ({ type: 'point'; x: number; y: number }) | ({ type: 'rect' } & Box)

export type FigureKind = 'graph' | 'table' | 'flow' | 'diagram' | 'photo' | 'code' | 'text' | 'formula' | 'other' | 'none'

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

/** 図を説明するときの手がかり */
export type ExplainContext = {
  /** ページの文字。図の中の記号や値が何を表すかを確かめるのに使う */
  pageText?: string
  /** 図の中の字と、その範囲。数字や言葉を見間違えないように */
  words?: PageLine[]
}

type ExplainLine =
  | ({ type: 'summary' } & ExplainSummary)
  | ({ type: 'step' } & ExplainStep)
  | ({ type: 'done' } & Explanation)
  | { type: 'error'; error: string }

/** 式に印を付ける。AI が $ を付け忘れた短い式も含める */
const markAll = (text: string) => markBareMath(markMath(text))

/**
 * 図を説明させる。ひとこと（summary）が先に届いたら onSummary を呼び、くわしい説明は 1 文ごとに onStep を呼び、くわしい説明まで全部そろったら返す。
 * 返事は1行1つの JSON（サーバーの /api/explain を参照）
 */
export async function explainAt(
  images: CapturedImages,
  target: ExplainTarget,
  signal: AbortSignal,
  onSummary?: (s: ExplainSummary) => void,
  context: ExplainContext = {},
  /** くわしい説明の 1 文が書けるたびに呼ぶ */
  onStep?: (step: ExplainStep) => void,
): Promise<Explanation> {
  const res = await apiFetch('/api/explain', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...images, target, ...context, words: sendLines(context.words ?? []) }),
    signal: withTimeout(signal),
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
      if (msg.type === 'summary') onSummary?.({ ...msg, summary: markAll(msg.summary) })
      else if (msg.type === 'step') onStep?.({ text: markAll(msg.text), box: msg.box })
      else if (msg.type === 'done') {
        return { ...msg, summary: markAll(msg.summary), steps: msg.steps.map((st) => ({ ...st, text: markAll(st.text) })) }
      }
      else throw new Error(msg.error)
    }
    if (done) throw new Error('図の説明を作れませんでした。')
  }
}

/**
 * ページの図の範囲と、図の種類（figures と同じ並び。表は 'table'）と、ページの要点のひとこと。
 * labels: 図の部品になっている行（箱の中の字・軸の名前など）の範囲。図の説明に含まれるので、別には読まない。
 * ownLabels: labels を図ごとに分けたもの（figures と同じ並び）。
 * title: 題の行の範囲（題がなければ空）。reading: 読む順。文字は、続けて 1 つの文章として読む行の範囲、図は figures の番号
 */
export type PageInfo = { figures: Box[]; kinds: string[]; summary: string; labels: Box[]; ownLabels?: Box[][]; title?: Box[]; reading?: ({ figure: number } | { lines: Box[] })[] }

/** 式を含むまとまり。lines はまとまりを作っている行の範囲、text は書き起こし、say は声に出すときだけ使う文（なければ空） */
export type MathItem = { lines: Box[]; text: string; say: string }

type PageImage = { pageImage: string; pageWidth: number; pageHeight: number }

const sendLines = (lines: (PageLine & { formula?: boolean })[]) =>
  lines.map(({ text, box, math, formula }) => ({ text, ...box, formula: formula ?? math }))

/**
 * ページの図の範囲（線や矢印で描いた図・グラフ・表・写真など）と、ページの要点のひとことを AI に聞く。
 * 順に読むとき、図をまとめて説明し、タイトルの次に要点を言うのに使う。lines はページの行の一覧（図の部品の行を答えてもらう）
 */
export async function findFigures(image: PageImage, lines: PageLine[] = [], signal?: AbortSignal): Promise<PageInfo> {
  const res = await apiFetch('/api/figures', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...image, lines: sendLines(lines) }),
    signal: withTimeout(signal),
  })
  const data = (await res.json().catch(() => ({}))) as {
    figures?: { box: Box; kind?: string; labels?: number[] }[]
    summary?: string
    title?: number[]
    reading?: ({ figure: number } | { lines: number[] })[]
    error?: string
  }
  if (!res.ok || !Array.isArray(data.figures)) throw new Error(data.error ?? '図の範囲を取れませんでした。')
  const boxesOf = (numbers: number[] = []) => numbers.flatMap((n) => (lines[n] ? [lines[n].box] : []))
  return {
    figures: data.figures.map((f) => f.box),
    title: data.title && boxesOf(data.title),
    reading: (data.reading ?? []).map((r) => ('lines' in r ? { lines: boxesOf(r.lines) } : r)),
    kinds: data.figures.map((f) => f.kind ?? 'other'),
    summary: typeof data.summary === 'string' ? markAll(data.summary) : '',
    labels: data.figures.flatMap((f) => boxesOf(f.labels)),
    ownLabels: data.figures.map((f) => boxesOf(f.labels)),
  }
}

/** 書き間違いに気づいた AI が「… 実際には …」と書き直したものは、直したほうだけを使う */
const corrected = (text: string) => text.replace(/^[\s\S]*(?:\.{3}|…|[。、）)$])\s*(?:実際には|正しくは|訂正)[:：、\s]*(?=\$)/, '')

/** ページの中の式を、まとまりごとに書き起こしてもらう。lines はページの行の一覧（formula: 式らしい行） */
export async function findMath(image: PageImage, lines: (PageLine & { formula: boolean })[], signal?: AbortSignal): Promise<MathItem[]> {
  const res = await apiFetch('/api/math', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...image, lines: sendLines(lines) }),
    signal: withTimeout(signal),
  })
  const data = (await res.json().catch(() => ({}))) as { items?: { lines: number[]; text: string; say?: string }[]; error?: string }
  if (!res.ok || !Array.isArray(data.items)) throw new Error(data.error ?? '式を書き起こせませんでした。')
  return data.items.flatMap((it) => {
    const boxes = it.lines.flatMap((n) => (lines[n] ? [lines[n].box] : []))
    return boxes.length ? [{ lines: boxes, text: markBareMath(markMath(corrected(it.text).replace(/^\s*[•・●○◦▪■□◆◇▶‣]\s*/, ''))), say: markBareMath(markMath(it.say ?? '')) }] : []
  })
}

/** 意味で読む文を作ってもらうもの。text は、式なら LaTeX（$…$）、コードと、矢印などの入った文（text）ならそのまま */
export type GistItem = { kind: 'formula' | 'code' | 'text'; text: string } & Box

/** 式や長いコードを、記号の代わりに意味で読むための文。items と同じ並び（作れなかったものは空文字） */
export async function findGists(image: PageImage, items: GistItem[], pageText: string, signal?: AbortSignal): Promise<string[]> {
  const res = await apiFetch('/api/gist', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...image, items, pageText }),
    signal: withTimeout(signal),
  })
  const data = (await res.json().catch(() => ({}))) as { says?: string[]; error?: string }
  if (!res.ok || !Array.isArray(data.says)) throw new Error(data.error ?? '式の説明を作れませんでした。')
  return items.map((_, i) => markMath(data.says![i] ?? ''))
}

/** 声での質問のやり取り（同じページで続けて聞いたとき、前の質問を踏まえて答えてもらう） */
export type AskTurn = { question: string; answer: string }

/** 答えの start 文字目からの文が話している場所（特定の場所の話でなければ null） */
export type AnswerPlace = { start: number; box: Box | null }

/**
 * ページについての質問に答えてもらう。答えは書いている途中から少しずつ届くので、答えか場所が届くたびに、
 * onAnswer（今までに届いた答え全体と、文ごとの場所）を呼ぶ。lines はページの行の一覧（話している場所を、行の番号で答えてもらう）。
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
  lines: PageLine[],
  signal?: AbortSignal,
  onAnswer?: (soFar: string, places: AnswerPlace[]) => void,
): Promise<{ answer: string; places: AnswerPlace[] }> {
  const res = await apiFetch('/api/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...req, lines: sendLines(lines) }),
    signal: withTimeout(signal),
  })
  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error ?? '答えを作れませんでした。')
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let soFar = ''
  let places: AnswerPlace[] = []
  type Place = { start: number; lines: number[]; box: Box | null }
  const placeOf = ({ start, lines: own, box }: Place): AnswerPlace => ({ start, box: areaOf(own.flatMap((n) => (lines[n] ? [lines[n].box] : [])), box) })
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
        | ({ type: 'place' } & Place)
        | { type: 'done'; answer: string; places?: Place[] }
        | { type: 'error'; error: string }
      if (msg.type === 'answer') {
        soFar += msg.text
        onAnswer?.(soFar, places)
      } else if (msg.type === 'place') {
        places = [...places, placeOf(msg)]
        if (soFar) onAnswer?.(soFar, places)
      } else if (msg.type === 'done') return { answer: msg.answer, places: (msg.places ?? []).map(placeOf) }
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
    signal: withTimeout(signal),
  })
  const data = (await res.json().catch(() => ({}))) as { rows?: TableRow[]; error?: string }
  if (!res.ok || !Array.isArray(data.rows)) throw new Error(data.error ?? '表を読めませんでした。')
  return data.rows.map((row) => ({ ...row, text: markMath(row.text) }))
}

/** 先に作る講義は、難しいページでは 1 分を超えることがある（待っている人はいないので、長く待つ） */
const CAREFUL_TIMEOUT_MS = 120_000

/** ページを通して読むときの講義を作ってもらう。1〜2 文書けるたびに onTalk を呼び、最後まで書けたら終わる */
export async function lectureAt(
  req: PageImage & { before: string; careful: boolean },
  lines: PageLine[],
  formulas: { lines: number[]; text: string }[],
  onTalk: (step: ExplainStep) => void,
): Promise<void> {
  const res = await apiFetch('/api/lecture', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...req, lines: sendLines(lines), formulas }),
    signal: req.careful ? withTimeout(undefined, CAREFUL_TIMEOUT_MS) : withTimeout(undefined),
  })
  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error ?? 'このページの話を作れませんでした。')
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
      const msg = JSON.parse(line) as { type: 'talk'; text: string; lines: number[]; box: Box | null } | { type: 'done' } | { type: 'error'; error: string }
      if (msg.type === 'talk') onTalk({ text: markAll(msg.text), box: areaOf(msg.lines.flatMap((n) => (lines[n] ? [lines[n].box] : [])), msg.box) })
      else if (msg.type === 'done') return
      else throw new Error(msg.error)
    }
    if (done) throw new Error('このページの話を作れませんでした。')
  }
}

/** 話している場所。行が分かっていれば、その行を全部囲む（AI の答えた範囲より正確）。なければ AI の答えた範囲 */
function areaOf(boxes: Box[], box: Box | null): Box | null {
  if (boxes.length === 0) return box
  return {
    left: Math.min(...boxes.map((b) => b.left)),
    top: Math.min(...boxes.map((b) => b.top)),
    right: Math.max(...boxes.map((b) => b.right)),
    bottom: Math.max(...boxes.map((b) => b.bottom)),
  }
}
