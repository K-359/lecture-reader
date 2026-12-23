import type { PDFPageProxy } from 'pdfjs-dist'
import type { MathItem, PageInfo } from './api'
import { looksLikeCode } from './codeSpeech'
import { findImages } from './images'
import { hasMath, showMarked } from './mathText'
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

type Parts = { text: Extract<ReadingItem, { type: 'text' }>[]; images: Box[]; aspect: number }

const cache = new WeakMap<PDFPageProxy, Promise<Parts>>()

async function build(page: PDFPageProxy): Promise<Parts> {
  const viewport = page.getViewport({ scale: 1 })
  const [blocks, images] = await Promise.all([textBlocks(page).catch(() => []), findImages(page)])
  const text = blocks
    .map((b) => ({ type: 'text' as const, ...b, box: bounds(b.boxes) }))
    // 点や記号だけのまとまり（「・・」など、縦に並べた省略の点）は読まない
    .filter((t) => t.math || /[\p{L}\p{N}]/u.test(t.text))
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
  const all = text.flatMap((t) => t.boxes.map((box, i) => ({ box, line: t.lines[i], math: t.mathLines?.[i] ?? t.math ?? false })))
  const rawOf = (b: Box) => all.find((l) => sameBox(l.box, b))
  const items = withoutRepeats(math).flatMap((m) => {
    // 式の入っていない、ただの文。文字データのほうが正確なので、そのまま使う
    if (!hasMath(m.text) && !m.say && !m.lines.some((b) => rawOf(b)?.math)) return []
    // プログラムのコードは、記号まで名前で読む（codeSpeech.ts）ので、文字データのまま使う
    if (m.lines.some((b) => looksLikeCode(rawOf(b)?.line ?? ''))) return []
    // 番号を間違えて、関係のない文の行を入れてくることがある。書き起こしに出てこない文は入れない。文字データにない範囲は、画像で貼られた式
    // （図の軸の名前のような短い字も、書き起こしにその言葉がなければ入れない）
    const stray = (line: string) => {
      const words = (line.match(KANA_KANJI) ?? []).join('')
      return words.length > 0 && words.length < 4 && !(m.text.match(KANA_KANJI) ?? []).join('').includes(words)
    }
    const own = m.lines.map((b) => rawOf(b) ?? { box: b, line: '', math: true }).filter((l) => !stray(l.line)).filter((l) => (l.math && (l.line.match(KANA_KANJI)?.length ?? 0) < 8) || (coverage(l.line, m.text) ?? 1) >= 0.75)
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
        it.own.push({ box, line, math: true })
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

/** ページの図。AI が式を図と答えていたら（枠で囲んだ式など）、式のほうを残して図からは外す */
function realFigures(info: PageInfo | undefined, text: TextItem[]): { figures: Box[]; kinds: string[] } {
  if (!info) return { figures: [], kinds: [] }
  const formulas = text.filter((t) => t.formula)
  const keep = info.figures.map((f, i) => {
    if (info.kinds[i] === 'formula') return false
    // 枠で囲んだプログラムを図と答えたとき。コードは 1 行ずつ読む
    const lines = text.flatMap((t) => t.boxes.flatMap((b, n) => (t.lines[n] && overlapRatio(b, f) > 0.5 ? [t.lines[n]] : [])))
    if (!['photo', 'flow', 'table'].includes(info.kinds[i]) && lines.length >= 2 && lines.filter(looksLikeCode).length >= lines.length / 2) return false
    // 種類のはっきりした図は残す（状態遷移図や表には、式の札や数が並んでいる）
    if (info.kinds[i] !== 'other' || formulas.length === 0) return true
    const count = (ts: TextItem[]) => ts.flatMap((t) => t.boxes).filter((b) => overlapRatio(b, f) > 0.5).length
    const all = count(text)
    return all === 0 || count(formulas) / all < 0.6
  })
  // AI の答える範囲は少しきついことがあるので、すぐ近くにある部品（labels の短い字）が入るまで広げる
  const wide = (f: Box): Box =>
    info.labels.reduce((box, l) => {
      const line = text.flatMap((t) => t.boxes.map((b, i) => ({ b, line: t.lines[i] }))).find((x) => sameBox(x.b, l))?.line ?? ''
      const near = l.left < f.right + GROW_MARGIN && l.right > f.left - GROW_MARGIN && l.top < f.bottom + GROW_MARGIN && l.bottom > f.top - GROW_MARGIN
      return near && line.length > 0 && line.length <= LABEL_MAX_CHARS ? bounds([box, l]) : box
    }, f)
  return { figures: info.figures.filter((_, i) => keep[i]).map(wide), kinds: info.kinds.filter((_, i) => keep[i]) }
}

/** ページの文字（読む順。式は書き起こしたもの）。質問や図の説明のときに、画像と一緒に AI に渡す */
export const textOf = (items: ReadingItem[]): string =>
  items.flatMap((it) => (it.type === 'text' ? [it.formula ? showMarked(it.formula.text) : it.lines.join('\n')] : [])).join('\n')

export type PageContent = { items: ReadingItem[]; figures: Box[]; kinds: string[] }

/**
 * ページの「読むもの」を読む順に並べた一覧と、ページの図。
 * info は AI が見つけた図の範囲（pageFigures.ts）、math は AI が書き起こした式（pageMath.ts）。
 * まだ分からなければ省く（文字と貼られた画像だけで並べる）
 */
export async function pageContent(page: PDFPageProxy, info?: PageInfo, math: MathItem[] = []): Promise<PageContent> {
  const { text: raw, images, aspect } = await parts(page)
  const text = withLabels(withFormulas(raw, math, aspect))
  const { figures, kinds } = realFigures(info, text)
  /** 画像で貼られた式で、書き起こしに入っているもの */
  const written = (img: Box) => math.some((m) => m.lines.some((b) => overlapRatio(b, img) > 0.8) || (m.lines.length > 1 && overlapRatio(img, bounds(m.lines)) > 0.6))
  // 図の中にある画像やラベルは、図の説明に含まれるので別には読まない
  const inFigure = (b: Box) => figures.some((f) => overlapRatio(b, f) > 0.5)
  // 文字の影として貼られた画像（同じ字が上に重ねて書いてある）は読まない
  const isShadow = (img: Box) => raw.some((t) => t.boxes.reduce((sum, b) => sum + overlapRatio(img, b), 0) > 0.4)
  const imageItems: ReadingItem[] = images.filter((b) => !inFigure(b) && !isShadow(b) && !written(b)).map((box) => ({ type: 'image', box }))
  const figureItems: ReadingItem[] = figures.map((box) => ({ type: 'figure', box }))
  const title = titleOf(raw)
  const textItems: ReadingItem[] = text
    // 画像の上に重ねて書かれた短いラベルも、画像の説明に含まれる。文章は、下に絵（枠や背景）が敷いてあるだけの本文なので読む
    .filter((t) => isBody(t) || t.formula || isTitle(t, title) || !images.some((img) => overlapRatio(t.box, img) > 0.8 && !isShadow(img)))
    .flatMap((t) => (isTitle(t, title) ? [t] : outsideFigures(t, figures, kinds, aspect, info?.labels ?? [])))
  return { items: keepEquations(xyCut([...textItems, ...imageItems, ...figureItems], aspect)), figures, kinds }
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
 * labels: AI が答えた、図の部品になっている行。これがあれば、図の近くや枠の中にあるだけの見出し・問い・式は残す
 */
function outsideFigures(t: TextItem, figures: Box[], kinds: string[], aspect: number, labels: Box[]): TextItem[] {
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
      // 表のマスは、表の行として読む
      if (figures.some((f, i) => kinds[i] === 'table' && overlapRatio(t.box, f) > 0.7)) return []
      if (kanaKanji(t.formula.text) >= SENTENCE_KANA) return [t]
      const part = t.boxes.filter(labelled).length > t.boxes.length / 2
      const short = showMarked(t.formula.text).replace(/\s/g, '').length <= TAG_CHARS && inside(t.box)
      return part && (short || !/[=<>≤≥]|\\(?:le|ge|approx|to|frac|sum)/.test(t.formula.text)) ? [] : [t]
    }
    // 化けた字の交じった、どの式にも入らなかった短い札
    if (t.math && t.boxes.every(nearby) && t.lines.every((l) => l.length <= LABEL_MAX_CHARS && kanaKanji(l) < 8 && !/=\s*[^\d\s.−-]/.test(l))) return []
    // 文として読むもの。図の部品と言われても、表のマスでなければ読む（図の説明で伝わらないと、だれにも読まれなくなる）
    const whole = t.lines.join('')
    const heading = /^\s*(?:\d+[.．、]|[①-⑳❶-❿•・●]|[(（]\d+[)）])/.test(whole) && kanaKanji(whole) >= 4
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
    return without(
      t,
      (b, line) =>
        (cell(b, line) && !sentence) ||
        // 見出しのまとまりに続けて取り出された、図の中の短い札（「入力層」など）
        (labelled(b) && inside(b) && line.length <= 6 && t.lines.length > 1) ||
        (labelled(b) && (!(sentence || (looksLikeCode(line) && !inside(b))) || inTable(b))) ||
        (inside(b) && !KANA_KANJI_ONE.test(line) && line.length <= LABEL_MAX_CHARS) ||
        (tiny(line) && t.lines.every(tiny) && around(b)),
    )
  }
  const label = !t.formula && t.lines.length <= 2 && t.lines.every((l) => l.length <= LABEL_MAX_CHARS)
  if (label && t.boxes.some(nearby)) return []
  if (t.formula) return inside(t.box) ? [] : [t]
  return without(t, inside)
}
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
  if (figures.length === 0 || hit.formula) return hit
  const keep = hit.boxes.map((b) => !figures.some((f) => overlapRatio(b, f) > 0.5))
  if (keep.every(Boolean) || !keep.some(Boolean)) return hit
  const lines = hit.lines.filter((_, i) => keep[i])
  return { ...hit, text: lines.join(''), lines, boxes: hit.boxes.filter((_, i) => keep[i]) }
}
