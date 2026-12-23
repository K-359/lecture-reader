import { Util, type PDFPageProxy } from 'pdfjs-dist'
import type { ReadUnit } from './api'
import { drawnTextRuns, type DrawnRun } from './drawnText'
import { repairedPage } from './fontRepair'
import { openPdfData } from './pdf'
import { isCodeWord, looksLikeCode } from './codeSpeech'
import { asExponent, normalizeKeepingMarks, withoutSuperscripts } from './superscript'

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
  /** 数式用の文字（𝑤 など） */
  math?: boolean
}

type Line = {
  text: string
  box: Box
  size: number
  baseline: number
  /** 文字が抜け落ちた切れはしらしい */
  cut?: boolean
  /** 数式の行。添え字などが別の字に化けていることが多く、文字データは当てにできない */
  math?: boolean
}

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
  /** 数式を含み、文字データが当てにできない。AI が書き起こしたもの（formula）がなければ、ページの画像を見せて読ませる */
  math?: boolean
  /** 行ごとの、数式の行か（lines と同じ並び） */
  mathLines?: boolean[]
  /** AI が画像を見て書き起こしたもの（pageMath.ts）。これがあれば、lines の代わりにこれを読み、画面に出す */
  formula?: { text: string; say: string }
}

/** ページの 1 行（範囲はページに対する 0〜1 の割合）。AI に「どの行がどのまとまりか」を番号で聞くときの一覧 */
export type PageLine = { text: string; box: Box; math: boolean }

