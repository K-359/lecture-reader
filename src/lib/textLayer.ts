import { Util, type PDFPageProxy } from 'pdfjs-dist'
import type { ReadUnit } from './api'
import { drawnTextRuns, type DrawnRun } from './drawnText'
import { repairedPage } from './fontRepair'
import { openPdfData } from './pdf'
import { asExponent, normalizeKeepingSuperscripts, withoutSuperscripts } from './superscript'

/**
 * PDF に埋め込まれた文字データから、クリックした位置の「1行」や「まとまり」を取り出す。
 * VLM を通さないので一瞬で返せる。文字データがない（スキャンした）PDF や、
 * 図の上をクリックしたときは null を返し、呼び出し側で VLM に回す。
 *
 * 座標はすべて「拡大率 1 のときのページ上の位置（左上が原点）」で扱う。
 */

export type Box = { left: number; top: number; right: number; bottom: number }

type Run = {
  str: string
  box: Box
  size: number
  baseline: number
  /** 右上に小さく置かれた字（指数など） */
  raised?: boolean
}

type Line = { text: string; box: Box; size: number; baseline: number }

export type TextHit = {
  text: string
  /** 読んでいる行の範囲。ページに対する 0〜1 の割合 */
  boxes: Box[]
  /** 行ごとの文字（boxes と同じ並び）。読んでいる行を光らせるのに使う */
  lines: string[]
  /**
   * 文字化けしている。場所は正しいが文字は読めないので、読み上げずに AI で書き起こす。
   * フォントに文字の対応表がない、または対応表が壊れている PDF で起こる
   */
  garbled?: boolean
}

const CJK = /[　-ヿ㐀-鿿豈-﫿＀-￯]/
const ASCII_WORD = /[A-Za-z0-9]/
/** 行頭の箇条書きの印・番号 */
const BULLET = /^\s*([•・●○◦▪■□◆◇▶►‣\-–*]|\d+[.)．、]|[①-⑳]|[(（]\d+[)）])\s*/
const SYMBOL_BULLET = /^\s*[•・●○◦▪■□◆◇▶►‣\-–*]\s*/
/**
 * 箇条書きの印が、文字の対応表にない記号（Wingdings など）で描かれていると、制御文字や私用領域の文字として取り出される。
 * 細い1文字だけのものは「•」とみなす（そうしないと箇条書きの区切りが分からず、リスト全体が1つのまとまりになる）
 */
const UNMAPPED_MARK = /^[\u0080-\u009f\ue000-\uf8ff]$/

const linesCache = new WeakMap<PDFPageProxy, Promise<PageLines>>()

function needsSpace(prev: string, next: string): boolean {
  const a = prev.at(-1) ?? ''
  const b = next[0] ?? ''
  if (a === ' ' || b === ' ' || a === '' || b === '') return false
  return !CJK.test(a) && !CJK.test(b)
}

function union(a: Box, b: Box): Box {
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  }
}

type PageLines = { lines: Line[]; width: number; height: number }

