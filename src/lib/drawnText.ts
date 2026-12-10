import { OPS, Util, type PDFPageProxy } from 'pdfjs-dist'

/**
 * 文字が実際に描かれた範囲を、PDF の描画命令（文字の幅と送り）から計算する。
 *
 * pdf.js の文字データ（getTextContent）の幅は、ふつうは正確だが、文字の対応表が壊れた PDF では崩れることがある。
 * 化けた文字がアラビア文字などの「右から左へ書く文字」になると、並べ替えの途中で幅が 0 になったり
 * 半分になったりして、読んでいる行の枠が文字の途中で切れてしまう。
 * 描画命令の幅は、画面に描くときに使うものと同じなので、こちらで枠の幅を補う。
 *
 * 座標は textLayer.ts と同じ「拡大率 1 のときのページ上の位置（左上が原点）」。
 */

export type DrawnRun = { left: number; right: number; baseline: number; size: number }

type Matrix = number[]

/** 1つの命令の中でも、これより大きく（文字の大きさの倍数）飛ばしたところは別のまとまりとみなす（段組みなど） */
const SPLIT_GAP_EM = 1.5

type State = {
  ctm: Matrix
  font: string
  fontSize: number
  charSpacing: number
  wordSpacing: number
  hScale: number
  leading: number
}

type Glyph = { width?: number; isSpace?: boolean; unicode?: string } | number | null

/** pdf.js は行列を、数 6 個のままか、配列 1 つにまとめて渡してくる */
function matrixArg(args: unknown[]): Matrix {
  const first = args[0]
  return first && typeof first === 'object' ? Array.from(first as ArrayLike<number>) : (args as number[])
}

async function collect(page: PDFPageProxy): Promise<DrawnRun[]> {
  const viewport = page.getViewport({ scale: 1 })
  const { fnArray, argsArray } = await page.getOperatorList()
  const runs: DrawnRun[] = []

  let s: State = { ctm: [1, 0, 0, 1, 0, 0], font: '', fontSize: 0, charSpacing: 0, wordSpacing: 0, hScale: 1, leading: 0 }
  const stack: State[] = []
  let tm: Matrix = [1, 0, 0, 1, 0, 0]
  let tlm: Matrix = [1, 0, 0, 1, 0, 0]

  /** 文字の 1em の幅の、フォントでの単位（ふつうは 1/1000。Type3 フォントは独自） */
  const emScale = (font: string) => {
    try {
      if (font && page.commonObjs.has(font)) {
        const m = (page.commonObjs.get(font) as { fontMatrix?: number[] }).fontMatrix
        if (m?.[0]) return m[0]
      }
    } catch {
      // フォントの情報が取れなくても、ふつうの 1/1000 で計算する
    }
    return 0.001
  }

  const moveText = (tx: number, ty: number) => {
    tlm = Util.transform(tlm, [1, 0, 0, 1, tx, ty])
    tm = tlm
  }

  /** 文字の並びの中で x（文字の空間）にある点の、ページ上の位置 */
  const toPage = (x: number) => {
    const p = [x, 0]
    Util.applyTransform(p, Util.transform(viewport.transform, Util.transform(s.ctm, tm)))
    return p
  }

  const showText = (glyphs: Glyph[]) => {
    const full = Util.transform(viewport.transform, Util.transform(s.ctm, tm))
    // 横書きで、回転していないものだけ扱う（縦書き・斜めの文字は文字データの幅に任せる）
    if (Math.abs(full[1]) > 1e-3 || Math.abs(full[2]) > 1e-3) return
    const size = Math.abs(full[3] * s.fontSize)
    if (!(size > 0)) return
    const scale = emScale(s.font)
    let x = 0
    let start = 0
    /** 最後に描いた（空白でない）文字の右端。行末の空白は枠に入れない */
    let inkEnd = 0
    let drawn = false
    const flush = () => {
      if (!drawn) return
      const a = toPage(start)
      const b = toPage(inkEnd)
      runs.push({ left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]), baseline: a[1], size })
      drawn = false
    }
    for (const g of glyphs) {
      if (g === null) continue
      if (typeof g === 'number') {
        const tx = (-g / 1000) * s.fontSize * s.hScale
        if (Math.abs(g) / 1000 > SPLIT_GAP_EM) {
          flush()
          x += tx
          start = x
        } else x += tx
        continue
      }
      const blank = g.isSpace || !g.unicode?.trim()
      // 行頭の空白も枠に入れない
      if (!drawn && !blank) {
        start = x
        drawn = true
      }
      x += ((g.width ?? 0) * scale * s.fontSize + s.charSpacing + (g.isSpace ? s.wordSpacing : 0)) * s.hScale
      if (!blank) inkEnd = x - s.charSpacing * s.hScale
    }
    flush()
    tm = Util.transform(tm, [1, 0, 0, 1, x, 0])
  }

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i]
    const args = (argsArray[i] ?? []) as unknown[]
    switch (fn) {
      case OPS.save:
      case OPS.beginGroup:
        stack.push({ ...s })
        break
      case OPS.restore:
      case OPS.endGroup:
      case OPS.paintFormXObjectEnd:
        s = stack.pop() ?? s
        break
      case OPS.transform:
        s.ctm = Util.transform(s.ctm, matrixArg(args))
        break
      case OPS.paintFormXObjectBegin: {
        stack.push({ ...s })
        const m = args[0] as number[] | null
        if (m) s.ctm = Util.transform(s.ctm, Array.from(m))
        break
      }
      case OPS.beginText:
        tm = [1, 0, 0, 1, 0, 0]
        tlm = tm
        break
      case OPS.setTextMatrix:
        tlm = matrixArg(args)
        tm = tlm
        break
      case OPS.moveText:
        moveText(args[0] as number, args[1] as number)
        break
      case OPS.setLeadingMoveText:
        s.leading = -(args[1] as number)
        moveText(args[0] as number, args[1] as number)
        break
      case OPS.nextLine:
        moveText(0, -s.leading)
        break
      case OPS.setLeading:
        s.leading = args[0] as number
        break
      case OPS.setFont:
        s.font = args[0] as string
        s.fontSize = args[1] as number
        break
      case OPS.setCharSpacing:
        s.charSpacing = args[0] as number
        break
      case OPS.setWordSpacing:
        s.wordSpacing = args[0] as number
        break
      case OPS.setHScale:
        s.hScale = (args[0] as number) / 100
        break
      case OPS.showText:
        showText(args[0] as Glyph[])
        break
    }
  }
  return runs
}

const cache = new WeakMap<PDFPageProxy, Promise<DrawnRun[]>>()

/** ページの文字が描かれた範囲の一覧。計算できなかったときは空（文字データの幅だけで枠を作る） */
export function drawnTextRuns(page: PDFPageProxy): Promise<DrawnRun[]> {
  let p = cache.get(page)
  if (!p) {
    p = collect(page).catch((e: unknown) => {
      console.warn('文字の描かれた範囲を計算できませんでした', e)
      return []
    })
    cache.set(page, p)
  }
  return p
}
