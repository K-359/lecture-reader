import type { PDFPageProxy } from 'pdfjs-dist'
import type { MathItem, PageInfo } from './api'
import { looksLikeCode } from './codeSpeech'
import { findImages } from './images'
import { hasMath, showMarked } from './mathText'
import { pageLines, textBlocks, type Box, type PageLine, type TextHit } from './textLayer'

/**
 * ↓キーで順に読むための、ページの中の「読むもの」の並び。
 * 文字のまとまりと、貼られた画像（写真や画像の図）と、AI が見つけた図（線や矢印で描いた図・グラフ・表など）を、
 * 人が読む順に並べる。図の中のラベルは図の説明に含まれるので、別には読まない。
 */

/** breaks: 行ごとの、そこで文が切れるか（lines と同じ並び）。読むときに、続きの行はつなげ、切れる行の後で間をあける */
export type FlowHit = TextHit & { breaks?: boolean[] }

export type ReadingItem =
  | ({ type: 'text' } & FlowHit & { box: Box })
  | { type: 'image'; box: Box }
  /** n: AI の答えた図の何番目か */
  | { type: 'figure'; box: Box; n?: number }
  /** ページの要点のひとこと（AI が作る）。ページの上には場所がないので、範囲はページの外に置く */
  | { type: 'overview'; box: Box; text: string }
  /** 表の1行（AI が声に出す文にしたもの）。▼ で表の中を1行ずつたどる。table は行が入っている表の範囲 */
  | { type: 'row'; box: Box; text: string; table: Box }

/** 要点の範囲。ページの外にあるので、押した場所から探すときに見つからない */
const OVERVIEW_BOX: Box = { left: -1, top: -1, right: -1, bottom: -1 }

/** 最初のまとまりが、ページの題か。title は AI の答えた題の行（題がなければ空、まだ分からなければ undefined） */
export function startsWithTitle(items: ReadingItem[], title?: Box[]): boolean {
  const first = items[0]
  if (first?.type !== 'text') return false
  if (title) return title.some((b) => first.boxes.some((x) => sameBox(x, b)))
  // 文や式、図の中の数字だけの札（年表の「1990」など）は題ではない
  return first.box.top < 0.2 && /\p{L}/u.test(first.text) && !first.formula && !first.math && !/[。．.、，,]\s*$/.test(first.text)
}

/** ページの要点を、タイトルのすぐ次に入れる。タイトルがなければ一番前に入れる（最初の文の途中に割り込まないように） */
export function withOverview(items: ReadingItem[], text: string, title?: Box[]): ReadingItem[] {
  const overview: ReadingItem = { type: 'overview', box: OVERVIEW_BOX, text }
  let at = startsWithTitle(items, title) ? 1 : 0
  while (at > 0 && title && startsWithTitle(items.slice(at), title)) at++
  return [...items.slice(0, at), overview, ...items.slice(at)]
}

/** まとまりを、読む行の範囲ごとに見分ける名前。組み直しても、同じ行なら同じ名前になる */
export const partsOf = (item: ReadingItem): string[] =>
  (item.type === 'text' ? item.boxes : [item.box]).map((b) => `${item.type === 'overview' ? 'o' : ''}${[b.left, b.top, b.right, b.bottom].map((v) => v.toFixed(4)).join(',')}`)

/** これより狭い空白は、段や行の区切りとみなさない（ページの幅・高さに対する割合） */
const MIN_GAP = 0.004
/** 題の下の列とみなす幅（ページの幅に対する割合） */
const COLUMN_WIDTH = 0.2
const PAGE_NUMBER = /^\d{1,3}$/
/** 図の縁からこの距離（ページの幅に対する割合）までにある短い行は、図のラベルとみなす */
const LABEL_MARGIN = 0.025
const LABEL_MAX_CHARS = 15
/** 図のもう少し外まで、記号や数字だけのごく短い字は、図の部品とみなす */
const TINY_MARGIN = 0.06
/** 図の範囲を広げるときに見る、縁からの距離 */
const GROW_MARGIN = 0.08
/** 図の中の札とみなす式の長さ（「k = 3」「P(a|b)」など）。これより長い式は、図の近くにあっても必ず読む */
const TAG_CHARS = 7
/** かな・漢字がこれより多いまとまりは、図の中にあっても文とみなす */
const SENTENCE_KANA = 12

/** 範囲をすべて囲む範囲 */
export function bounds(boxes: Box[]): Box {
  return {
    left: Math.min(...boxes.map((b) => b.left)),
    top: Math.min(...boxes.map((b) => b.top)),
    right: Math.max(...boxes.map((b) => b.right)),
    bottom: Math.max(...boxes.map((b) => b.bottom)),
  }
}

/** 一方向に並べたとき、間にある空白の帯で切り分ける。一番広い空白の幅と、切り分けた組を返す */
function splitByGaps<T extends { box: Box }>(items: T[], axis: 'x' | 'y'): { gap: number; groups: T[][] } {
  const start = (b: Box) => (axis === 'y' ? b.top : b.left)
  const end = (b: Box) => (axis === 'y' ? b.bottom : b.right)
  const sorted = [...items].sort((a, b) => start(a.box) - start(b.box))
  const groups: T[][] = [[sorted[0]]]
  let reach = end(sorted[0].box)
  let widest = 0
  for (const item of sorted.slice(1)) {
    const gap = start(item.box) - reach
    if (gap > MIN_GAP) {
      groups.push([item])
      widest = Math.max(widest, gap)
    } else {
      groups[groups.length - 1].push(item)
    }
    reach = Math.max(reach, end(item.box))
  }
  return { gap: widest, groups }
}

/**
 * ページを空白の帯で上下・左右に切り分けていき、上から下、左から右の順に並べる（XY-cut）。
 * 左右の段の間の空白は、段の中の行間より広いので、広い方の空白で先に切ると段組みを正しく読める。
 */
function xyCut<T extends { box: Box }>(items: T[], aspect: number): T[] {
  if (items.length <= 1) return items
  const byY = splitByGaps(items, 'y')
  const byX = splitByGaps(items, 'x')
  // 題などが左右の列の両方にかかっていると、縦の空白の帯が見えず、左右の行を交互に読んでしまう。列になっている所を先に切り出す
  if (byX.groups.length === 1 && byY.groups.length > 2) {
    const part = findColumns(byY.groups, aspect)
    if (part) {
      const [from, to] = part
      return [byY.groups.slice(0, from), byY.groups.slice(from, to), byY.groups.slice(to)].flatMap((g) => xyCut(g.flat(), aspect))
    }
  }
  // 縦の空白は高さに対する割合なので、横の空白と同じ長さで比べられるように直す
  const yGap = byY.groups.length > 1 ? byY.gap * aspect : 0
  const xGap = byX.groups.length > 1 ? byX.gap : 0
  if (yGap === 0 && xGap === 0) {
    return [...items].sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left)
  }
  const groups = yGap >= xGap ? byY.groups : byX.groups
  return groups.flatMap((g) => xyCut(g, aspect))
}

const width = (items: { box: Box }[]) => Math.max(...items.map((i) => i.box.right)) - Math.min(...items.map((i) => i.box.left))

/**
 * 上下に並んだ行 rows のうち、左右の列に分かれている一番長い続き [何番目から, 何番目の手前まで]。なければ null。
 * 列とみなすのは、列の間の空白が中のどの行間よりも広く、どの列にも幅のあるものが 2 つ以上並んでいるとき
 * （幅の狭い列は、小さな表や図のラベルのことが多く、行ごとに読む方が分かりやすい）
 */
function findColumns<T extends { box: Box }>(rows: T[][], aspect: number): [number, number] | null {
  for (let length = rows.length - 1; length >= 2; length--) {
    for (let from = 0; from + length <= rows.length; from++) {
      const items = rows.slice(from, from + length).flat()
      const byX = splitByGaps(items, 'x')
      if (byX.groups.length < 2 || byX.groups.some((g) => g.length < 2 || width(g) < COLUMN_WIDTH)) continue
      if (byX.gap > splitByGaps(items, 'y').gap * aspect) return [from, from + length]
    }
  }
  return null
}

function overlapRatio(a: Box, b: Box): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left)
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
  if (w <= 0 || h <= 0) return 0
  return (w * h) / ((a.right - a.left) * (a.bottom - a.top))
}

type Parts = { text: Extract<ReadingItem, { type: 'text' }>[]; images: Box[]; aspect: number; page: PageLine[] }

const cache = new WeakMap<PDFPageProxy, Promise<Parts>>()

async function build(page: PDFPageProxy): Promise<Parts> {
  const viewport = page.getViewport({ scale: 1 })
  const [blocks, images, lines] = await Promise.all([textBlocks(page).catch(() => []), findImages(page), pageLines(page).catch(() => [])])
  const text = blocks
    .map((b) => ({ type: 'text' as const, ...b, box: bounds(b.boxes) }))
    // 点や記号だけのまとまり（「・・」など、縦に並べた省略の点）は読まない
    .filter((t) => t.math || /[\p{L}\p{N}]/u.test(t.text))
    // ページの下の方にある数字だけのまとまりは、ページ番号なので読まない
    .filter((t) => !(PAGE_NUMBER.test(t.text) && t.box.top > 0.85))
  return { text, images, aspect: viewport.height / viewport.width, page: lines }
}

function parts(page: PDFPageProxy): Promise<Parts> {
  let p = cache.get(page)
  if (!p) {
    p = build(page)
    cache.set(page, p)
  }
  return p
}

type TextItem = Extract<ReadingItem, { type: 'text' }>

const asItem = (t: TextHit): TextItem => ({ type: 'text', ...t, box: bounds(t.boxes) })

const KANA_KANJI = /[\u3040-\u30ff\u3400-\u9fff]/g