const CJK = /[　-ヿ㐀-鿿豈-﫿＀-￯]/
const ASCII_WORD = /[A-Za-z0-9]/
/** 行頭の箇条書きの印・番号 */
const BULLET = /^\s*([•・●○◦▪■□◆◇▶►‣\-–*]|\d+[.)．、]|[①-⑳❶-❿➀-➓]|[(（]\d+[)）])\s*/
/** 数式用の英字・数字（𝑤・𝟏 など。Cambria Math などのフォントで入っている） */
const MATH_LETTER = /[\u{1d400}-\u{1d7ff}\u210e]/u
/** 式の添え字や記号が化けた、記号だけの切れはし（「"#」「$%% &!」など）。ふつうの文では、1 行がこれだけになることはない */
const SYMBOL_JUNK = /^(?=.*["#$%&'!@`\\])[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e\d\s]{1,40}$/
const SYMBOL_BULLET = /^\s*[•・●○◦▪■□◆◇▶►‣\-–*]\s*/
/**
 * 箇条書きの印が、文字の対応表にない記号（Wingdings など）で描かれていると、制御文字や私用領域の文字として取り出される。
 * 細い1文字だけのものは「•」とみなす（そうしないと箇条書きの区切りが分からず、リスト全体が1つのまとまりになる）
 */
const UNMAPPED_MARK = /^[\u0080-\u009f\ue000-\uf8ff]$/

/**
 * 部首の文字（「⻑」U+2ED1 など）→ ふつうの漢字。見た目は同じだが別の文字で、NFKC でも直らないもの。
 * フォントの文字の表では番号の小さい部首の方が選ばれやすく、日本語の PDF によく入っている
 */
const RADICALS: Record<string, string> = {
  '⺟': '母', '⺠': '民', '⺩': '王', '⺫': '目', '⺬': '示', '⺮': '竹', '⺼': '月', '⻁': '虎', '⻄': '西', '⻆': '角',
  '⻑': '長', '⻗': '雨', '⻘': '青', '⻝': '食', '⻡': '首', '⻣': '骨', '⻤': '鬼', '⻨': '麦', '⻩': '黄', '⻫': '斉',
  '⻭': '歯', '⻯': '竜', '⻲': '亀',
}
const RADICAL = new RegExp(`[${Object.keys(RADICALS).join('')}]`, 'g')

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
    const str = normalizeKeepingMarks(item.str).replace(RADICAL, (c) => RADICALS[c]).replace(/[\u0000-\u001f\u007f]/g, ' ')
    if (str.trim() === '') continue
    const tx = Util.transform(viewport.transform, item.transform)
    const size = Math.hypot(tx[2], tx[3])
    if (size <= 0) continue
    const left = tx[4]
    const baseline = tx[5]
    // チェック印（Wingdings の ✓）は「ü」として取り出される。その 1 文字だけで置いてあれば、箇条書きの印とみなす
    const mark = (UNMAPPED_MARK.test(str.trim()) || str.trim() === 'ü') && item.width <= size * 1.1
    runs.push({
      str: mark ? '•' : str,
      size,
      baseline,
      math: MATH_LETTER.test(item.str),
      box: { left, right: left + item.width, top: baseline - size * 0.9, bottom: baseline + size * 0.2 },
    })
  }

  dropShadows(runs)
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
  joinRows(groups)

  const lines: Line[] = splitColumns(groups, runs).map((g) => {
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
    const line = closeUp(text.replace(/\s+/g, ' ').trim()).replace(/^ü\s*(?=[\u3040-\u30ff\u3400-\u9fff])/, '•')
    return {
      text: line,
      math: g.some((r) => r.math) || SYMBOL_JUNK.test(line),
      box: g.map((r) => r.box).reduce(union),
      size: sizes[Math.floor(sizes.length / 2)],
      baseline: g[0].baseline,
    }
  })
  // シェルの「$」だけの行などを式とみなさないよう、記号だけの切れはしは、ほかにも式らしい行があるページでだけ式とみなす
  const formulas = groups.some((g) => g.some((r) => r.math)) || lines.some((l) => l.math && l.text.length > 1)
  if (!formulas) for (const l of lines) l.math = false
  widenToDrawn(lines, drawn)
  lines.sort((a, b) => a.box.top - b.box.top)
  const result: PageLines = { lines, width: viewport.width, height: viewport.height }

  // 文字化けしている行があれば、埋め込みフォントから文字の対応表を直した PDF で取り出し直す（fontRepair.ts）。
  // 直した方が化けている行が少ないときだけ使う。直せなければ、化けた行は今まで通り AI で書き起こす
  // 短い切れはし（「nt」）は、文字が抜け落ちた跡かもしれないので、ここでは化けている方に数えて、直せるか試す
  const garbledCount = (ls: Line[]) => ls.filter((l) => looksGarbled(l.text) || FRAGMENT.test(l.text)).length
  const before = garbledCount(lines)
  if (before > 0) {
    const fixed = await repairedPage(page, openPdfData).catch(() => null)
    if (fixed) {
      const better = await buildLines(fixed)
      if (garbledCount(better.lines) < before) return better
    }
    // 直すものがなかった。化けた行や意味のない切れはしがあるページでは、ほかの切れはしも抜け落ちた跡とみなす。
    // そうでなければ、図の中の「t」や「if」「top」のような短い言葉なので、そのまま読む
    const broken = lines.some((l) => looksGarbled(l.text) || (FRAGMENT.test(l.text) && !isShortWord(l.text)))
    if (broken) for (const l of lines) l.cut = FRAGMENT.test(l.text)
  }
  return result
}

/** 均等割り付けで「ワ ー ク に 入 力」のように 1 字ずつ離して書いた所を、つなげる（ふつうの「入力 出力」はそのまま） */
const closeUp = (text: string) =>
  text.replace(/(?<![\u3040-\u30ff\u3400-\u9fff])(?:[\u3040-\u30ff\u3400-\u9fff] ){3,}[\u3040-\u30ff\u3400-\u9fff](?![\u3040-\u30ff\u3400-\u9fff])/g, (run) => run.replace(/ /g, ''))

/**
 * 影や太字に見せるために、同じ文字を少しずらして重ねて書いてあるものを、1つにする（そのままだと同じ文を2回読む）。
 * 細い1文字（「ll」など）を並べて書いてあるものまで消さないよう、横のずれは文字の幅の半分より小さいものだけにする
 */
