import { findFigures, type PageInfo } from './api'
import { capturePage } from './capture'
import { rememberFigures, savedFigures } from './library'
import type { PDFPageProxy } from './pdf'
import { pageLines } from './textLayer'

/**
 * ページの図の範囲（線や矢印で描いた図・グラフ・表・写真など）と、ページの要点のひとこと。
 * 順に読むとき、図をまとめて説明し、タイトルの次に要点を言うのに使う。
 *
 * 線で描いた図は PDF の描画命令からは見分けにくい（タイトルの下線やコードの枠まで図に見えてしまう）ので、
 * ページ全体の画像を AI に見せて答えてもらう。1ページにつき1回だけ聞き、端末に覚えておく
 * （同じ PDF を次に開いたときも聞き直さない）。聞けなかったときは図なしとして読み、次の機会に聞き直す。
 */

/** ▼▲ を押したとき、AI の返事をこれ以上は待たない（ふつうは 1〜2 秒で届く。届かなければ、図の範囲なしで読む） */
const STEP_WAIT_MS = 10_000

const memory = new WeakMap<PDFPageProxy, Promise<PageInfo>>()
/** 待っても返事が来なかったページ。▼ を押すたびに待たせないよう、答えが届くまでは待たずに読む */
const tooSlow = new WeakSet<PDFPageProxy>()
const NOTHING: PageInfo = { figures: [], kinds: [], summary: '', labels: [] }
const isEmpty = (info: PageInfo) => info.figures.length === 0 && !info.summary

export function pageFigures(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<PageInfo> {
  let p = memory.get(page)
  if (!p) {
    p = load(page, docId, pageNumber).catch((e: unknown) => {
      console.warn('ページの図の範囲を取れませんでした', e)
      memory.delete(page)
      return NOTHING
    })
    memory.set(page, p)
  }
  return p
}

async function load(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<PageInfo> {
  const saved = docId ? await savedFigures(docId, pageNumber) : null
  if (saved && !isEmpty(saved)) return saved
  const info = await findFigures(await capturePage(page), await pageLines(page).catch(() => []))
  // AI が断ったときの空の答えは覚えない（次に開いたときに聞き直す）
  if (docId && !isEmpty(info)) void rememberFigures(docId, pageNumber, info)
  return info
}

/** もう分かっている図の範囲（聞いてあるか、端末に覚えてある）。分かっていなければ、AI には聞かずに undefined */
export async function pageFiguresIfKnown(
  page: PDFPageProxy,
  docId: string | null,
  pageNumber: number,
): Promise<PageInfo | undefined> {
  if (memory.has(page)) return pageFiguresIfReady(page, docId, pageNumber, 0)
  const saved = docId ? await savedFigures(docId, pageNumber) : null
  if (!saved || isEmpty(saved)) return undefined
  memory.set(page, Promise.resolve(saved))
  return saved
}

/** 図の範囲を、待てる時間だけ待つ。端末に覚えてあればすぐ返り、AI に聞いている途中なら undefined */
export async function pageFiguresIfReady(
  page: PDFPageProxy,
  docId: string | null,
  pageNumber: number,
  waitMs = 150,
): Promise<PageInfo | undefined> {
  return Promise.race([
    pageFigures(page, docId, pageNumber),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), waitMs)),
  ])
}

/** ▼▲ を押したとき用。図の範囲が分かるまで待つが、STEP_WAIT_MS たっても届かなければ undefined（図の範囲なしで読み進める） */
export async function pageFiguresForStep(
  page: PDFPageProxy,
  docId: string | null,
  pageNumber: number,
): Promise<PageInfo | undefined> {
  const info = await pageFiguresIfReady(page, docId, pageNumber, tooSlow.has(page) ? 0 : STEP_WAIT_MS)
  if (!info) tooSlow.add(page)
  else if (info !== NOTHING) tooSlow.delete(page)
  return info
}
