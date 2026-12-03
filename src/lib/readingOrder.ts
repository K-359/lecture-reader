import type { PDFPageProxy } from 'pdfjs-dist'
import { findImages } from './images'
import { textBlocks, type Box, type TextHit } from './textLayer'

/**
 * ↓キーで順に読むための、ページの中の「読むもの」の並び。
 * 文字のまとまりと、貼られた画像（写真や画像の図）を、人が読む順に並べる。
 */

export type ReadingItem = ({ type: 'text' } & TextHit & { box: Box }) | { type: 'image'; box: Box }

/** これより狭い空白は、段や行の区切りとみなさない（ページの幅・高さに対する割合） */
const MIN_GAP = 0.004
const PAGE_NUMBER = /^\d{1,3}$/

function bounds(boxes: Box[]): Box {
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
  // 縦の空白は高さに対する割合なので、横の空白と同じ長さで比べられるように直す
  const yGap = byY.groups.length > 1 ? byY.gap * aspect : 0
  const xGap = byX.groups.length > 1 ? byX.gap : 0
  if (yGap === 0 && xGap === 0) {
    return [...items].sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left)
  }
  const groups = yGap >= xGap ? byY.groups : byX.groups
  return groups.flatMap((g) => xyCut(g, aspect))
}

function overlapRatio(a: Box, b: Box): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left)
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
  if (w <= 0 || h <= 0) return 0
  return (w * h) / ((a.right - a.left) * (a.bottom - a.top))
}

const cache = new WeakMap<PDFPageProxy, Promise<ReadingItem[]>>()

async function build(page: PDFPageProxy): Promise<ReadingItem[]> {
  const viewport = page.getViewport({ scale: 1 })
  const [blocks, images] = await Promise.all([textBlocks(page).catch(() => []), findImages(page)])
  const imageItems: ReadingItem[] = images.map((box) => ({ type: 'image', box }))
  // 画像の上に重ねて書かれた文字（画像の中のラベルなど）は、画像の説明に含まれるので別には読まない
  const textItems: ReadingItem[] = blocks
    .map((b) => ({ type: 'text' as const, ...b, box: bounds(b.boxes) }))
    .filter((t) => !images.some((img) => overlapRatio(t.box, img) > 0.8))
    // ページの下の方にある数字だけのまとまりは、ページ番号なので読まない
    .filter((t) => !(PAGE_NUMBER.test(t.text) && t.box.top > 0.85))
  return xyCut([...textItems, ...imageItems], viewport.height / viewport.width)
}

/** ページの「読むもの」を読む順に並べた一覧 */
export function readingItems(page: PDFPageProxy): Promise<ReadingItem[]> {
  let p = cache.get(page)
  if (!p) {
    p = build(page)
    cache.set(page, p)
  }
  return p
}

/** 押した場所で読んだ文字のまとまりが、一覧の何番目か。見つからなければ、押した場所に一番近いもの */
export function indexOfHit(items: ReadingItem[], hit: TextHit): number {
  const first = hit.boxes[0]
  const same = (a: Box, b: Box) =>
    Math.abs(a.left - b.left) < 1e-6 && Math.abs(a.top - b.top) < 1e-6 && Math.abs(a.right - b.right) < 1e-6
  return items.findIndex((it) => it.type === 'text' && it.boxes.some((b) => same(b, first)))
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