const kanaKanji = (s: string) => s.match(KANA_KANJI)?.length ?? 0

/** 文字データの行 line の日本語が、書き起こし text にどれだけ入っているか（0〜1）。日本語が少なければ null */
function coverage(line: string, text: string): number | null {
  const own = (line.match(KANA_KANJI) ?? []).join('')
  if (own.length < 4) return null
  const all = (text.match(KANA_KANJI) ?? []).join('')
  let hit = 0
  for (let i = 0; i + 2 <= own.length; i++) if (all.includes(own.slice(i, i + 2))) hit++
  return hit / (own.length - 1)
}

/**
 * AI が書き起こした式のまとまりを、文字データのまとまりと入れ替える。まとまりに入った行と、その式の切れはしは、別には読まない。
 * どのまとまりにも入らなかった行は、必ず残す（読み落とさないように）
 */
function withFormulas(text: TextItem[], math: MathItem[], aspect: number): TextItem[] {
  if (math.length === 0) return text
  const all = text.flatMap((t) => t.boxes.map((box, i) => ({ box, line: t.lines[i], math: t.mathLines?.[i] ?? t.math ?? false, garbled: t.garbled })))
  const rawOf = (b: Box) => all.find((l) => sameBox(l.box, b))
  const items = withoutRepeats(math).flatMap((m) => {
    // 式の入っていない、ただの文。文字データのほうが正確なので、そのまま使う
    if (!hasMath(m.text) && !m.say && !m.lines.some((b) => rawOf(b)?.math)) return []
    // プログラムのコードは、記号まで名前で読む（codeSpeech.ts）ので、文字データのまま使う
    // （化けた行と、数式の字の行は、「=」などでコードに見えても式）
    if (m.lines.some((b) => rawOf(b) && !rawOf(b)?.garbled && !rawOf(b)?.math && looksLikeCode(rawOf(b)?.line ?? ''))) return []
    // 番号を間違えて、関係のない文の行を入れてくることがある。書き起こしに出てこない文は入れない。文字データにない範囲は、画像で貼られた式
    // （図の軸の名前のような短い字も、書き起こしにその言葉がなければ入れない）
    const stray = (line: string) => {
      const words = (line.match(KANA_KANJI) ?? []).join('')
      return words.length > 0 && words.length < 4 && !(m.text.match(KANA_KANJI) ?? []).join('').includes(words)
    }
    const own = m.lines.map((b) => rawOf(b) ?? { box: b, line: '', math: true, garbled: false }).filter((l) => !stray(l.line)).filter((l) => (l.math && (l.line.match(KANA_KANJI)?.length ?? 0) < 8) || (coverage(l.line, m.text) ?? 1) >= 0.75)
    return own.length ? [{ own, formula: { text: m.text, say: m.say } }] : []
  })
  /** 書き起こした式のすぐ近くにあるか（分数の上下・行列の中の数など） */
  const touches = (a: Box, b: Box) => {
    const h = Math.max(a.bottom - a.top, b.bottom - b.top)
    const dx = Math.max(a.left - b.right, b.left - a.right, 0)
    const dy = Math.max(a.top - b.bottom, b.top - a.bottom, 0)
    return dx < h * aspect * 1.6 && dy < h * 0.5
  }
  /** 式のまとまりに入っている行か。書き起こしに入っているのに番号が抜けていた行と、式の範囲の中の切れはしも含める */
  const taken = (box: Box, line: string) => {
    for (const it of items) if (it.own.some((l) => sameBox(l.box, box))) return true
    const height = box.bottom - box.top
    for (const it of items) {
      const area = bounds(it.own.map((l) => l.box))
      const cx = (box.left + box.right) / 2
      const cy = (box.top + box.bottom) / 2
      const near = cy > area.top - height * 0.7 && cy < area.bottom + height * 0.7 && box.right > area.left && box.left < area.right
      const within = cx > area.left - 0.01 && cx < area.right + 0.01 && cy > area.top && cy < area.bottom
      const said = coverage(line, it.formula.text)
      const piece = !/[\u3040-\u30ff\u3400-\u9fff]{2}/.test(line)
      const words = (line.match(KANA_KANJI) ?? []).join('')
      // 折り返した文の終わりの、短い行（「確率を」など）
      const tail = words.length > 0 && words.length < 4 && it.formula.text.replace(/[\s、，。．,.]+$/, '').endsWith(words) && cy > area.top && cy < area.bottom + height * 1.2 && box.left < area.right && box.right > area.left
      if (tail || (within && words.length > 0 && words.length < 4 && it.formula.text.includes(words)) || (said === null && piece && (within || (line.length <= 12 && !line.includes('=') && it.own.some((l) => touches(l.box, box))))) || (said !== null && said >= 0.9 && near)) {
        it.own.push({ box, line, math: true, garbled: false })
        return true
      }
    }
    return false
  }
  // 切れはしが切れはしにつながっていることがあるので、増えなくなるまでくり返す
  for (let before = -1; before !== items.reduce((n, it) => n + it.own.length, 0); ) {
    before = items.reduce((n, it) => n + it.own.length, 0)
    for (const { box, line } of all) taken(box, line)
  }
  const rest = text.flatMap((t) => {
    // 間の行が式に入ったら、その前後を別のまとまりにする
    const runs: number[][] = [[]]
    t.boxes.forEach((b, i) => {
      if (taken(b, t.lines[i])) runs.push([])
      else runs[runs.length - 1].push(i)
    })
    if (runs.length === 1) return [t]
    return runs
      .filter((run) => run.length > 0)
      .map((run) => pick(t, run))
  })
  const formulas = items.map(({ own, formula }) => asItem({ text: own.map((l) => l.line).join(''), lines: own.map((l) => l.line), boxes: own.map((l) => l.box), math: true, formula }))
  return [...rest, ...formulas]
}

/** まとまり t の、run 番目の行だけのまとまり */
const pick = (t: TextItem, run: number[]): TextItem => {
  const mathLines = run.map((i) => t.mathLines?.[i] ?? false)
  const lines = run.map((i) => t.lines[i])
  return asItem({ ...t, math: mathLines.some(Boolean) || undefined, mathLines, lines, boxes: run.map((i) => t.boxes[i]), text: lines.join('') })
}

/** 「Step 1.」「手順2」「(3)」のような番号だけの行 */
const STEP_LABEL = /^(?:(?:step|手順|ステップ|問|例)\s*[(（]?\d+[)）]?|[(（]?\d+[)）.．])\s*[.．、:：]?$/i

/** 左の列に「Step 1.」「Step 2.」…、右の列にその中身が並んでいるとき、番号をそれぞれの中身の頭に付ける */
function withLabels(text: TextItem[]): TextItem[] {
  const labels = text.filter((t) => t.lines.length >= 2 && t.lines.every((l) => STEP_LABEL.test(l)))
  if (labels.length === 0) return text
  let out = text
  for (const t of labels) {
    const height = lineHeight(t)
    // 右の中身が 1 つのまとまりになっていたら、番号のある行の所で分ける
    const starts = (o: TextItem, i: number) => t.boxes.some((b) => o.boxes[i].left > b.right && Math.abs(o.boxes[i].top - b.top) < height * 0.7)
    out = out.flatMap((o) => {
      if (o === t || o.formula) return [o]
      const runs: number[][] = []
      o.lines.forEach((_, i) => {
        if (runs.length === 0 || starts(o, i)) runs.push([i])
        else runs[runs.length - 1].push(i)
      })
      return runs.length === 1 ? [o] : runs.map((run) => pick(o, run))
    })
    const owners = t.boxes.map((b) => out.find((o) => o !== t && o.box.left > b.right && Math.abs(o.boxes[0].top - b.top) < height * 0.7))
    if (owners.some((o) => !o) || new Set(owners).size !== owners.length) continue
    out = out.flatMap((o) => {
      const i = owners.indexOf(o)
      if (o === t) return []
      if (i < 0) return [o]
      const line = t.lines[i]
      const formula = o.formula && { text: `${line} ${o.formula.text}`, say: o.formula.say && `${line} ${o.formula.say}` }
      return [asItem({ ...o, text: `${line} ${o.text}`, lines: [line, ...o.lines], boxes: [t.boxes[i], ...o.boxes], mathLines: o.mathLines && [false, ...o.mathLines], formula })]
    })
  }
  return out
}

/** 「=」で次の行へ続く計算の間に、横に並んだ図が入ったら、図を計算の前に出す */
function keepEquations(items: ReadingItem[]): ReadingItem[] {
  const out = [...items]
  const formulaOf = (it: ReadingItem | undefined) => (it?.type === 'text' ? it.formula?.text : undefined)
  for (let i = 2; i < out.length; i++) {
    if (!/^\ue100\s*=/.test(formulaOf(out[i]) ?? '')) continue
    let from = i - 1
    // 間に入った、横に並んだもの（図・図の見出し）を飛ばす
    const here = out[i].box
    while (from >= 0 && !formulaOf(out[from]) && (out[from].box.right <= here.left || out[from].box.left >= here.right)) from--
    if (from < 0 || from === i - 1 || !formulaOf(out[from])) continue
    // 計算の始まり（「=」で始まらない式）まで戻る
    let start = from
    while (start > 0 && /^\ue100\s*=/.test(formulaOf(out[start]) ?? '') && formulaOf(out[start - 1])) start--
    out.splice(start, 0, ...out.splice(from + 1, i - from - 1))
  }
  return out
}

