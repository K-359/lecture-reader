import type { PDFPageProxy } from 'pdfjs-dist'
import { findImages } from './images'
import { textBlocks, type Box, type TextHit } from './textLayer'

/**
 * ↓キーで順に読むための、ページの中の「読むもの」の並び。
 * 文字のまとまりと、貼られた画像（写真や画像の図）と、AI が見つけた図（線や矢印で描いた図・グラフ・表など）を、
 * 人が読む順に並べる。図の中のラベルは図の説明に含まれるので、別には読まない。
 */

export type ReadingItem =
  | ({ type: 'text' } & TextHit & { box: Box })
  | { type: 'image'; box: Box }
  | { type: 'figure'; box: Box }
  /** ページの要点のひとこと（AI が作る）。ページの上には場所がないので、範囲はページの外に置く */
  | { type: 'overview'; box: Box; text: string }
  /** 表の1行（AI が声に出す文にしたもの）。▼ で表の中を1行ずつたどる。table は行が入っている表の範囲 */
  | { type: 'row'; box: Box; text: string; table: Box }

/** 要点の範囲。ページの外にあるので、押した場所から探すときに見つからない */
const OVERVIEW_BOX: Box = { left: -1, top: -1, right: -1, bottom: -1 }

/**
 * ページの要点を、タイトルのすぐ次に入れる。最初のまとまりがページの上の方の文字ならタイトルとみなし、その次に。
 * そうでなければ一番前に入れる
 */
export function withOverview(items: ReadingItem[], text: string): ReadingItem[] {
  const overview: ReadingItem = { type: 'overview', box: OVERVIEW_BOX, text }
  const first = items[0]
  const at = first?.type === 'text' && first.box.top < 0.2 ? 1 : 0
  return [...items.slice(0, at), overview, ...items.slice(at)]
}

/** これより狭い空白は、段や行の区切りとみなさない（ページの幅・高さに対する割合） */
const MIN_GAP = 0.004
/** 題の下の列とみなす幅（ページの幅に対する割合） */
const COLUMN_WIDTH = 0.2
const PAGE_NUMBER = /^\d{1,3}$/
/** 図の縁からこの距離（ページの幅に対する割合）までにある短い行は、図のラベルとみなす */
const LABEL_MARGIN = 0.025
const LABEL_MAX_CHARS = 15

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

type Parts = { text: Extract<ReadingItem, { type: 'text' }>[]; images: Box[]; aspect: number }

const cache = new WeakMap<PDFPageProxy, Promise<Parts>>()

async function build(page: PDFPageProxy): Promise<Parts> {
  const viewport = page.getViewport({ scale: 1 })
  const [blocks, images] = await Promise.all([textBlocks(page).catch(() => []), findImages(page)])
  const text = blocks
    .map((b) => ({ type: 'text' as const, ...b, box: bounds(b.boxes) }))
    // ページの下の方にある数字だけのまとまりは、ページ番号なので読まない
    .filter((t) => !(PAGE_NUMBER.test(t.text) && t.box.top > 0.85))
  return { text, images, aspect: viewport.height / viewport.width }
}

function parts(page: PDFPageProxy): Promise<Parts> {
  let p = cache.get(page)
  if (!p) {
    p = build(page)
    cache.set(page, p)
  }
  return p
}

/**
 * ページの「読むもの」を読む順に並べた一覧。
 * figures は AI が見つけた図の範囲（pageFigures.ts）。まだ分からなければ空のまま（文字と貼られた画像だけで並べる）
 */
export async function readingItems(page: PDFPageProxy, figures: Box[] = []): Promise<ReadingItem[]> {
  const { text, images, aspect } = await parts(page)
  // 図の中にある画像やラベルは、図の説明に含まれるので別には読まない
  const inFigure = (b: Box) => figures.some((f) => overlapRatio(b, f) > 0.5)
  const imageItems: ReadingItem[] = images.filter((b) => !inFigure(b)).map((box) => ({ type: 'image', box }))
  const figureItems: ReadingItem[] = figures.map((box) => ({ type: 'figure', box }))
  const textItems: ReadingItem[] = text
    // 画像の上に重ねて書かれた短いラベルも、画像の説明に含まれる。文章は、下に絵（枠や背景）が敷いてあるだけの本文なので読む
    .filter((t) => isBody(t) || !images.some((img) => overlapRatio(t.box, img) > 0.8))
    .flatMap((t) => outsideFigures(t, figures, aspect))
  return xyCut([...textItems, ...imageItems, ...figureItems], aspect)
}

/** 図のラベルではなく本文らしいか（文の終わりがある、1行が長い、3行以上ある） */
const isBody = (t: TextHit) => t.lines.length >= 3 || t.lines.some((l) => /[。．]\s*$/.test(l) || l.length > LABEL_MAX_CHARS)

type TextItem = Extract<ReadingItem, { type: 'text' }>

/**
 * 文字のまとまりから、図の中にある行を除く。図の上の説明文と、表の中の数字が1つのまとまりになっていることがあるので、
 * まとまりごとではなく1行ずつ見る（まとまりごと除くと、図の上の説明文まで読まなくなる）
 */
function outsideFigures(t: TextItem, figures: Box[], aspect: number): TextItem[] {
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
  const label = t.lines.length <= 2 && t.lines.every((l) => l.length <= LABEL_MAX_CHARS)
  if (label && t.boxes.some((b) => loose.some((f) => overlapRatio(b, f) > 0))) return []
  const keep = t.boxes.map((b) => !figures.some((f) => overlapRatio(b, f) > 0.5))
  if (keep.every(Boolean)) return [t]
  const boxes = t.boxes.filter((_, i) => keep[i])
  if (boxes.length === 0) return []
  const lines = t.lines.filter((_, i) => keep[i])
  return [{ ...t, text: lines.join(''), lines, boxes, box: bounds(boxes) }]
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
export function locate(items: ReadingItem[], box: Box): number {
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
  if (figures.length === 0) return hit
  const keep = hit.boxes.map((b) => !figures.some((f) => overlapRatio(b, f) > 0.5))
  if (keep.every(Boolean) || !keep.some(Boolean)) return hit
  const lines = hit.lines.filter((_, i) => keep[i])
  return { ...hit, text: lines.join(''), lines, boxes: hit.boxes.filter((_, i) => keep[i]) }
}