function dropShadows(runs: Run[]) {
  const kept = new Map<string, Run[]>()
  const isShadow = (a: Run, b: Run) =>
    Math.abs(a.size - b.size) < b.size * 0.05 &&
    Math.abs(a.baseline - b.baseline) < b.size * 0.2 &&
    Math.abs(a.box.left - b.box.left) < Math.min(b.size * 0.2, (b.box.right - b.box.left) * 0.5)
  const rest = runs.filter((run) => {
    const same = kept.get(run.str)
    if (same?.some((k) => isShadow(run, k))) return false
    if (same) same.push(run)
    else kept.set(run.str, [run])
    return true
  })
  runs.splice(0, runs.length, ...rest)
}

/**
 * 和文と欧文のフォントで文字の下端が少し違うと、「データ: 」「1,000」「画像」が下端の順に並んで、離れた組に分かれてしまう。
 * 全部並べ終わってから見ると横に続いている組を、つなげる
 */
function joinRows(groups: Run[][]) {
  const edges = (g: Run[]) => ({ left: Math.min(...g.map((r) => r.box.left)), right: Math.max(...g.map((r) => r.box.right)) })
  const main = (g: Run[]) => g.reduce((a, b) => (b.box.right - b.box.left > a.box.right - a.box.left ? b : a))
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const a = main(groups[i])
      const b = main(groups[j])
      // 大きさの違うもの（分数の上下・添え字）はつなげない
      if (Math.min(a.size, b.size) / Math.max(a.size, b.size) < 0.8) continue
      if (Math.abs(a.baseline - b.baseline) >= Math.min(a.size, b.size) * 0.3) continue
      const p = edges(groups[i])
      const q = edges(groups[j])
      const gap = Math.max(q.left - p.right, p.left - q.right)
      // 重なっているものは、別の行を重ねて書いたもの
      if (gap < -a.size * 0.3 || gap >= Math.min(a.size, b.size)) continue
      groups[i].push(...groups[j])
      groups[i].sort((r, s) => r.box.left - s.box.left)
      groups.splice(j, 1)
      j = i
    }
  }
}

/** 段の間とみなす空白（文字の大きさに対する割合）。これより広く空いた所は、行にまとめる時点でもう分けてある */
const GUTTER_MIN = 0.8
/** 段の片側の幅（文字の大きさに対する割合）。これより狭いものは、段ではなく記号や番号の並びとみなす */
const COLUMN_MIN = 6
/** 同じ所で空いている行がこれより少なければ、段とはみなさない */
const COLUMN_LINES = 4

/**
 * 段の間が文字 1〜1.5 個分ほどの 2 段組み（論文など）では、左右の段の行が 1 行につながってしまう。
 * 右側が同じ位置から始まる行が何行も並び、その手前の空白をまたぐ文字がなければ、段の境目とみなして分ける。
 * コードの右にそろえて書いたコメントは、コードと離さない
 */