/** 前のまとまりと同じ式や言葉を、次のまとまりがもう一度くり返していたら、片方だけにする */
function withoutRepeats(math: MathItem[]): MathItem[] {
  const same = (s: string) => s.replace(/\\(?:l|c)?dots|[\s、，,。．.…（）()]|\\[,;! ]/g, '')
  const near = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom + 0.12 && a.bottom > b.top - 0.12
  const out: MathItem[] = []
  const kept = math.filter((m, i) => {
    // 広い範囲を書き起こしたまとまりの中に、すぐ近くのまとまりがそのまま入っている
    const text = same(m.text)
    const owner = text.length < 10 ? undefined : math.find((o, j) => j !== i && (same(o.text).length > text.length || (same(o.text) === text && j < i && overlapRatio(bounds(m.lines), bounds(o.lines)) > 0.5)) && same(o.text).includes(text) && near(bounds(m.lines), bounds(o.lines)))
    return !owner
  })
  // 外したまとまりの行は、入っていた先のまとまりの行にする（別に読まれないように）
  const moved = kept.map((o) => ({ ...o, lines: [...o.lines, ...math.filter((m) => !kept.includes(m) && same(o.text).includes(same(m.text)) && near(bounds(m.lines), bounds(o.lines))).flatMap((m) => m.lines)] }))
  for (const m of moved) {
    const prev = out.at(-1)
    const plain = (s: string) => s.replace(/\s/g, '')
    if (prev && m.lines.length > 0) {
      const a = plain(prev.text).replace(/\ue101$/, '')
      if (a.length >= 8 && plain(m.text).startsWith(a)) {
        out[out.length - 1] = { ...m, lines: [...prev.lines, ...m.lines] }
        continue
      }
      if (overlapRatio(bounds(m.lines), bounds(prev.lines)) > 0.5 && plain(prev.text).includes(plain(m.text))) {
        out[out.length - 1] = { ...prev, lines: [...prev.lines, ...m.lines] }
        continue
      }
      // 「よって、累積距離は、」のような前置きだけのまとまりは、すぐ下や横の式とつなげる
      const area = bounds(prev.lines)
      const next = bounds(m.lines)
      const follows = next.top < area.bottom + (area.bottom - area.top) * 2.5 && next.bottom > area.top
      if (follows && /[はがをでてと][、，,]?$/.test(prev.text) && !prev.text.includes('\ue100') && /^\ue100/.test(m.text)) {
        out[out.length - 1] = { lines: [...prev.lines, ...m.lines], text: prev.text + m.text, say: '' }
        continue
      }
      // 「…であるので、」のように、つなぎの言葉がどちらにも入っている
      const tail = /[\u3040-\u30ff\u3400-\u9fff]{3,}[、，,。．]?\s*$/.exec(prev.text)?.[0].trim()
      if (tail && m.text.startsWith(tail) && m.text.length > tail.length + 2) {
        out.push({ ...m, text: m.text.slice(tail.length).trim(), say: m.say.startsWith(tail) ? m.say.slice(tail.length).trim() : m.say })
        continue
      }
    }
    out.push(m)
  }
  return out
}

/** 図とみなさず、中の式や文を読むことにした範囲。n: AI の答えた図の何番目か */
type Opened = { box: Box; n: number }

/**
 * ページの図。AI が式や文だけの枠を図と答えていたら、中身のほうを残して図からは外す。
 * labels は、残った図の部品の行（外した図の部品は、ふつうの行として読む）
 */
function realFigures(info: PageInfo | undefined, text: TextItem[], images: Box[]): { figures: Box[]; kinds: string[]; from: number[]; labels: Box[]; opened: Opened[] } {
  if (!info) return { figures: [], kinds: [], from: [], labels: [], opened: [] }
  const formulas = text.filter((t) => t.formula)
  const keep = info.figures.map((f, i) => {
    if (info.kinds[i] === 'formula') return false
    // 枠で囲んだプログラムを図と答えたとき。コードは 1 行ずつ読む
    const lines = text.flatMap((t) => t.boxes.flatMap((b, n) => (t.lines[n] && overlapRatio(b, f) > 0.5 ? [t.lines[n]] : [])))
    if (!['photo', 'flow', 'table'].includes(info.kinds[i]) && lines.length >= 2 && lines.filter(looksLikeCode).length >= lines.length / 2) return false
    // 枠で囲んだ、文だけの注や手順。図として説明すると、同じ文を 2 回聞くことになる
    if (info.kinds[i] === 'other' && !images.some((img) => overlapRatio(img, f) > 0.5) && lines.length >= 2 && lines.filter(isWording).length >= lines.length * 0.75) return false
    // 種類のはっきりした図は残す（状態遷移図や表には、式の札や数が並んでいる）
    if (info.kinds[i] !== 'other' || formulas.length === 0) return true
    const count = (ts: TextItem[]) => ts.flatMap((t) => t.boxes).filter((b) => overlapRatio(b, f) > 0.5).length
    const all = count(text)
    return all === 0 || count(formulas) / all < 0.6
  })
  const own = info.figures.map((_, i) => info.ownLabels?.[i] ?? info.labels)
  const labels = info.ownLabels ? info.ownLabels.filter((_, i) => keep[i]).flat() : info.labels
  const spoken = (info.reading ?? []).flatMap((r) => ('lines' in r ? r.lines : []))
  const all = text.flatMap((t) => t.boxes.map((b, i) => ({ b, line: t.lines[i] })))
  // AI の答える範囲は少しきついことがあるので、すぐ近くにある自分の部品（labels の短い字）が入るまで広げる。
  // 隣の図の部品まで入れると、1 つの図の説明で両方の話をしてしまう。別に読むと答えた見出しは入れない
  const wide = (f: Box, n: number): Box =>
    own[n].reduce((box, l) => {
      const line = all.find((x) => sameBox(x.b, l))?.line ?? ''
      const near = l.left < f.right + GROW_MARGIN && l.right > f.left - GROW_MARGIN && l.top < f.bottom + GROW_MARGIN && l.bottom > f.top - GROW_MARGIN
      const apart = overlapRatio(l, f) < 0.5 && spoken.some((s) => sameBox(s, l))
      return near && !apart && line.length > 0 && line.length <= LABEL_MAX_CHARS ? bounds([box, l]) : box
    }, f)
  const area = (b: Box) => (b.right - b.left) * (b.bottom - b.top)
  type Figure = { box: Box; kind: string; from: number; labels: Box[] }
  const out: Figure[] = []
  for (const f of info.figures.flatMap((box, i): Figure[] => (keep[i] ? [{ box: wide(box, i), kind: info.kinds[i], from: i, labels: own[i] }] : []))) {
    // 図のすぐ下の凡例や、2 段に分けて書いた表の続きを、別の図と答えることがある。別々に説明すると、同じ図を 2 回聞くことになる
    const part = out.find((o) => {
      const [big, small] = area(o.box) >= area(f.box) ? [o, f] : [f, o]
      const gap = Math.max(f.box.top - o.box.bottom, o.box.top - f.box.bottom)
      const across = small.box.left > big.box.left - 0.03 && small.box.right < big.box.right + 0.03
      const legend = small.kind === 'other' && area(small.box) < area(big.box) * 0.2 && gap < 0.02
      const both = bounds([o.box, f.box])
      // 間に、どちらの部品でもない字があれば、別の図
      const clean = all.every(({ b }) => overlapRatio(b, both) < 0.5 || overlapRatio(b, o.box) > 0.5 || overlapRatio(b, f.box) > 0.5 || [...o.labels, ...f.labels].some((l) => sameBox(l, b)))
      return across && clean && big.kind !== 'photo' && (legend || (o.kind === f.kind && gap < 0.01))
    })
    if (!part) out.push(f)
    else {
      if (area(f.box) > area(part.box)) part.kind = f.kind
      part.box = bounds([part.box, f.box])
      part.labels = [...part.labels, ...f.labels]
    }
  }
  return { figures: out.map((f) => f.box), kinds: out.map((f) => f.kind), from: out.map((f) => f.from), labels, opened: info.figures.flatMap((box, n) => (keep[n] ? [] : [{ box, n }])) }
}

/** 図の部品ではなく、文として書いてある行か */
const isWording = (line: string) => kanaKanji(line) >= 6 && kanaKanji(line) / line.replace(/\s/g, '').length > 0.35

/** ページの文字（読む順。式は書き起こしたもの）。質問や図の説明のときに、画像と一緒に AI に渡す */
export const textOf = (items: ReadingItem[]): string =>
  items.flatMap((it) => (it.type === 'text' ? [it.formula ? showMarked(it.formula.text) : it.lines.join('\n')] : [])).join('\n')

/** title: 題の行（題がなければ空、まだ分からなければ undefined） */
export type PageContent = { items: ReadingItem[]; figures: Box[]; kinds: string[]; title?: Box[] }

/**
 * ページの「読むもの」を読む順に並べた一覧と、ページの図。
 * info は AI が見つけた図の範囲（pageFigures.ts）、math は AI が書き起こした式（pageMath.ts）。
 * まだ分からなければ省く（文字と貼られた画像だけで並べる）
 */
