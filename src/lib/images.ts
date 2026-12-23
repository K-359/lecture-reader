import { OPS, Util, type PDFPageProxy } from 'pdfjs-dist'
import type { Box } from './textLayer'

/**
 * ページに貼られた画像（写真・画面写真・画像で貼った図）の範囲を、PDF の描画命令から取り出す。
 * 画像は1つの命令で描かれるので、範囲は正確に分かる。↓キーで順に読むとき、画像も読む順に入れるのに使う。
 *
 * （線や四角の位置から図の範囲を推定するのはやめた。実際のスライドでは、タイトルの下線・コードの枠・
 * 矢印などまで1つの図にまとまってしまうため。図の範囲は、図を説明するときに AI に答えてもらう）
 *
 * 範囲はすべてページに対する 0〜1 の割合で返す。
 */

type Matrix = number[]

/** これより離れた画像は別の図とみなす（ページの幅に対する割合） */
const GAP = 0.015
/** 画像とみなす大きさ（ページの面積に対する割合）。小さいアイコンや、ページ全体を覆うスキャン画像・背景は除く */
const IMAGE_MIN_AREA = 0.01
const IMAGE_MAX_AREA = 0.9

const PAINT_IMAGE = new Set<number>([
  OPS.paintImageXObject,
  OPS.paintInlineImageXObject,
  OPS.paintImageMaskXObject,
  OPS.paintSolidColorImageMask,
])

function area(b: Box) {
  return (b.right - b.left) * (b.bottom - b.top)
}

function union(a: Box, b: Box): Box {
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  }
}

function near(a: Box, b: Box, gapX: number, gapY: number) {
  return a.left - gapX <= b.right && b.left - gapX <= a.right && a.top - gapY <= b.bottom && b.top - gapY <= a.bottom
}

/** 描画命令をたどり、画像が描かれた範囲を集める */
async function collectImages(page: PDFPageProxy): Promise<Box[]> {
  const viewport = page.getViewport({ scale: 1 })
  const { fnArray, argsArray } = await page.getOperatorList()
  const boxes: Box[] = []
  let ctm: Matrix = [1, 0, 0, 1, 0, 0]
  const stack: Matrix[] = []

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i]
    const args = argsArray[i] as unknown[]
    if (fn === OPS.save || fn === OPS.beginGroup) {
      stack.push(ctm)
    } else if (fn === OPS.restore || fn === OPS.endGroup || fn === OPS.paintFormXObjectEnd) {
      ctm = stack.pop() ?? ctm
    } else if (fn === OPS.transform) {
      ctm = Util.transform(ctm, args as number[])
    } else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm)
      const matrix = args[0] as number[] | null
      if (matrix) ctm = Util.transform(ctm, matrix)
    } else if (PAINT_IMAGE.has(fn)) {
      // 画像は 1×1 の正方形を今の変換で引き伸ばして描かれる
      const out = [Infinity, Infinity, -Infinity, -Infinity]
      Util.axialAlignedBoundingBox([0, 0, 1, 1], Util.transform(viewport.transform, ctm), out)
      const [x0, y0, x1, y1] = out
      const box = { left: x0 / viewport.width, top: y0 / viewport.height, right: x1 / viewport.width, bottom: y1 / viewport.height }
      if (Number.isFinite(box.left)) boxes.push(box)
    }
  }
  return boxes
}

/** 式とみなせる画像の大きさ（ページの面積に対する割合） */
const PIECE_MIN_AREA = 0.0003
const PIECE_MAX_AREA = 0.06

/**
 * 小さな画像の範囲。古い数式エディタの式は、1 つずつ画像として貼られていることがある（文字データにはない）。
 * 飾りのアイコンのこともあるので、式かどうかは AI に見てもらう（pageMath.ts）
 */
export async function imagePieces(page: PDFPageProxy): Promise<Box[]> {
  const pieces = (await collectImages(page).catch(() => [])).filter((b) => area(b) >= PIECE_MIN_AREA && area(b) <= PIECE_MAX_AREA)
  return pieces.length <= 60 ? pieces : []
}

/** 1枚の図が何枚かの画像に分かれて貼られていることがあるので、重なるものや隣り合うものはまとめる */
function mergeNearby(boxes: Box[], aspect: number): Box[] {
  const gapY = GAP / aspect
  const merged: Box[] = []
  for (const box of boxes) {
    let cur = box
    for (let changed = true; changed; ) {
      changed = false
      for (let i = merged.length - 1; i >= 0; i--) {
        if (!near(merged[i], cur, GAP, gapY)) continue
        cur = union(merged[i], cur)
        merged.splice(i, 1)
        changed = true
      }
    }
    merged.push(cur)
  }
  return merged
}

async function buildImages(page: PDFPageProxy): Promise<Box[]> {
  const viewport = page.getViewport({ scale: 1 })
  const boxes = (await collectImages(page)).filter((b) => area(b) <= IMAGE_MAX_AREA)
  return mergeNearby(boxes, viewport.height / viewport.width).filter(
    (b) => area(b) >= IMAGE_MIN_AREA && area(b) <= IMAGE_MAX_AREA,
  )
}

const cache = new WeakMap<PDFPageProxy, Promise<Box[]>>()

/** ページに貼られた画像の範囲の一覧 */
export function findImages(page: PDFPageProxy): Promise<Box[]> {
  let p = cache.get(page)
  if (!p) {
    p = buildImages(page).catch(() => [])
    cache.set(page, p)
  }
  return p
}