function splitColumns(groups: Run[][], runs: Run[]): Run[][] {
  type Cut = { group: Run[]; at: number; left: number; right: number; size: number }
  const cuts: Cut[] = []
  for (const group of groups) {
    group.sort((a, b) => a.box.left - b.box.left)
    let right = -Infinity
    group.forEach((run, at) => {
      const size = run.size
      const wide = run.box.left - right > size * GUTTER_MIN && !run.raised
      const end = Math.max(...group.map((r) => r.box.right))
      if (at > 0 && wide && right - group[0].box.left > size * COLUMN_MIN && end - run.box.left > size * COLUMN_MIN) {
        cuts.push({ group, at, left: right, right: run.box.left, size })
      }
      right = Math.max(right, run.box.right)
    })
  }
  const chosen = new Map<Run[], number>()
  for (const cut of cuts) {
    if (chosen.has(cut.group)) continue
    const same = cuts.filter((c) => Math.abs(c.right - cut.right) < cut.size * 0.3)
    if (same.length < COLUMN_LINES) continue
    const left = Math.max(...same.map((c) => c.left))
    const top = Math.min(...same.map((c) => c.group[0].box.top))
    const bottom = Math.max(...same.map((c) => c.group[0].box.bottom))
    const crossed = runs.some((r) => r.box.top < bottom && r.box.bottom > top && r.box.left < left - 1 && r.box.right > cut.right + 1)
    if (crossed || left >= cut.right) continue
    if (same.some((c) => looksLikeCode(c.group.map((r) => r.str).join(' ')))) continue
    for (const c of same) if (!chosen.has(c.group)) chosen.set(c.group, c.at)
  }
  return groups.flatMap((g) => {
    const at = chosen.get(g)
    return at === undefined ? [g] : [g.slice(0, at), g.slice(at)]
  })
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

/**
 * 日本語の講義資料にふつう出てくる文字（英数字・記号・かな・漢字・全角文字など）。
 * 絵のような記号（U+2600〜27BF）は、文字化けした行にも「⚄」などが出てくるので、資料でよく使うもの（⚠ ❶ ➡ など）だけを入れる
 */
const COMMON_CHAR =
  /[\x20-\x7e\u00a0-\u00ff\u2000-\u206f\u20a0-\u20bf\u2100-\u214f\u2190-\u22ff\u2308-\u230b\u2318\u2325\u23ce\u2460-\u24ff\u2500-\u25ff\u2605\u2606\u2610-\u2612\u261d-\u261f\u2665\u266a\u26a0\u26a1\u2705\u270f\u2713-\u2718\u274c\u2753\u2757\u2776-\u2794\u279c\u27a1\u27a2\u27f5-\u27fa\u2a7d\u2a7e\u2b05-\u2b07\u2b50\u{1f300}-\u{1faff}\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/u
const GREEK = /[\u0391-\u03a9\u03b1-\u03c9]/u
const GREEK_RUN = /[\u0391-\u03a9\u03b1-\u03c9]{3}/u
/** 小文字の英字だけの短い切れはし。文字が抜け落ちた跡のことがある（「count」→「nt」） */
const FRAGMENT = /^[a-z][a-z ]{0,3}$/

/** 資料によく出てくる短い英単語（予約語・関数名は codeSpeech.ts） */
const SHORT_WORDS = new Set(
  ('a an and any arg as at avg bar bit bool box buf bus but by byte cat cd cmd cnt copy cp data day del dir disk down echo edge ' +
    'end exit exp fail false file flag fork from full get gcc goal grep head heap help high id idx in init io is item it join key ' +
    'kill last left len line link list load lock log logo loop low ls make man map max mem mid min mode move mv name new next no node ' +
    'not null num of off ok old on open or out page pass path pid pipe pop post prev proc ps ptr push put pwd quit rand read ready ' +
    'recv ref reg rm root row run save sec seed seek self send set sin size skip sort sqrt src stat step stop str sub sum swap sync ' +
    'tab tail task temp test text the then time tmp to top tree trap try type uint up use user val var via vim wait wake with work wsl ' +
    'x y yes zero').split(' '),
)
/** 「t」「e c」のような記号の名前か、意味のある短い言葉か */
const isShortWord = (text: string) => text.split(' ').every((w) => w.length === 1 || isCodeWord(w) || SHORT_WORDS.has(w))

/**
 * 文字化けしているか。対応表が壊れた PDF では「⚄ᡞ኱Ꮫ」「φϫιη」のように、
 * 講義資料にまず出てこない文字（エチオピア文字・康熙部首以外の拡張漢字・コプト文字など）が混ざる。
 * そういう文字が1つでもあれば化けているとみなす。ギリシャ文字は数式にも出てくるので（「μ = 0」）、3つ以上続いていて、多いときだけ
 */
function looksGarbled(raw: string, cut = false): boolean {
  const text = withoutSuperscripts(raw).replace(/\p{Variation_Selector}/gu, '')
  const chars = [...text.replace(/\s/g, '')]
  if (chars.length === 0) return true
  if (text.includes('\ufffd')) return true
  // 対応表にない文字が空白として取り出され、「count」が「nt」のように一部だけ残ることがある
  if (cut && FRAGMENT.test(text)) return true
  let greek = 0
  for (const c of chars) {
    if (COMMON_CHAR.test(c)) continue
    if (!GREEK.test(c)) return true
    greek++
  }
  return greek / chars.length >= 0.15 && GREEK_RUN.test(chars.join(''))
}

/** 日本語の文ではない、式の中身らしい短い行（「1 0」「= 4」「2σ」など） */
const isFormulaPiece = (l: Line) => !CJK.test(l.text) && l.text.length <= 40 && !looksLikeCode(l.text)

const mathGroups = new WeakMap<Line[], Map<Line, Line[]>>()

/**
 * 1 つの式は、分数の上と下・行列の中の数・指数が別々の行として取り出される。すぐ近くにある式の行と切れはしを、
 * 1 つの組にまとめる。返り値は、組に入る行 → その組（上から順）
 */
function formulaGroups(lines: Line[]): Map<Line, Line[]> {
  const known = mathGroups.get(lines)
  if (known) return known
  const groups = new Map<Line, Line[]>()
  mathGroups.set(lines, groups)
  if (!lines.some((l) => l.math)) return groups
  const pieces = lines.filter((l) => l.math || isFormulaPiece(l))
  const touches = (a: Line, b: Line) => {
    const size = Math.max(a.size, b.size)
    const dx = Math.max(a.box.left - b.box.right, b.box.left - a.box.right, 0)
    const dy = Math.max(a.box.top - b.box.bottom, b.box.top - a.box.bottom, 0)
    const beside = dy === 0 && dx < size * 1.3
    // 上下につなげるのは、式の中身どうしだけ（日本語の文の行は、横に続く式とだけつなげる）
    const stacked = dx === 0 && dy < size * 0.3 && isFormulaPiece(a) && isFormulaPiece(b)
    return beside || stacked
  }
  const done = new Set<Line>()
  for (const seed of pieces) {
    if (!seed.math || done.has(seed)) continue
    const group = [seed]
    done.add(seed)
    for (let i = 0; i < group.length; i++) {
      for (const l of pieces) {
        if (done.has(l) || !touches(group[i], l)) continue
        done.add(l)
        group.push(l)
      }
    }
    group.sort((a, b) => lines.indexOf(a) - lines.indexOf(b))
    for (const l of group) groups.set(l, group)
  }
  return groups
}

/** 「まとまり」: 行間が詰まっていて、同じくらいの文字の大きさで、次の箇条書きが始まるまでの行 */
function expandBlock(lines: Line[], start: number): Line[] {
  const formula = formulaGroups(lines)
  const own = formula.get(lines[start])
  // 式だけの組。日本語の文が入っていれば、文としてもつなげる（文の途中に式がある段落）
  if (own?.every(isFormulaPiece)) return own
  const picked = [lines[start]]

  const isNextLine = (upper: Line, lower: Line) =>
    lower.box.top - upper.box.bottom < Math.min(upper.size, lower.size) * 0.8 &&
    lower.box.top > upper.box.top &&
    overlapsHorizontally(upper.box, lower.box) &&
    similarSize(upper, lower) &&
    // 式だけの行は、文とつなげない
    !formula.get(upper)?.every(isFormulaPiece) &&
    !formula.get(lower)?.every(isFormulaPiece)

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
  // 文の行の横に続く式（行列など）も、同じまとまりに入れる
  const beside = picked.flatMap((l) => formula.get(l) ?? []).filter((l) => !picked.includes(l))
  return beside.length ? [...new Set([...picked, ...beside])].sort((a, b) => lines.indexOf(a) - lines.indexOf(b)) : picked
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
    garbled: looksGarbled(text, picked.some((l) => l.cut)),
    math: picked.some((l) => l.math) || undefined,
    mathLines: picked.map((l) => l.math ?? false),
    lines: picked.map((l, i) => (i === 0 ? l.text.replace(SYMBOL_BULLET, '') : l.text)),
    boxes: picked.map((l) => toUnit(l.box, width, height)),
  }
}

/** ページに対する 0〜1 の割合にする */
const toUnit = (b: Box, width: number, height: number): Box => ({
  left: b.left / width,
  right: b.right / width,
  top: b.top / height,
  bottom: b.bottom / height,
})

/** ページの行の一覧（上から順）。AI に、行を番号で答えてもらうのに使う */
export async function pageLines(page: PDFPageProxy): Promise<PageLine[]> {
  const { lines, width, height } = await getLines(page)
  return lines.map((l) => ({ text: l.text, box: toUnit(l.box, width, height), math: l.math ?? false }))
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