export async function pageContent(page: PDFPageProxy, info?: PageInfo, math: MathItem[] = []): Promise<PageContent> {
  const { text: raw, images, aspect, page: lines } = await parts(page)
  const flow = flowOf(lines, aspect)
  const text = withLabels(withFormulas(raw, math, aspect))
  const { figures, kinds, from, labels: parted, opened } = realFigures(info, text, images)
  /** AI が、図とは別に読むと答えた行 */
  const spoken = (info?.reading ?? []).flatMap((r) => ('lines' in r ? r.lines : []))
  // 図の中の短い字は、読む順のほうに番号が紛れていても、図の部品とみなす
  const lineOf = (b: Box) => text.flatMap((t) => (t.formula ? [] : t.boxes.flatMap((x, i) => (sameBox(x, b) ? [t.lines[i]] : []))))[0]
  const isPart = (l: Box) => figures.some((f) => overlapRatio(l, f) > 0.9) && lineOf(l) !== undefined && kanaKanji(lineOf(l)!) <= 6 && lineOf(l)!.length <= LABEL_MAX_CHARS
  const labels = parted.filter((l) => isPart(l) || !spoken.some((s) => sameBox(s, l)))
  /** 画像で貼られた式で、書き起こしに入っているもの */
  const written = (img: Box) => math.some((m) => m.lines.some((b) => overlapRatio(b, img) > 0.8) || (m.lines.length > 1 && overlapRatio(img, bounds(m.lines)) > 0.6))
  // 図の中にある画像やラベルは、図の説明に含まれるので別には読まない
  const inFigure = (b: Box) => figures.some((f) => overlapRatio(b, f) > 0.5)
  // 文字の影として貼られた画像（同じ字が上に重ねて書いてある）は読まない
  const isShadow = (img: Box) => raw.some((t) => t.boxes.reduce((sum, b) => sum + overlapRatio(img, b), 0) > 0.4)
  const imageItems: ReadingItem[] = images.filter((b) => !inFigure(b) && !isShadow(b) && !written(b)).map((box) => ({ type: 'image', box }))
  const figureItems: ReadingItem[] = figures.map((box, i) => ({ type: 'figure', box, n: from[i] }))
  const title = info?.title?.length ? raw.find((t) => t.boxes.some((b) => info.title!.some((x) => sameBox(x, b)))) : titleOf(raw)
  const textItems: ReadingItem[] = text
    // 画像の上に重ねて書かれた短いラベルも、画像の説明に含まれる。文章は、下に絵（枠や背景）が敷いてあるだけの本文なので読む
    .filter((t) => isBody(t) || t.formula || isTitle(t, title) || !images.some((img) => overlapRatio(t.box, img) > 0.8 && !isShadow(img)))
    .flatMap((t) => (isTitle(t, title) ? [t] : outsideFigures(t, figures, kinds, aspect, labels, spoken)))
  const inOrder = keepEquations(xyCut([...textItems, ...imageItems, ...figureItems], aspect))
  const titled = info?.title && titleLines(info.title, raw, flow)
  const isHeading = (t: TextItem) => (titled ? titled.some((b) => t.boxes.some((x) => sameBox(x, b))) : isTitle(t, title))
  const items = planned(mendCode(inOrder, aspect), info, opened, flow, isHeading) ?? linked(mendRows(mendCode(inOrder, aspect), aspect).flatMap((it): ReadingItem[] => (it.type === 'text' ? splitItems(it, flow) : [it])), flow, isHeading).map((it) => withBreaks(it, flow))
  return { items: withoutEchoes(items), figures, kinds, title: titled }
}

/**
 * 式の書き起こしに、すぐ隣の行の文まで入っていることがある。同じ文がそのまま入っていると確かめられたときだけ、隣の行のほうは読まない
 * （範囲は、書き起こしのまとまりに入れる）
 */
function withoutEchoes(items: ReadingItem[]): ReadingItem[] {
  const plain = (s: string) => showMarked(s).normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')
  const textIn = (it: TextItem) => plain(it.formula?.text ?? it.lines.join(''))
  // 行列の間の「=」だけのような、字も数もない書き起こしは、読んでも意味がない
  const out = items.filter((it) => it.type !== 'text' || !it.formula || /[\p{L}\p{N}]/u.test(showMarked(it.formula.text)))
  for (let i = 0; i < out.length; i++) {
    const it = out[i]
    if (it.type !== 'text' || it.garbled) continue
    const own = textIn(it)
    if (own.length < 12) continue
    const near = (o: ReadingItem | undefined): o is TextItem =>
      o?.type === 'text' && o.formula !== undefined && textIn(o).includes(own) && o.box.top < it.box.bottom + 0.1 && o.box.bottom > it.box.top - 0.1
    const at = [i - 1, i + 1].find((k) => near(out[k]))
    if (at === undefined) continue
    const owner = out[at] as TextItem
    const extra = it.boxes.flatMap((b, k) => (owner.boxes.some((x) => sameBox(x, b)) ? [] : [k]))
    out[at] = { ...owner, lines: [...owner.lines, ...extra.map((k) => it.lines[k])], boxes: [...owner.boxes, ...extra.map((k) => it.boxes[k])], mathLines: undefined, breaks: undefined }
    ;(out[at] as TextItem).box = bounds((out[at] as TextItem).boxes)
    out.splice(i, 1)
    i -= 1
  }
  return out
}

/**
 * AI の答えた題の行のうち、本当に題のもの。すぐ下の箇条書きや文まで題と答えたり、題のないページで本文の始まりを題と答えたりする
 * （そのまま使うと、要点が題の直後ではなく、本文の途中に入る）
 */
function titleLines(title: Box[], raw: TextItem[], flow: Flow): Box[] {
  const height = (b: Box) => b.bottom - b.top
  const out: Box[] = []
  // 答えた行より上に、もっと大きい字の題があれば、番号の答え間違い
  const top = titleOf(raw)
  if (top && title.length > 0 && title.every((b) => b.top >= top.box.bottom && height(b) < lineHeight(top) * 0.92)) return titleLines(top.boxes, raw, flow)
  for (const box of title) {
    const block = raw.find((t) => t.boxes.some((b) => sameBox(b, box)))
    const at = block?.boxes.findIndex((b) => sameBox(b, box)) ?? -1
    if (!block || at < 0) continue
    const cover = title[0].top > 0.2
    if (out.length > 0 && (flow.starts(box, block.lines[at]) || /[。．.、,，]\s*$/.test(block.lines[at]) || height(box) < height(out[0]) * (cover ? 0.6 : 0.8))) break
    out.push(box)
    // 折り返した題の、答えに入っていない続き
    for (let i = at + 1; i < block.lines.length && !title.some((b) => sameBox(b, block.boxes[i])); i++) {
      if (flow.score(lineAt(block, i - 1), lineAt(block, i), block.boxes) <= JOIN) break
      out.push(block.boxes[i])
    }
  }
  const last = out.at(-1)
  const end = last && raw.flatMap((t) => t.lines.filter((_, i) => sameBox(t.boxes[i], last)))[0]
  // 3 行も続く文や、途中で切れる文は、題ではなく本文
  return (out.length >= 3 && out[0].top < 0.2) || (end && /[、,，]\s*$/.test(end)) ? [] : out
}

/** 半分以上がコードの行か。コードは、行の並びのまま 1 つで読む */
const isCodeBlock = (t: TextItem) => t.lines.length >= 2 && t.lines.filter(looksLikeCode).length >= t.lines.length / 2

/** AI の答えた順番が、読む行のこれだけを含んでいなければ、当てにしない */
const PLAN_COVERAGE = 0.6

/** 行頭の箇条書きの印・番号。ここから別の項目が始まる */
const ITEM_START = /^\s*(?:[•・●○◦▪■□◆◇▶►‣✓➢★☆※–*]|-(?![\d.])|\d{1,2}[.)．、](?!\d)|[①-⑳❶-❿➀-➓]|[(（][\da-zA-Z][)）]|例\s*\d*\s*[)）:：]|[QＱAＡ]\d*[.．:：])/
/** 前の行の続きとしか読めない始まり（助詞・小さいかな・句読点・閉じるかっこ） */
const MUST_JOIN =
  /^(?:[をぁぃぅぇぉっゃゅょァィゥェォッャュョーんン、,，。．)）」』】\]}]|が(?![くん])|の(?![ちりこぞばみ])|に(?!ほ|ゅ)|と(?![もてりくこ]|なり)|で(?![はもすきし])|は(?![じずいなやったかしる]))/