async function buildLines(page: PDFPageProxy): Promise<PageLines> {
  const viewport = page.getViewport({ scale: 1 })
  const [content, drawn] = await Promise.all([page.getTextContent(), drawnTextRuns(page)])

  const runs: Run[] = []
  for (const item of content.items) {
    if (!('str' in item)) continue
    // 康熙部首（⼊⾨ など、見た目は同じでも別の文字）や全角英数を普通の文字にそろえ、
    // 空白の代わりに入っていることがある制御文字を空白にする。指数（²）はふつうの数字にしない（superscript.ts）
    // oxlint-disable-next-line no-control-regex -- 空白の代わりの制御文字をわざと拾う
    const str = normalizeKeepingSuperscripts(item.str).replace(/[\u0000-\u001f\u007f]/g, ' ')
    if (str.trim() === '') continue
    const tx = Util.transform(viewport.transform, item.transform)
    const size = Math.hypot(tx[2], tx[3])
    if (size <= 0) continue
    const left = tx[4]
    const baseline = tx[5]
    runs.push({
      str: UNMAPPED_MARK.test(str.trim()) && item.width <= size * 0.8 ? '•' : str,
      size,
      baseline,
      box: { left, right: left + item.width, top: baseline - size * 0.9, bottom: baseline + size * 0.2 },
    })
  }

  attachRaised(runs)

  // 上から順、同じ高さなら左から順に並べ、ベースラインがそろっていて横に続いているものを1行にまとめる
  runs.sort((a, b) => a.baseline - b.baseline || a.box.left - b.box.left)
  const groups: Run[][] = []
  for (const run of runs) {
    const group = groups.find((g) => {
      const last = g[g.length - 1]
      const size = Math.min(last.size, run.size)
      const sameRow = Math.abs(last.baseline - run.baseline) < size * 0.5
      // 行の左右どちら側でも、大きく離れているものは別の段（2段組み・表の隣など）とみなす
      const left = Math.min(...g.map((r) => r.box.left))
      const right = Math.max(...g.map((r) => r.box.right))
      const gap = Math.max(run.box.left - right, left - run.box.right, 0)
      return sameRow && gap < size * 1.5
    })
    if (group) group.push(run)
    else groups.push([run])
  }

  const lines: Line[] = groups.map((g) => {
    g.sort((a, b) => a.box.left - b.box.left)
    let text = ''
    let prevRight = -Infinity
    for (const r of g) {
      // 離れて置かれた英数字どうしの間にだけ空白を入れる（日本語の間には入れない）
      if (text && !r.raised && r.box.left - prevRight > r.size * 0.2 && needsSpace(text, r.str)) text += ' '
      text += r.str
      prevRight = r.box.right
    }
    // 行の文字の大きさは、指数を除いて決める
    const sizes = (g.some((r) => !r.raised) ? g.filter((r) => !r.raised) : g).map((r) => r.size).sort((a, b) => a - b)
    return {
      text: text.replace(/\s+/g, ' ').trim(),
      box: g.map((r) => r.box).reduce(union),
      size: sizes[Math.floor(sizes.length / 2)],
      baseline: g[0].baseline,
    }
  })
  widenToDrawn(lines, drawn)
  lines.sort((a, b) => a.box.top - b.box.top)
  const result: PageLines = { lines, width: viewport.width, height: viewport.height }

  // 文字化けしている行があれば、埋め込みフォントから文字の対応表を直した PDF で取り出し直す（fontRepair.ts）。
  // 直した方が化けている行が少ないときだけ使う。直せなければ、化けた行は今まで通り AI で書き起こす
  const garbledCount = (ls: Line[]) => ls.filter((l) => looksGarbled(l.text)).length
  const before = garbledCount(lines)
  if (before > 0) {
    const fixed = await repairedPage(page, openPdfData).catch(() => null)
    if (fixed) {
      const better = await buildLines(fixed)
      if (garbledCount(better.lines) < before) return better
    }
  }
  return result
}

/**
 * 右上に小さく置かれた字（「2¹⁰」の 10、「O(n²)」の 2 など）を、すぐ左の文字と同じ行に入れ、指数なら上付きの文字にする。
 * 上がる高さは文字の大きさの 30%（PowerPoint）〜 40%（LaTeX）ほど、大きさは 7 割ほど。ふりがなはもっと上にあるので入らない
 */
function attachRaised(runs: Run[]) {
  const ordered = [...runs].sort((a, b) => a.box.left - b.box.left)
  /** run のすぐ左で終わる字のうち、ok に合う一番近いもの */
  const leftOf = (run: Run, ok: (b: Run) => boolean) => {
    let best: Run | undefined
    let bestGap = Infinity
    for (const b of ordered) {
      if (b.box.left >= run.box.left) break
      const gap = Math.abs(run.box.left - b.box.right)
      if (gap >= bestGap || gap >= Math.max(b.size, run.size) * 0.35 || !ok(b)) continue
      best = b
      bestGap = gap
    }
    return best
  }
  /** a が b の右上に小さく置かれているか */
  const above = (a: Run, b: Run) => {
    const ratio = a.size / b.size
    const rise = (b.baseline - a.baseline) / b.size
    return ratio > 0.4 && ratio < 0.85 && rise > 0.15 && rise < 0.65
  }
  /** 本文の字と、その右上に並んでいる小さい字（「n−1」は n・−・1 に分かれていることがある）。stacked: 指数にさらに指数が付いている */
  const found = new Map<Run, { base: Run; parts: Run[]; baseline: number; stacked: boolean }>()
  for (const run of ordered) {
    const prev = leftOf(run, (b) => {
      const f = found.get(b)
      return Boolean(f) && Math.abs(f!.baseline - run.baseline) < run.size * 0.1 && Math.abs(b.size - run.size) < run.size * 0.1
    })
    const group = prev && found.get(prev)
    if (group) {
      group.parts.push(run)
      found.set(run, group)
      continue
    }
    const base = leftOf(run, (b) => above(run, b))
    const under = base && found.get(base)
    if (under) {
      under.parts.push(run)
      under.stacked = true
      found.set(run, under)
    } else if (base) found.set(run, { base, parts: [run], baseline: run.baseline, stacked: false })
  }
  for (const { base, parts, stacked } of new Set(found.values())) {
    const left = parts[0].box.left
    const right = parts[parts.length - 1].box.right
    // 真下にも小さい字があれば、分数や「上下に付いた添え字」なので、指数とは決めつけない
    const below = runs.some(
      (r) =>
        r !== base &&
        r.size < base.size * 0.85 &&
        r.baseline > base.baseline + base.size * 0.08 &&
        r.baseline < base.baseline + base.size * 0.8 &&
        Math.min(r.box.right, right) - Math.max(r.box.left, left) > 0,
    )
    const raised = parts.map((r) => r.str).join('')
    let exponent = asExponent(base.str.trimEnd(), raised)
    // 文字だけでは正しく表せない形は「^」を付けておく。式とみなされて、AI がページの画像を見て読み方を直す
    if (exponent !== null && (below || stacked)) exponent = `^${raised}`
    parts.forEach((r, i) => {
      r.raised = true
      r.baseline = base.baseline
      if (exponent !== null) r.str = i === 0 ? exponent : ''
    })
  }
}

