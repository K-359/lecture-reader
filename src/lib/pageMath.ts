import { findMath, readAt, type MathItem } from './api'
import { capturePage, captureRegion } from './capture'
import { imagePieces } from './images'
import { rememberMath, savedMath } from './library'
import type { PDFPageProxy } from './pdf'
import { needsAiReading } from './speechText'
import { pageLines, textBlocks, type Box } from './textLayer'

/**
 * ページの中の式の書き起こし。PDF の文字データでは、式の添え字が別の字に化け、分数や行列がばらばらになるので、
 * ページの画像を AI に見せて、まとまりごとに LaTeX で写してもらう（読み方と画面の文字は mathText.ts で作る）。
 * 1ページにつき1回だけ聞き、端末に覚える。式や記号のないページでは聞かない。
 * 聞けなかったときは、次の機会に聞き直す。
 */

const memory = new WeakMap<PDFPageProxy, Promise<MathItem[]>>()
const NOTHING: MathItem[] = []

export function pageMath(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<MathItem[]> {
  let p = memory.get(page)
  if (!p) {
    p = load(page, docId, pageNumber).catch((e: unknown) => {
      console.warn('式の書き起こしを取れませんでした', e)
      memory.delete(page)
      return NOTHING
    })
    memory.set(page, p)
  }
  return p
}

/** AI に書き起こしてもらう行の一覧。なければ空（聞かなくてよい） */
async function linesToAsk(page: PDFPageProxy) {
  const lines = (await pageLines(page).catch(() => [])).map((l) => ({ ...l, formula: l.math || needsAiReading(l.text) }))
  if (!lines.some((l) => l.formula)) return []
  // 画像で貼られた式も、どのまとまりに入るかを答えてもらう
  const pieces = (await imagePieces(page)).map((box) => ({ text: '（画像）', box, math: false, formula: false }))
  return [...lines, ...pieces].sort((a, b) => a.box.top - b.box.top)
}

/** AI に書き起こしてもらう式があるページか */
export const pageHasMath = async (page: PDFPageProxy) => (await linesToAsk(page)).length > 0

async function load(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<MathItem[]> {
  const lines = await linesToAsk(page)
  if (lines.length === 0) return NOTHING
  const saved = docId ? await savedMath(docId, pageNumber) : null
  if (saved?.length) return saved
  const image = await capturePage(page)
  const items = await findMath(image, lines)
  // 文の途中に式がある行を、AI が挙げ忘れることがある（そのままでは化けた字が残る）。残った所だけを、画像から書き起こす
  if (items.length) {
    const skipped = splitSkipped(lines, items)
    const [again, left] = await Promise.all([rereadShort(page, lines, items), readLeftovers(page, items, skipped)])
    items.splice(0, items.length, ...again, ...left)
  }
  // AI が断ったときの空の答えは覚えない（次に開いたときに聞き直す）
  if (docId && items.length) void rememberMath(docId, pageNumber, items)
  return items
}

/**
 * 文の上にある別の式の行まで「書いた」と番号だけ挙げて、中身を書いていないことがある。書き起こしの最初の言葉がある行より、
 * はっきり上に「=」のある行が残っていれば、まとまりから外して返す（書き忘れた文と同じように、画像から読み直す）
 */
function splitSkipped(lines: { text: string; box: Box }[], items: MathItem[]): Box[][] {
  const japanese = /[\u3040-\u30ff\u3400-\u9fff]/
  return items.flatMap((it, n) => {
    const head = /^[\s(（\d.]*([\u3040-\u30ff\u3400-\u9fff]{4})/.exec(it.text)?.[1]
    const first = head && lines.find((l) => it.lines.includes(l.box) && l.text.replace(/\s/g, '').includes(head))
    if (!first) return []
    const height = first.box.bottom - first.box.top
    const middle = (b: Box) => (b.top + b.bottom) / 2
    const above = lines.filter((l) => it.lines.includes(l.box) && !japanese.test(l.text) && middle(l.box) < first.box.top - height * 0.3)
    // 文の行と重なる高さのもの（分数や行列の上の段）は、文の一部。「k = 1」のような添え書きも除く
    const row = above.find((l) => l.text.includes('=') && l.box.bottom < first.box.top + height * 0.2 && !/^[(（]?[^\s=]{1,3}\s*=\s*\w+[)）]?$/.test(l.text.trim()))
    if (!row) return []
    const own = beside(row.box, above.map((l) => l.box).filter((b) => b.top < row.box.bottom + height * 0.5))
    const rest = it.lines.filter((b) => !own.includes(b))
    if (rest.length === 0) return []
    items[n] = { ...it, lines: rest }
    return [own]
  })
}

/** row から横に続いている行（同じ高さにある、離れた図の札は入れない） */
function beside(row: Box, boxes: Box[]): Box[] {
  let from = row.left
  let to = row.right
  const linked = new Set<Box>([row])
  for (let size = 0; size !== linked.size; ) {
    size = linked.size
    for (const b of boxes) {
      if (linked.has(b) || b.left > to + ROW_GAP || b.right < from - ROW_GAP) continue
      linked.add(b)
      from = Math.min(from, b.left)
      to = Math.max(to, b.right)
    }
  }
  return [...linked]
}

/** 1 ページで書き起こし直す所の数の上限 */
const MAX_LEFTOVERS = 8
/** 1 つの段の中の、字と字の間の空きの上限（ページの幅に対する割合） */
const ROW_GAP = 0.035

/** 書き起こし text の日本語が、ページの文字データ all にある言葉だけでできているか（AI が書き足した説明や断り書きを使わない） */
function faithful(text: string, all: string): boolean {
  const kana = (s: string) => (s.match(/[\u3040-\u30ff\u3400-\u9fff]/g) ?? []).join('')
  const said = kana(text)
  if (said.length < 4) return true
  const source = kana(all)
  let hit = 0
  for (let i = 0; i + 2 <= said.length; i++) if (source.includes(said.slice(i, i + 2))) hit++
  return hit / (said.length - 1) >= 0.85
}

/**
 * 「=」で何段も続く式なのに、最初の段だけを書いて終わることがある（行の番号は全部挙げてくる）。文字データの「=」は化けないので、
 * 「=」のある段の数を比べて、足りないまとまりは、段ごとに分けて書き起こし直す
 */
async function rereadShort(page: PDFPageProxy, lines: { text: string; box: Box }[], items: MathItem[]): Promise<MathItem[]> {
  const all = lines.map((l) => l.text).join('')
  const middle = (b: Box) => (b.top + b.bottom) / 2
  /** 書き起こしの中の、Σ の下の「i=1」などを除いた「=」の数 */
  const equals = (s: string) => s.replace(/_\{[^{}]*\}/g, '').match(/=/g)?.length ?? 0
  /** 式の段の「=」がある行か（「(r = 1)」のような、添え書きだけの行は除く） */
  const hasEqual = (s: string) => s.includes('=') && !/^[(（]?[a-z]\s*=\s*\w+[)）]?$/.test(s)
  let left = MAX_LEFTOVERS
  const reread = await Promise.all(
    items.map(async (it) => {
      const own = lines.filter((l) => it.lines.includes(l.box))
      // 「=」のある段。すぐ横に並んだ「=」は同じ段とみなす
      const rows: { box: Box; lines: Box[] }[] = []
      for (const { box, text } of [...own].sort((x, y) => middle(x.box) - middle(y.box))) {
        if (!hasEqual(text)) continue
        const last = rows.at(-1)
        if (!last || middle(box) - middle(last.box) > (box.bottom - box.top) * 1.2) rows.push({ box, lines: [] })
      }
      // 「両辺に…を掛けると」だけを書いて、その下の式を書き忘れたものも含む
      const onlyWords = rows.length === 1 && equals(it.text) === 0
      if ((rows.length < 2 && !onlyWords) || rows.length <= equals(it.text) || left < rows.length) return [it]
      left -= rows.length
      for (const { box } of own) {
        const nearest = rows.reduce((x, y) => (Math.abs(middle(y.box) - middle(box)) < Math.abs(middle(x.box) - middle(box)) ? y : x))
        nearest.lines.push(box)
      }
      const parts = await Promise.all(
        rows.map(async (row): Promise<MathItem | null> => {
          // 同じ高さにある、離れた図の札（ネットワークの図の「x₁」など）まで挙げてくることがあるので、「=」から横に続いている所だけにする
          row.lines = beside(row.box, row.lines)
          for (let i = 0; i < 2; i++) {
            const text = await readRegion(page, row.lines, new AbortController().signal).catch(() => '')
            if (text.includes('=') && faithful(text, all)) return { lines: row.lines, text, say: '' }
          }
          return null
        }),
      )
      // 読めなかった段は、どのまとまりにも入れない（そこに来たときに、もう一度画像から読む）
      const done = parts.filter((x) => x !== null)
      if (done.length === 0) return [it]
      const rest = it.lines.filter((b) => !done.some((x) => x.lines.includes(b)))
      return onlyWords && rest.length ? [{ ...it, lines: rest }, ...done] : done
    }),
  )
  return reread.flat()
}

/** 式を含む文なのに、どのまとまりにも入っていない所を、1 つずつ書き起こす */
async function readLeftovers(page: PDFPageProxy, items: MathItem[], skipped: Box[][]): Promise<MathItem[]> {
  const all = (await pageLines(page).catch(() => [])).map((l) => l.text).join('')
  const claimed = [...items.flatMap((it) => it.lines), ...skipped.flat()]
  const free = (b: Box) => !claimed.some((c) => c.left === b.left && c.top === b.top && c.right === b.right)
  const blocks = (await textBlocks(page).catch(() => [])).flatMap((t) => {
    const at = t.lines.map((_, i) => i).filter((i) => free(t.boxes[i]))
    const japanese = at.reduce((n, i) => n + (t.lines[i].match(/[\u3040-\u30ff\u3400-\u9fff]/g)?.length ?? 0), 0)
    const formula = at.some((i) => t.mathLines?.[i]) && japanese >= 6
    return formula || (t.math && at.some((i) => t.lines[i].includes('='))) ? [at.map((i) => t.boxes[i])] : []
  })
  const read = [...skipped, ...blocks].slice(0, MAX_LEFTOVERS).map(async (lines): Promise<MathItem[]> => {
    const text = await readRegion(page, lines, new AbortController().signal).catch(() => '')
    return text && faithful(text, all) ? [{ lines, text, say: '' }] : []
  })
  return (await Promise.all(read)).flat()
}

/** 式の書き起こしを、待てる時間だけ待つ。端末に覚えてあればすぐ返り、AI に聞いている途中なら undefined */
export async function pageMathIfReady(
  page: PDFPageProxy,
  docId: string | null,
  pageNumber: number,
  waitMs: number,
): Promise<MathItem[] | undefined> {
  return Promise.race([
    pageMath(page, docId, pageNumber),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), waitMs)),
  ])
}

/** 四角の外に少し足す余白（ページの幅に対する割合）。分数の線や、行列の大きなかっこは文字の範囲の外にある */
const REGION_PAD = 0.012

/** 範囲 boxes の中を、画像を見せてすべて書き起こしてもらう（ページ全体の書き起こしを待つより速い） */
export async function readRegion(page: PDFPageProxy, boxes: Box[], signal: AbortSignal): Promise<string> {
  const view = page.getViewport({ scale: 1 })
  const padY = (REGION_PAD * view.width) / view.height
  const box = {
    left: Math.max(0, Math.min(...boxes.map((b) => b.left)) - REGION_PAD),
    top: Math.max(0, Math.min(...boxes.map((b) => b.top)) - padY),
    right: Math.min(1, Math.max(...boxes.map((b) => b.right)) + REGION_PAD),
    bottom: Math.min(1, Math.max(...boxes.map((b) => b.bottom)) + padY),
  }
  return readAt(await captureRegion(page, box), (box.left + box.right) / 2, (box.top + box.bottom) / 2, 'block', signal, true)
}