/** 前の行の続きのことが多い始まり */
const MAY_JOIN = /^(?:[がのにとで]|へ(?!ん)|や(?![りす])|も(?![しうのと])|する|した|して|され|せよ|から|まで|より|ない|なる|なっ|ある|いる|いう|[きくけりるれろめみげえうい])/
/** まだ続く終わり方。HARD は、そこで文が終わることのない助詞 */
const HARD_OPEN = /(?:[をがにはの]|から|まで|より|および|または|かつ|[(（「『{])\s*$/
const LEFT_OPEN = /(?:[でともへや]|ば|り|し|く|れ|え|け|て|って|する|した|である|という|・)\s*$/
const ENDS = /[。．.！？!?;；][)）」』]?\s*$/
/** 「第3回」「入力:」のように、同じ形で始まる行が並んでいるもの */
const LABELLED = /^(?:第\s*\d+|[^:：、,，。]{1,14}[:：])/

const sameHead = (a: string, b: string) => a.length >= 6 && a.slice(0, 6) === b.slice(0, 6) && kanaKanji(a.slice(0, 6)) >= 2

/** 上下に並んだ 2 つの行。row は同じまとまりのほかの行（折り返しの右端を知るため） */
type FlowLine = { text: string; box: Box; formula?: boolean }
type Flow = {
  /** 上の行 a から下の行 b へ、1 つの文として続いているか（正なら続く。大きいほど確か） */
  score: (a: FlowLine, b: FlowLine, row?: Box[], same?: boolean) => number
  /** 箇条書きの印などで始まる行か */
  starts: (box: Box, text: string, formula?: boolean) => boolean
  /** PDF から取り出したままの行（まとまりの 1 行目は、箇条書きの印が除いてある） */
  raw: (box: Box, text: string) => string
  aspect: number
}

/**
 * 折り返した文の続きか、別に書いた行かを見分ける。AI の答えた「続けて読む行」は、箇条書きの項目をまとめて入れたり、
 * 折り返しの途中で分けたりするので、行頭の印・右の端まで書いてあるか・字下げ・中央ぞろえ・字の大きさ・行間・言葉の切れ方で決める
 */
function flowOf(page: PageLine[], aspect: number): Flow {
  const keyOf = (b: Box) => `${b.left.toFixed(6)},${b.top.toFixed(6)},${b.right.toFixed(6)}`
  const known = new Map(page.map((l) => [keyOf(l.box), l.text]))
  const marks = page.filter((l) => /^\s*[•●○◦▪■□◆◇▶►‣]\s*$/.test(l.text))
  const pageRight = Math.max(0, ...page.filter((l) => kanaKanji(l.text) >= 4).map((l) => l.box.right))
  const raw = (box: Box, text: string) => known.get(keyOf(box)) ?? text
  const starts = (box: Box, text: string, formula = false) => {
    // 式の行の「−」は、箇条書きの印ではない
    if (ITEM_START.test(formula ? text.replace(/^\s*[–*\-→]/, '') : raw(box, text))) return true
    const h = box.bottom - box.top
    return marks.some((m) => Math.abs(m.box.top - box.top) < h * 0.4 && m.box.right <= box.left + 0.002 && box.left - m.box.right < h * aspect * 3)
  }
  const score: Flow['score'] = (a, b, row = [], same) => {
    // 式の行は字が化けているので、書き起こしたほうを見る
    const above = (a.formula ? a.text : raw(a.box, a.text)).trim()
    const below = (b.formula ? b.text : raw(b.box, b.text)).trim()
    if (starts(b.box, b.text, b.formula)) return -9
    const ha = a.box.bottom - a.box.top
    const hb = b.box.bottom - b.box.top
    const h = Math.min(ha, hb)
    const gap = (b.box.top - a.box.bottom) / h
    if (b.box.top <= a.box.top + h * 0.5 || gap > 1.2 || b.box.left >= a.box.right || b.box.right <= a.box.left) return -9
    if (ENDS.test(above)) return -8
    const ratio = a.formula || b.formula ? 1 : ha / hb
    if (ratio < 0.75 || ratio > 1.33) return -9
    if (MUST_JOIN.test(below) && gap < 0.8) return 9
    if (ratio < 0.87 || ratio > 1.15) return -9
    // 「…に対しては、」のすぐ下の式
    if (b.formula && gap < 0.8 && /[はがをにと][、,，]\s*$/.test(above)) return 9
    if (/[:：]\s*$/.test(above) || /^[→⇒➡]/.test(below)) return -7
    // 「数を入れてください: 1」「数を入れてください: 4」のように、同じ言葉で始まる行の並び。「見出し: 値」だけの行も、そこで終わっている
    if (sameHead(above, below) || /[^:：]{4,}[:：]\s*[-−]?\d[\d.\s−-]{0,12}$/.test(above)) return -7
    // かっこが閉じていなければ、まだ続く
    if ((above.match(/[(（「]/g)?.length ?? 0) > (above.match(/[)）」]/g)?.length ?? 0)) return 5
    /** 1 文字の幅 */
    const em = (h / 1.1) * aspect
    const right = Math.max(b.box.right, ...row.map((r) => r.right))
    const short = (right - a.box.right) / em
    const length = (a.box.right - a.box.left) / em
    const indent = (b.box.left - a.box.left) / em
    let s = 0
    // 右の端まで書いてあれば折り返し。まだ書けるのに終わっていれば、そこで切れている
    if (short < 1.6) s += 1
    else if (short > 3) s -= Math.min(3, short / 2.5)
    if (a.formula) s -= 1
    else if (length > 10 && (pageRight - a.box.right) / em < 2.5) s += 2
    else if (short < 1.6 && row.filter((r) => Math.abs(r.right - a.box.right) < em * 1.6).length >= 3) s += 2
    if (length > 14) s += 1
    else if (length < 7) s -= 1
    if (starts(a.box, a.text, a.formula)) s += indent < 0.4 ? -1.5 : indent < 3.5 ? 1 : 0
    else if (Math.abs(indent) < 0.5) s += 0.3
    else if (indent > 0.8) s -= 2
    const centered = Math.abs((a.box.left + a.box.right - b.box.left - b.box.right) / 2 / em) < 0.8 && Math.abs(indent) > 1
    if (centered && !HARD_OPEN.test(above)) s -= 3
    // 1 行まるごとかっこで囲んだ注は、そこで終わっている
    if (/^[(（].*[)）]$/.test(above)) s -= 3
    if (MAY_JOIN.test(below)) s += 2.5
    // 1〜2 字だけの行は、離れて取り出された切れはし
    if (above.length <= 2) s -= 1
    else if (HARD_OPEN.test(above)) s += 4
    else if (LEFT_OPEN.test(above)) s += 2.5
    else if (/[はがをにとでばてし][、,，]\s*$/.test(above)) s += 3
    else if (/[、,，]\s*$/.test(above)) s += 2
    // 語の途中（「プロ／セス」）
    else if (/[ァ-ヴー]$/.test(above) && /^[ァ-ヴー]/.test(below)) s += 1.5
    if (LABELLED.test(below)) s -= LABELLED.test(above) ? 5 : 2
    if (/^[(（「“]/.test(below)) s -= 1.5
    // 「1 はじめに」のように、番号のあとをあけて書いた見出し
    if (/^\d{1,2}\s+[ァ-ヶ\u4e00-\u9fff]/.test(below)) s -= 5
    if (gap > 0.8) s -= 1.5
    if (same !== undefined) s += same ? 1 : -0.5
    return s
  }
  return { score, starts, raw, aspect }
}

/** 点がこれより大きければ、続きの行とみなす。別のまとまりとして取り出された行どうしは、行間が広いので、より確かなときだけ */
const JOIN = 0.6
const JOIN_APART = 1.6


/** 行ごとに読むもの（箇条書きの別々の項目が 1 つのまとまりになっていたら分ける。ranks があれば、別々に読むと答えた行も分ける） */
function splitItems(t: TextItem, flow: Flow, ranks?: number[]): TextItem[] {
  if (t.formula || isCodeBlock(t) || t.lines.length < 2) return [t]
  const runs: number[][] = [[0]]
  for (let i = 1; i < t.lines.length; i++) {
    const same = ranks && ranks[i] >= 0 && ranks[i - 1] >= 0 ? ranks[i] === ranks[i - 1] : undefined
    // 番号とその中身は離さない
    if (STEP_LABEL.test(t.lines[i - 1])) {
      runs[runs.length - 1].push(i)
      continue
    }
    const code = looksLikeCode(t.lines[i]) || looksLikeCode(t.lines[i - 1])
    const score = code ? 0 : flow.score(lineAt(t, i - 1), lineAt(t, i), t.boxes, same)
    // 上の行から続いていれば、AI が別々に読むと答えても分けない
    if (score <= JOIN && (flow.starts(t.boxes[i], t.lines[i]) || same === false)) runs.push([i])
    else runs[runs.length - 1].push(i)
  }
  return runs.length === 1 ? [t] : runs.map((run) => pick(t, run))
}

const lineAt = (t: TextItem, i: number): FlowLine => ({ text: t.lines[i], box: t.boxes[i] })

/** まとまりの一番上の行か、一番下の行。書き起こした式は、同じ高さの切れはしを 1 つの行とみなし、書き起こしの文字を使う */
function edge(t: TextItem, side: 'top' | 'bottom'): FlowLine {
  if (!t.formula) return lineAt(t, side === 'top' ? 0 : t.lines.length - 1)
  const text = showMarked(t.formula.text)
  // 文の行があれば、その中から選ぶ（上下に少しはみ出した、式の切れはしではなく）
  const math = side === 'top' ? t.formula.text.startsWith('\ue100') : t.formula.text.endsWith('\ue101')
  const wordy = math ? [] : t.boxes.filter((_, i) => kanaKanji(t.lines[i]) >= 4)
  const seed = (wordy.length ? wordy : t.boxes).reduce((x, b) => (side === 'top' ? b.top < x.top : b.bottom > x.bottom) ? b : x)
  const middle = (b: Box) => (b.top + b.bottom) / 2
  const row = t.boxes.filter((b) => middle(b) > seed.top && middle(b) < seed.bottom)
  return { text, box: { ...bounds([seed, ...row]), top: seed.top, bottom: seed.bottom }, formula: true }
}

/** つなげた書き起こしの長さの上限。長すぎると、意味で読む文も 1 度に長くなる。助詞から始まる続きは、切ると分からないので長めにする */
const MAX_JOINED = 250
const MAX_MUST_JOIN = 600

/** 続けて読む 2 つのまとまりを 1 つにする。どちらかが式なら、式の書き起こしと文をつなげたものを読む */
function joined(a: TextItem, b: TextItem): TextItem {
  const wordsOf = (t: TextItem) => t.formula?.text ?? t.lines.join('')
  const saysOf = (t: TextItem) => t.formula?.say || wordsOf(t)
  // 「…の場合」のすぐ後に式が来るときは、間をあける
  // 書き起こしのほうが、折り返しの先の字まで書いていることがある（「…とする」と「ると、」）
  if (a.formula && !b.formula) {
    const next = wordsOf(b).trim()
    const n = [4, 3, 2, 1].find((k) => /^[\u3040-\u309f]+$/.test(next.slice(0, k)) && next.length > k && a.formula!.text.endsWith(next.slice(0, k)))
    if (n) a = { ...a, formula: { text: a.formula.text.slice(0, -n), say: a.formula.say.endsWith(next.slice(0, n)) ? a.formula.say.slice(0, -n) : a.formula.say } }
  }
  const gap = /[\u3040-\u30ff\u3400-\u9fff)）」]$/.test(wordsOf(a)) && !HARD_OPEN.test(wordsOf(a)) && b.formula && !/^[\u3040-\u30ff\u3400-\u9fff、，,。．.]/.test(wordsOf(b)) ? '、' : ''
  const mathLines = [a, b].flatMap((t) => t.lines.map((_, i) => t.mathLines?.[i] ?? false))
  const lines = [...a.lines, ...b.lines]
  return asItem({
    text: lines.join(''),
    lines,
    boxes: [...a.boxes, ...b.boxes],
    mathLines,
    math: a.math || b.math || undefined,
    formula: a.formula || b.formula ? { text: wordsOf(a) + gap + wordsOf(b), say: a.formula?.say || b.formula?.say ? saysOf(a) + gap + saysOf(b) : '' } : undefined,
  })
}

/** 文が途中で切れて、別々のまとまりになっているものをつなげる（「…とす」と「ると、」、式と「となる。」など）。並びは変えない */
function linked(items: ReadingItem[], flow: Flow, isHeading: (t: TextItem) => boolean, sameRank: (a: Box, b: Box) => boolean | undefined = () => undefined): ReadingItem[] {
  const out = [...items]
  const readable = (it: ReadingItem): it is TextItem => it.type === 'text' && !it.garbled && (Boolean(it.formula) || (!it.math && !isCodeBlock(it) && !looksLikeCode(it.lines[0]) && !looksLikeCode(it.lines[it.lines.length - 1])))
  for (let i = 0; i < out.length; i++) {
    const a = out[i]
    if (!readable(a)) continue
    const tail = edge(a, 'bottom')
    let best = -1
    let bestScore = 0
    out.forEach((b, j) => {
      if (j === i || !readable(b)) return
      const head = edge(b, 'top')
      const must = MUST_JOIN.test(b.formula ? head.text : flow.raw(head.box, head.text))
      if ((a.formula || b.formula) && (a.formula?.text ?? a.text).length + (b.formula?.text ?? b.text).length > (must ? MAX_MUST_JOIN : MAX_JOINED)) return
      const same = sameRank(a.boxes[a.boxes.length - 1], b.boxes[0])
      let score = flow.score(tail, head, [...a.boxes, ...b.boxes], same)
      if (score <= (same ? JOIN : JOIN_APART)) score = 0
      // 「入力:」の横に、その中身が書いてある
      const beside = Math.abs(b.box.top - tail.box.top) < lineHeight(b) * 0.4 && b.box.left >= tail.box.right
      if (score === 0 && same && beside && /[:：]\s*$/.test(tail.text)) score = 1
      if (score === 0 && beside && STEP_LABEL.test(a.text.trim())) score = 8
      // 表の行のように、短い字を横に並べて書いたもの（続けて読むと答えたときだけ）
      if (score === 0 && same && beside && !a.formula && !b.formula && a.text.length <= LABEL_MAX_CHARS && b.text.length <= LABEL_MAX_CHARS && !ENDS.test(a.text) && !ENDS.test(b.text)) score = 0.5
      // 式どうしと、式の後と、式で始まるものの前は、文の続きだとはっきりしているときだけ（見出しとその下の式を、1 つの文にしない）
      if (score < 9 && a.formula && (b.formula || a.formula.text.endsWith('\ue101'))) score = 0
      if (score < 9 && b.formula?.text.startsWith('\ue100') && !/[、,，]\s*$/.test(tail.text) && !HARD_OPEN.test(tail.text) && !LEFT_OPEN.test(tail.text)) score = 0
      if (score < 9 && isHeading(a)) score = 0
      // 式の横や下に続く「となる。」など。式の範囲は凸凹しているので、上下の並びでは見つからない
      const near = b.box.top < a.box.bottom + lineHeight(b) * 2 && b.box.bottom > a.box.top + lineHeight(b)
      if (score === 0 && a.formula && !ENDS.test(tail.text) && (same || j === i + 1) && near && j > i && must) score = 1
      if (score > bestScore) [best, bestScore] = [j, score]
    })
    if (best < 0) continue
    const [b] = out.splice(best, 1)
    if (best < i) i--
    out[i] = joined(a, b as TextItem)
    i--
  }
  return out
}

/**
 * すぐ上にあるものを、下のものより後に読まないように直す。図を、その上の見出しや問いより先に読むと答えることが多い。
 * 同じ段で上下に並んでいて、間に何もないものだけを見る（左右の段の順は、AI の答えのまま）
 */
function topFirst(items: ReadingItem[]): ReadingItem[] {
  const out = [...items]
  const width = (b: Box) => b.right - b.left
  const across = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left)
  const isAbove = (up: Box, low: Box) => {
    const gap = low.top - up.bottom
    // 字下げした式の、左上にある見出しも、すぐ上にあるとみなす
    const wide = across(up, low) >= Math.min(width(up), width(low)) * 0.5 || (gap < 0.06 && across(up, low) > 0 && up.left <= low.left)
    if (gap < -0.02 || gap > 0.15 || !wide) return false
    return !out.some(({ box: z }) => z !== up && z !== low && z.top >= up.bottom - 0.01 && z.bottom <= low.top + 0.01 && across(z, up) > 0 && across(z, low) > 0)
  }
  for (let round = 0; round < 60; round++) {
    const pair = out.flatMap((low, i) => {
      const j = out.findIndex((up, k) => k > i && isAbove(up.box, low.box))
      return j < 0 ? [] : [[i, j]]
    })[0]
    if (!pair) break
    const [moved] = out.splice(pair[1], 1)
    out.splice(pair[0], 0, moved)
  }
  return out
}

