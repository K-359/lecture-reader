import { lectureAt } from './api'
import { capturePage } from './capture'
import { rememberLecture, savedLecture } from './library'
import { LiveSteps } from './liveSteps'
import { toDollars } from './mathText'
import { pageMath, pageMathIfReady } from './pageMath'
import { getPage, type PDFDocumentProxy } from './pdf'
import { pageLines, type Box } from './textLayer'

/**
 * 「ページを通して読む」で話す、1 ページぶんの講義。書いてある文と AI の説明を交互に読むと、耳では筋が追えないので、
 * ページ全体を、1 人の講師が前のページの続きとして話す 1 本の話にする（サーバーの /api/lecture）。
 *
 * 作り方は 2 つ。
 * - 先に作る（prepareLecture）: よく考えてから書かせる。正しく、抜けも少ないが、最初の文まで 8 秒ほどかかる。できたものは端末に覚える
 * - すぐ作る（quick）: 先に作るのが間に合わなかったときだけ。最初の文まで 2 秒ほど。端末には覚えない
 */

type Entry = { careful?: LiveSteps; quick?: LiveSteps }
let entries = new Map<number, Entry>()
let entriesOf: PDFDocumentProxy | null = null

function entryOf(doc: PDFDocumentProxy, n: number): Entry {
  if (entriesOf !== doc) {
    entriesOf = doc
    entries = new Map()
  }
  let e = entries.get(n)
  if (!e) entries.set(n, (e = {}))
  return e
}

/** すぐ作るとき、式の書き起こしをこれ以上は待たない */
const QUICK_MATH_WAIT_MS = 700
/** 先に作っているものが、これだけ待っても届かなければ、すぐ作るほうも頼む */
const CAREFUL_GRACE_MS = 400
/** すぐ作るほうが先に届いても、ここまでは、正しいほう（先に作っているもの）を待つ */
const PREFER_CAREFUL_MS = 3000
/** 続きとして話すために渡す、前のページの数 */
const PAGES_BEFORE = 2

async function write(doc: PDFDocumentProxy, docId: string | null, n: number, careful: boolean, live: LiveSteps) {
  try {
    if (careful && docId) {
      const saved = await savedLecture(docId, n)
      if (saved) {
        live.finish(saved)
        return
      }
    }
    const page = await getPage(doc, n)
    const previous = (await Promise.all([...Array(PAGES_BEFORE).keys()].map((k) => (n - k > 1 ? getPage(doc, n - k - 1).catch(() => null) : null)))).reverse()
    const [image, lines, math, before] = await Promise.all([
      capturePage(page),
      pageLines(page).catch(() => []),
      careful ? pageMath(page, docId, n) : pageMathIfReady(page, docId, n, QUICK_MATH_WAIT_MS),
      Promise.all(previous.map((p) => (p ? pageLines(p).then((ls) => ls.map((l) => l.text).join('\n').slice(0, 900), () => '') : ''))),
    ])
    const formulas = (math ?? []).map((m) => ({ lines: m.lines.map((b) => lines.findIndex((l) => sameBox(l.box, b))).filter((i) => i >= 0), text: toDollars(m.text) }))
    await lectureAt({ ...image, before: before.filter(Boolean).join('\n---\n'), careful }, lines, formulas, (step) => live.add(step))
    live.finish(live.steps)
    if (careful && docId) void rememberLecture(docId, n, live.steps)
  } catch (e) {
    console.warn('ページの話を作れませんでした', e)
    live.fail(e instanceof Error ? e.message : '')
  }
}

function start(doc: PDFDocumentProxy, docId: string | null, n: number, kind: 'careful' | 'quick'): LiveSteps {
  const e = entryOf(doc, n)
  const now = e[kind]
  if (now && now.state !== 'failed') return now
  const live = (e[kind] = new LiveSteps())
  void write(doc, docId, n, kind === 'careful', live)
  return live
}

/** ページの講義を、先に作っておく。もう作っていれば何もしない */
export function prepareLecture(doc: PDFDocumentProxy, docId: string | null, n: number) {
  if (n >= 1 && n <= doc.numPages) start(doc, docId, n, 'careful')
}

/** 端末に覚えた書き起こしの範囲は、同じ値の別のものになっている */
const sameBox = (a: Box, b: Box) => a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom

/** 最初の文が届いたら true、届かないまま失敗したら false */
const begun = (live: LiveSteps) =>
  new Promise<boolean>((resolve) =>
    live.watch(() => {
      if (live.steps.length > 0) resolve(true)
      else if (live.state !== 'writing') resolve(false)
      else return true
      return false
    }),
  )

const never = new Promise<never>(() => undefined)

/**
 * 今から話す講義。先に作ってあればそれを使う。3 秒待っても間に合わなければ、すぐ作るほうで話す（急ぐと、間違いと抜けが増えるため）。
 * waitMs たってもどちらも届かない・どちらも失敗したときは null（今まで通りの読み方で読む）
 */
export async function lectureNow(doc: PDFDocumentProxy, docId: string | null, n: number, waitMs: number): Promise<LiveSteps | null> {
  const careful = start(doc, docId, n, 'careful')
  const pause = (ms: number) => new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))
  const ready = await Promise.race([begun(careful), pause(CAREFUL_GRACE_MS)])
  if (ready) return careful
  const quick = start(doc, docId, n, 'quick')
  const [a, b] = [begun(careful), begun(quick)]
  return Promise.race([
    a.then((ok) => (ok ? careful : never)),
    Promise.all([b, pause(PREFER_CAREFUL_MS - CAREFUL_GRACE_MS)]).then(([ok]) => (ok ? quick : never)),
    Promise.all([a, b]).then(([x, y]) => (x || y ? never : null)),
    pause(waitMs),
  ])
}