/**
 * 行の枠を、文字が実際に描かれた範囲まで広げる（文字データの幅が足りない PDF のため。drawnText.ts を参照）。
 * 同じ高さにあって、行の中か行の端のすぐ隣から描かれ始めたものだけを足す。広げるだけで、狭めはしない
 */
function widenToDrawn(lines: Line[], drawn: DrawnRun[]) {
  const sorted = [...drawn].sort((a, b) => a.left - b.left)
  for (const line of lines) {
    for (const d of sorted) {
      const size = Math.min(line.size, d.size)
      if (Math.abs(d.baseline - line.baseline) >= size * 0.5) continue
      if (d.left > line.box.right + size * 0.5 || d.right < line.box.left - size * 0.5) continue
      line.box.left = Math.min(line.box.left, d.left)
      line.box.right = Math.max(line.box.right, d.right)
    }
  }
}

function getLines(page: PDFPageProxy) {
  let p = linesCache.get(page)
  if (!p) {
    p = buildLines(page)
    linesCache.set(page, p)
  }
  return p
}

/**
 * ページに文字データがあるか。ある（スキャンではない）のにクリック位置に文字がなければ、
 * そこは図の上だと考えられる
 */
export async function pageHasText(page: PDFPageProxy): Promise<boolean> {
  const { lines } = await getLines(page)
  return lines.length > 0
}

/** ページを開いたときに先に文字データを読んでおき、最初のクリックを速くする */
export function prefetchText(page: PDFPageProxy) {
  void getLines(page).catch(() => undefined)
}

function distance(box: Box, x: number, y: number): number {
  const dx = Math.max(box.left - x, 0, x - box.right)
  const dy = Math.max(box.top - y, 0, y - box.bottom)
  return Math.hypot(dx, dy)
}

function overlapsHorizontally(a: Box, b: Box): boolean {
  return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0
}

function similarSize(a: Line, b: Line): boolean {
  const r = a.size / b.size
  return r > 0.8 && r < 1.25
}