/** 閉じるかっこだけの行（「}」「});」など） */
const CLOSERS = /^[{}()[\];,\s]+$/

/**
 * 間をあけて書いたコードの続きを、元のコードに戻す。空の行の下の「return 0;」「}」が別のまとまりになっていると、
 * コードの説明を聞き終えたあとに、終わりの 2 行だけをもう一度読む。中かっこが閉じていないコードの下にあるものを、その続きとみなす
 */
function mendCode(items: ReadingItem[], aspect: number): ReadingItem[] {
  const out = [...items]
  const isText = (it: ReadingItem): it is TextItem => it.type === 'text' && !it.formula && !it.garbled
  const closing = (t: TextItem) => t.lines.every((l) => CLOSERS.test(l))
  for (let i = 0; i < out.length; i++) {
    const code = out[i]
    if (!isText(code) || !code.lines.some(looksLikeCode) || closing(code)) continue
    const text = code.lines.join('')
    if ((text.match(/{/g)?.length ?? 0) <= (text.match(/}/g)?.length ?? 0)) continue
    const h = lineHeight(code)
    const next = out
      .filter((t): t is TextItem => t !== code && isText(t) && t.lines.every((l) => looksLikeCode(l) || CLOSERS.test(l)))
      .filter((t) => t.box.top > code.box.bottom - h && t.box.top < code.box.bottom + h * 3 && t.box.left < code.box.right && t.box.left > code.box.left - h * aspect && Math.abs(lineHeight(t) / h - 1) < 0.15)
      .sort((a, b) => a.box.top - b.box.top)[0]
    if (!next) continue
    out.splice(out.indexOf(next), 1)
    i = out.indexOf(code)
    out[i] = joined(code, next)
    i--
  }
  // どのコードの続きでもない「}」は、聞いても何のことか分からないので読まない
  return out.filter((it) => !(isText(it) && closing(it)))
}

/** 図のすぐ上にあれば、その図の見出しとみなす距離（ページの高さに対する割合） */
const CAPTION_GAP = 0.1

/** AI の答えた順番に入っていないもの it を、並び order の何番目に入れるか。位置だけでは決められなければ undefined */
function placeFor(it: ReadingItem, order: ReadingItem[]): number | undefined {
  // ページの一番下の、欄外の字
  if (it.type === 'text' && it.box.top > 0.93) return order.length
  // 図の中にあるものは、その図のすぐ後
  const around = order.findIndex((o) => o.type === 'figure' && it.type !== 'figure' && overlapRatio(it.box, o.box) > 0.5)
  if (around >= 0) {
    let at = around + 1
    while (at < order.length && order[at].type !== 'figure' && overlapRatio(order[at].box, order[around].box) > 0.5) at++
    return at
  }
  const beside = order.filter((o) => o.box.left < it.box.right && o.box.right > it.box.left)
  const middle = (it.box.top + it.box.bottom) / 2
  // 図の見出しは、図の前
  const below = beside.filter((o) => o.box.top >= middle).sort((a, b) => a.box.top - b.box.top)[0]
  if (it.type === 'text' && below?.type === 'figure' && below.box.top - it.box.bottom < CAPTION_GAP) return order.indexOf(below)
  // ほかは、すぐ上にあるもの（横に重なっている一番近いもの）のあと。同じ高さに 2 つあれば、先に読むほうのあと
  const above = beside.filter((o) => (o.box.top + o.box.bottom) / 2 < it.box.top)
  if (above.length === 0) return undefined
  const nearest = Math.max(...above.map((o) => o.box.bottom))
  return order.findIndex((o) => above.includes(o) && o.box.bottom > nearest - 0.03) + 1
}

/**
 * 両端をそろえた文では、字の間が広く空いた行が、いくつかに分かれて取り出される（「…（略称:」「alpha」「beta」）。
 * 次の行へ続く文の途中にある、横に並んだ切れはしを、元の行に戻す
 */
function mendRows(items: ReadingItem[], aspect: number, sameRank: (a: Box, b: Box) => boolean | undefined = () => undefined): ReadingItem[] {
  const out = [...items]
  const scraps = out.filter((it): it is TextItem => it.type === 'text' && !it.formula && !it.garbled && it.lines.length === 1).sort((a, b) => a.box.left - b.box.left)
  for (const scrap of scraps) {
    const h = lineHeight(scrap)
    // コードの行の右に離して書いたコメントは、その行の一部
    const comment = /^(?:\/\/|\/\*)/.test(scrap.lines[0])
    for (const [n, t] of out.entries()) {
      if (t.type !== 'text' || t === scrap || t.formula || t.garbled || (isCodeBlock(t) && !comment)) continue
      const i = t.boxes.findIndex((b, k) => (k < t.boxes.length - 1 || comment) && Math.abs(b.top - scrap.box.top) < h * 0.3 && Math.abs(b.bottom - b.top - h) < h * 0.15 && (comment ? scrap.box.left > b.left && scrap.box.right > b.right : scrap.box.left >= b.right) && scrap.box.left - b.right < h * aspect * 4 && scrap.box.right <= t.box.right + h * aspect * 2 && (comment || sameRank(t.boxes[k + 1], scrap.box)))
      if (i < 0 || ENDS.test(t.lines[i])) continue
      const lines = t.lines.with(i, `${t.lines[i]} ${scrap.lines[0]}`)
      out[n] = asItem({ ...t, lines, text: lines.join(''), boxes: t.boxes.with(i, bounds([t.boxes[i], scrap.box])) })
      out.splice(out.indexOf(scrap), 1)
      break
    }
  }
  return out
}

/** 行ごとに、そこで文が切れるかを調べておく（読むときに使う。segments.ts） */
function withBreaks(it: ReadingItem, flow: Flow, sameRank: (a: Box, b: Box) => boolean | undefined = () => undefined): ReadingItem {
  if (it.type !== 'text' || it.formula || it.garbled || it.lines.length < 2) return it
  if (isCodeBlock(it)) return { ...it, breaks: it.lines.map(() => false) }
  const breaks = it.lines.map((line, i) => i < it.lines.length - 1 && !looksLikeCode(line) && flow.score(lineAt(it, i), lineAt(it, i + 1), it.boxes, sameRank(it.boxes[i], it.boxes[i + 1])) <= JOIN)
  return { ...it, breaks }
}

/**
 * AI の答えた「読む順」（info.reading）に並べ直す。どこまでが 1 つの文かは、行の並びと言葉から決める（flowOf）。
 * 答えに入っていないものも、必ず全部残す。すぐ上にあるもののあとに入れる。答えが当てにならなければ null
 */
function planned(items: ReadingItem[], info: PageInfo | undefined, opened: Opened[], flow: Flow, isHeading: (t: TextItem) => boolean): ReadingItem[] | null {
  const plan = info?.reading
  if (!plan?.length) return null
  const listed = (b: Box) => plan.findIndex((r) => 'lines' in r && r.lines.some((l) => sameBox(l, b)))
  const rankOf = (b: Box) => {
    const own = listed(b)
    if (own >= 0) return own
    // 図とみなさなかった枠の中の行は、その図を読む順番
    const frame = opened.find((o) => overlapRatio(b, o.box) > 0.5)
    return frame ? plan.findIndex((r) => 'figure' in r && r.figure === frame.n) : -1
  }
  const all = items.flatMap((it) => (it.type === 'text' ? it.boxes.map(rankOf) : []))
  if (all.length > 0 && all.filter((r) => r >= 0).length < all.length * PLAN_COVERAGE) return null

  const sameRank = (a: Box, b: Box) => {
    const [x, y] = [listed(a), listed(b)]
    return x < 0 || y < 0 ? undefined : x === y
  }

  const ranks = new Map<ReadingItem, number>()
  /** 同じまとまりから分けたものの、すぐ上のもの */
  const before = new Map<ReadingItem, ReadingItem>()
  const pieces = mendRows(items, flow.aspect, sameRank).flatMap((item): ReadingItem[] => {
    if (item.type !== 'text') return [item]
    const own = item.boxes.map(rankOf)
    // 答えに入っていない行は、すぐ上の行と一緒にする
    own.forEach((r, i) => {
      if (r < 0) own[i] = i > 0 ? own[i - 1] : (own.find((x) => x >= 0) ?? -1)
    })
    return splitItems(item, flow, own).map((piece, i, all) => {
      if (i > 0) before.set(piece, all[i - 1])
      return piece
    })
  })
  for (const item of pieces) {
    if (item.type === 'figure') ranks.set(item, plan.findIndex((r) => 'figure' in r && r.figure === item.n))
    else if (item.type !== 'text') ranks.set(item, -1)
    else {
      const known = item.boxes.map(rankOf).filter((r) => r >= 0)
      const count = (r: number) => known.filter((x) => x === r).length
      // 式の行がいくつかの順番に散っていたら、一番多いもの（同じ数なら先のもの）にする。文とコードは、始まりの行の順番
      ranks.set(item, known.length === 0 ? -1 : item.formula ? [...known].sort((a, b) => a - b).reduce((a, b) => (count(b) > count(a) ? b : a)) : known[0])
    }
  }
  // 同じ段の上下に並んだ行が、逆の順にならないように（左右の段の行を 1 つにまとめて答えることがある）
  for (const [piece, above] of before) if (ranks.get(piece)! >= 0) ranks.set(piece, Math.max(ranks.get(piece)!, ranks.get(above)!))
  /** 同じ順番の中では、AI の答えた行の並びの順 */
  const within = (it: ReadingItem) => {
    const r = plan[ranks.get(it)!]
    const at = it.type === 'text' && 'lines' in r ? r.lines.findIndex((l) => it.boxes.some((b) => sameBox(b, l))) : 0
    return at < 0 ? Infinity : at
  }
  const order = pieces.filter((it) => ranks.get(it)! >= 0).sort((a, b) => ranks.get(a)! - ranks.get(b)! || within(a) - within(b) || pieces.indexOf(a) - pieces.indexOf(b))
  // 左右の段の行を交互に並べて答えたときは、同じ段の続きを、すぐ上の行のあとに戻す
  for (const [piece, above] of before) {
    const [from, to] = [order.indexOf(piece), order.indexOf(above) + 1]
    if (from < 0 || to < 1 || from <= to) continue
    const area = bounds([piece.box, above.box])
    if (order.slice(to, from).some((o) => o.box.left < area.right && o.box.right > area.left)) continue
    order.splice(from, 1)
    order.splice(to, 0, piece)
  }
  // 答えに入っていないものは、近くにあるものの前か後へ
  pieces.forEach((it, i) => {
    if (order.includes(it)) return
    order.splice(placeFor(it, order) ?? order.indexOf(pieces[i - 1]) + 1, 0, it)
  })
  return linked(topFirst(order), flow, isHeading, sameRank).map((it) => withBreaks(it, flow, sameRank))
}

const lineHeight = (t: TextItem) => t.boxes[0].bottom - t.boxes[0].top

/** スライドの題。ページの上の方で一番大きい字のまとまり。図の枠の中にあっても、必ず読む */
function titleOf(text: TextItem[]): TextItem | undefined {
  const tallest = Math.max(0, ...text.map(lineHeight))
  return text.find((t) => t.box.top < 0.15 && t.text.length >= 3 && !t.math && lineHeight(t) >= tallest * 0.95)
}
const isTitle = (t: TextItem, title: TextItem | undefined) => title !== undefined && sameBox(t.boxes[0], title.boxes[0])

/** 図のラベルではなく本文らしいか（文の終わりがある、1行が長い、3行以上ある） */
const isBody = (t: TextHit) => t.lines.length >= 3 || t.lines.some((l) => /[。．]\s*$/.test(l) || l.length > LABEL_MAX_CHARS)

/**
 * 文字のまとまりから、図の中にある行を除く。図の上の説明文と、表の中の数字が1つのまとまりになっていることがあるので、
 * まとまりごとではなく1行ずつ見る（まとまりごと除くと、図の上の説明文まで読まなくなる）。
 * labels: AI が答えた、図の部品になっている行。これがあれば、図の近くや枠の中にあるだけの見出し・問い・式は残す。
 * spoken: AI が、図とは別に読むと答えた行。記号や数字だけの字と、表のマスのほかは、必ず残す
 */