/** 日本語の講義資料にふつう出てくる文字（英数字・記号・かな・漢字・全角文字など） */
const COMMON_CHAR =
  /[\x20-\x7e\u00a0-\u00ff\u2000-\u206f\u2100-\u214f\u2190-\u22ff\u2460-\u24ff\u2500-\u25ff\u2605\u2606\u2610-\u2612\u2713\u2714\u2716\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/u
const GREEK = /[\u0391-\u03a9\u03b1-\u03c9]/u
/** 小文字の英字だけの短い切れはし。文字が抜け落ちた跡のことが多い */
const FRAGMENT = /^[a-z][a-z ]{0,3}$/

/**
 * 文字化けしているか。対応表が壊れた PDF では「⚄ᡞ኱Ꮫ」「φϫιη」のように、
 * 講義資料にまず出てこない文字（エチオピア文字・康熙部首以外の拡張漢字・コプト文字など）が混ざる。
 * そういう文字が1つでもあれば化けているとみなす。ギリシャ文字は数式にも出てくるので、多いときだけ
 */
function looksGarbled(raw: string): boolean {
  const text = withoutSuperscripts(raw)
  const chars = [...text.replace(/\s/g, '')]
  if (chars.length === 0) return true
  if (text.includes('\ufffd')) return true
  // 対応表にない文字が空白として取り出され、「count」が「nt」のように一部だけ残ることがある
  if (FRAGMENT.test(text)) return true
  let greek = 0
  for (const c of chars) {
    if (COMMON_CHAR.test(c)) continue
    if (!GREEK.test(c)) return true
    greek++
  }
  return greek / chars.length >= 0.15
}

/** 「まとまり」: 行間が詰まっていて、同じくらいの文字の大きさで、次の箇条書きが始まるまでの行 */
function expandBlock(lines: Line[], start: number): Line[] {
  const picked = [lines[start]]

  const isNextLine = (upper: Line, lower: Line) =>
    lower.box.top - upper.box.bottom < Math.min(upper.size, lower.size) * 0.8 &&
    lower.box.top > upper.box.top &&
    overlapsHorizontally(upper.box, lower.box) &&
    similarSize(upper, lower)

  // 下へ
  let cur = lines[start]
  for (let i = start + 1; i < lines.length; i++) {
    const next = lines[i]
    if (next.box.top - cur.box.bottom > cur.size * 2) break
    if (!isNextLine(cur, next)) continue
    if (BULLET.test(next.text)) break
    picked.push(next)
    cur = next
  }
  // 上へ（クリックした行が箇条書きの始まりなら、それより上は別の項目）
  cur = lines[start]
  if (!BULLET.test(cur.text)) {
    for (let i = start - 1; i >= 0; i--) {
      const prev = lines[i]
      if (cur.box.top - prev.box.bottom > cur.size * 2) break
      if (!isNextLine(prev, cur)) continue
      picked.unshift(prev)
      cur = prev
      if (BULLET.test(prev.text)) break
    }
  }
  return picked
}

function joinLines(lines: Line[]): string {
  return lines.reduce((acc, l) => {
    if (!acc) return l.text
    const sep = ASCII_WORD.test(acc.at(-1) ?? '') && ASCII_WORD.test(l.text[0] ?? '') ? ' ' : ''
    return acc + sep + l.text
  }, '')
}

function toHit(picked: Line[], width: number, height: number): TextHit | null {
  const text = joinLines(picked).replace(SYMBOL_BULLET, '').trim()
  if (text === '') return null
  return {
    text,
    garbled: looksGarbled(text),
    lines: picked.map((l, i) => (i === 0 ? l.text.replace(SYMBOL_BULLET, '') : l.text)),
    boxes: picked.map((l) => ({
      left: l.box.left / width,
      right: l.box.right / width,
      top: l.box.top / height,
      bottom: l.box.bottom / height,
    })),
  }
}

/** ページの文字を「まとまり」ごとに分けた一覧（並びはまだ読む順ではない）。↓キーで順に読むのに使う */
export async function textBlocks(page: PDFPageProxy): Promise<TextHit[]> {
  const { lines, width, height } = await getLines(page)
  const used = new Set<number>()
  const blocks: TextHit[] = []
  lines.forEach((_, i) => {
    if (used.has(i)) return
    const picked = expandBlock(lines, i).filter((l) => !used.has(lines.indexOf(l)))
    picked.forEach((l) => used.add(lines.indexOf(l)))
    const hit = toHit(picked, width, height)
    if (hit) blocks.push(hit)
  })
  return blocks
}

/**
 * クリック位置 (x, y)（ページに対する 0〜1 の割合）の文字を取り出す。
 * 近くに文字がないとき、文字データがないときは null。文字化けしているときは garbled を付けて返す。
 */
export async function findTextAt(page: PDFPageProxy, x: number, y: number, unit: ReadUnit): Promise<TextHit | null> {
  const { lines, width, height } = await getLines(page)
  if (lines.length === 0) return null

  const px = x * width
  const py = y * height
  let best = -1
  let bestDist = Infinity
  lines.forEach((l, i) => {
    const d = distance(l.box, px, py)
    if (d < bestDist) {
      bestDist = d
      best = i
    }
  })
  if (best < 0 || bestDist > lines[best].size * 0.8) return null

  const picked = unit === 'line' ? [lines[best]] : expandBlock(lines, best)
  return toHit(picked, width, height)
}