function outsideFigures(t: TextItem, figures: Box[], kinds: string[], aspect: number, labels: Box[], spoken: Box[] = []): TextItem[] {
  if (figures.length === 0) return [t]
  // AI が答える図の範囲は少しきついことがあり、図の縁のすぐ外にある短いラベル（「プロセス1」など）がこぼれる。
  // 1〜2行の短いまとまりは、図の縁から少し外までにかかっていれば、図のラベルとみなす
  // （長い行は図の外の本文、3行以上のまとまりはコードや箇条書きなので、そのまま読む）
  const loose = figures.map((f) => ({
    left: f.left - LABEL_MARGIN,
    right: f.right + LABEL_MARGIN,
    top: f.top - LABEL_MARGIN / aspect,
    bottom: f.bottom + LABEL_MARGIN / aspect,
  }))
  const inside = (b: Box) => figures.some((f) => overlapRatio(b, f) > 0.5)
  const nearby = (b: Box) => loose.some((f) => overlapRatio(b, f) > 0)
  if (labels.length > 0) {
    const labelled = (b: Box) => labels.some((l) => sameBox(l, b)) && nearby(b)
    // 等号などのある式は、図の部品と言われても読む（図の説明では、式の形までは伝わらない）
    // ただし「k = 3」「P(a|b)」のような、図の中のごく短い札は、図の説明に任せる
    if (t.formula) {
      /** 部品の多い表のような図の、数だけの計算（「3+5=8」など） */
      const isCell = (b: Box, text: string) => figures.some((f) => overlapRatio(b, f) > 0.7 && labels.filter((l) => overlapRatio(l, f) > 0.5).length >= 8) && kanaKanji(text) <= 4 && showMarked(text).length <= 24 && !/[A-Za-z]/.test(showMarked(text))
      // 表のマスは、表の行として読む
      if (figures.some((f, i) => kinds[i] === 'table' && overlapRatio(t.box, f) > 0.7)) return []
      if (kanaKanji(t.formula.text) >= SENTENCE_KANA) return [t]
      const part = t.boxes.filter(labelled).length > t.boxes.length / 2
      // 図の札を並べて写したもの（「x → ○ → y」「x = 1、w、y」「s > 0 なら」など）。図の説明が話すので、もう一度は読まない。
      // 両辺のある、ちゃんとした式は、AI が図の部品と言っても残す（読み落とすより、2 回読むほうがよい）
      if (part && t.boxes.every((b) => inside(b)) && !t.boxes.some((b) => spoken.some((s) => sameBox(s, b))) && (!hasEquation(t.formula.text) || isCell(t.box, t.formula.text))) return []
      const short = showMarked(t.formula.text).replace(/\s/g, '').length <= TAG_CHARS && inside(t.box)
      return part && (short || !/[=<>≤≥]|\\(?:le|ge|approx|to|frac|sum)/.test(t.formula.text)) ? [] : [t]
    }
    // 化けた字の交じった、どの式にも入らなかった短い札
    if (t.math && t.boxes.every(nearby) && t.lines.every((l) => l.length <= LABEL_MAX_CHARS && kanaKanji(l) < 8 && !/=\s*[^\d\s.−-]/.test(l))) return []
    // 文として読むもの。図の部品と言われても、表のマスでなければ読む（図の説明で伝わらないと、だれにも読まれなくなる）
    const whole = t.lines.join('')
    // 「・・・ 11 12」の点は、箇条書きの印ではなく、目盛りの省略
    const heading = /^\s*(?:\d+[.．、]|[①-⑳❶-❿•●]|・(?!\s*[・…])|[(（]\d+[)）])/.test(whole) && kanaKanji(whole) >= 4
    // 1 行に続けて書いた文か、何行かに折り返して句点で終わる文。数や記号の多い行（チャートのマスなど）は文とみなさない
    const wordy = kanaKanji(whole) / whole.replace(/\s/g, '').length > 0.55
    const sentence = heading || (kanaKanji(whole) >= SENTENCE_KANA && ((t.lines.length === 1 && wordy) || /[。．.]\s*$/.test(whole))) || (kanaKanji(whole) >= 4 && /[!！?？。．.]\s*$/.test(whole))
    const inTable = (b: Box) => figures.some((f, i) => kinds[i] === 'table' && overlapRatio(b, f) > 0.5)
    // AI が挙げ忘れた、図の中や縁の短い字（「1」「x1」「10」など）も部品とみなす
    const tiny = (line: string) => line.length <= 6 && !KANA_KANJI_ONE.test(line)
    const around = (b: Box) => figures.some((f) => b.left < f.right + TINY_MARGIN && b.right > f.left - TINY_MARGIN && b.top < f.bottom + TINY_MARGIN / aspect && b.bottom > f.top - TINY_MARGIN / aspect)
    // マスの多い表やチャートでは、AI が部品を全部は挙げきれない。中にある短い行も部品とみなす
    const dense = figures.filter((f) => labels.filter((l) => overlapRatio(l, f) > 0.5).length >= 8)
    const cell = (b: Box, line: string) => inTable(b) || (dense.some((f) => overlapRatio(b, f) > 0.5) && (line.length <= LABEL_MAX_CHARS || /[●・…]|\d.*\d/.test(line)))
    const kept = (b: Box, line: string) => spoken.some((s) => sameBox(s, b)) && !labels.some((l) => sameBox(l, b)) && (kanaKanji(line) >= 2 || (!inside(b) && /[A-Za-z]{2,}/.test(line))) && !inTable(b)
    return without(
      t,
      (b, line) => !kept(b, line) && (
        (cell(b, line) && !sentence) ||
        // 見出しのまとまりに続けて取り出された、図の中の短い札（「入力層」など）
        (labelled(b) && inside(b) && line.length <= 6 && t.lines.length > 1 && !sentence) ||
        (labelled(b) && (!(sentence || (looksLikeCode(line) && !inside(b))) || inTable(b))) ||
        (inside(b) && !KANA_KANJI_ONE.test(line) && line.length <= LABEL_MAX_CHARS) ||
        (tiny(line) && t.lines.every(tiny) && around(b))),
    )
  }
  const label = !t.formula && t.lines.length <= 2 && t.lines.every((l) => l.length <= LABEL_MAX_CHARS)
  if (label && t.boxes.some(nearby)) return []
  if (t.formula) return inside(t.box) ? [] : [t]
  return without(t, inside)
}
/** 「A = B + C」のような、両辺のある式が入っているか（「x = 1」のような値だけの札は除く） */
const hasEquation = (marked: string) =>
  !/\\(?:x?rightarrow|to|bigcirc)(?![a-zA-Z])|→/.test(marked) &&
  // 値を並べただけのもの（「a = 0 ・ b = 0.3」）は、図の札
  !/^(?:\w[₀-₉\w]*\s*=\s*[-−]?[\d.]+[\s・、，,]*)+$/.test(showMarked(marked).trim()) &&
  showMarked(marked)
    .split(/[、，,\n]/)
    .map((s) => s.replace(/[(（]\w[₀-₉\w]*\s*=\s*[-−]?[\d.]+[)）]/g, ''))
    .some((s) => /[^\s=]\s*=\s*\S/.test(s) && s.replace(/\s/g, '').length > 8)

const KANA_KANJI_ONE = /[\u3040-\u30ff\u3400-\u9fff]/

/** まとまりから、drop に当たる行を除く。何も残らなければ空 */
function without(t: TextItem, drop: (b: Box, line: string) => boolean): TextItem[] {
  const keep = t.boxes.map((b, i) => !drop(b, t.lines[i]))
  if (keep.every(Boolean)) return [t]
  const boxes = t.boxes.filter((_, i) => keep[i])
  if (boxes.length === 0) return []
  const lines = t.lines.filter((_, i) => keep[i])
  const mathLines = t.mathLines?.filter((_, i) => keep[i])
  return [{ ...t, text: lines.join(''), lines, boxes, box: bounds(boxes), math: mathLines ? mathLines.some(Boolean) || undefined : t.math, mathLines }]
}

const sameBox = (a: Box, b: Box) =>
  Math.abs(a.left - b.left) < 1e-6 &&
  Math.abs(a.top - b.top) < 1e-6 &&
  Math.abs(a.right - b.right) < 1e-6 &&
  Math.abs(a.bottom - b.bottom) < 1e-6

/**
 * 順に読む場所として覚えておく範囲。文字のまとまりは1行目の範囲にする
 * （図が分かって図の中の行が除かれても、1行目が残っていれば同じまとまりだと分かるように）
 */
export function anchorOf(item: ReadingItem): Box {
  return item.type === 'text' ? item.boxes[0] : item.box
}

/**
 * 前に読んだ（押した）範囲 box（anchorOf）が、一覧の何番目か。
 * 図が分かって一覧が組み直されても、同じものか、それを含む図か、その上にある一番近いものを返す
 */
export function locate(items: ReadingItem[], box: Box, line = ''): number {
  // 同じ範囲のものが 2 つあるとき（1 行を左右に分けたなど）は、文字も同じものを選ぶ
  const exact = line ? items.findIndex((it) => it.type === 'text' && it.lines[0] === line && sameBox(it.boxes[0], box)) : -1
  if (exact >= 0) return exact
  const same = items.findIndex((it) => sameBox(it.box, box) || (it.type === 'text' && it.boxes.some((b) => sameBox(b, box))))
  if (same >= 0) return same
  return indexNear(items, (box.left + box.right) / 2, (box.top + box.bottom) / 2)
}

/** 押した場所 (x, y) にある、または上にある一番近い「読むもの」の番号。↓を押したときにその次から読む */
export function indexNear(items: ReadingItem[], x: number, y: number): number {
  const inside = items.findIndex((it) => x >= it.box.left && x <= it.box.right && y >= it.box.top && y <= it.box.bottom)
  if (inside >= 0) return inside
  let best = -1
  items.forEach((it, i) => {
    if (it.box.top <= y) best = i
  })
  return best
}

/** 表の行を、その表のすぐ後ろに入れる。rows は表の範囲と、その表の行（行の範囲が分からなければ表の範囲を使う） */
export function withRows(items: ReadingItem[], tables: { box: Box; rows: { text: string; box: Box | null }[] }[]): ReadingItem[] {
  if (tables.length === 0) return items
  return items.flatMap((item) => {
    const table = item.type === 'figure' ? tables.find((t) => sameBox(t.box, item.box)) : undefined
    if (!table) return [item]
    // 行の範囲が分からないときは、表を行の数で上から等分した範囲にする（行ごとに違う範囲にして、どの行か見分けられるように）
    const n = table.rows.length
    const h = (table.box.bottom - table.box.top) / n
    const rows: ReadingItem[] = table.rows.map((r, i) => ({
      type: 'row',
      box: r.box ?? { ...table.box, top: table.box.top + h * i, bottom: table.box.top + h * (i + 1) },
      text: r.text,
      table: table.box,
    }))
    return [item, ...rows]
  })
}

/**
 * 押した場所で見つけた文字のまとまりから、図の中にある行を除く（図の上の説明文と、表の中の数字が
 * 1つのまとまりになっていることがあるため）。除くと何も残らなければ、そのまま返す
 */
export function trimToOutsideFigures(hit: TextHit, figures: Box[]): TextHit {
  if (figures.length === 0 || hit.formula) return hit
  const keep = hit.boxes.map((b) => !figures.some((f) => overlapRatio(b, f) > 0.5))
  if (keep.every(Boolean) || !keep.some(Boolean)) return hit
  const lines = hit.lines.filter((_, i) => keep[i])
  return { ...hit, text: lines.join(''), lines, boxes: hit.boxes.filter((_, i) => keep[i]) }
}
