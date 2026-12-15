import { findFigures } from './api'
import { capturePage } from './capture'
import { rememberFigures, savedFigures } from './library'
import type { PDFPageProxy } from './pdf'
import type { Box } from './textLayer'

/**
 * ページの図の範囲（線や矢印で描いた図・グラフ・表・写真など）。順に読むとき、図をまとめて説明するのに使う。
 *
 * 線で描いた図は PDF の描画命令からは見分けにくい（タイトルの下線やコードの枠まで図に見えてしまう）ので、
 * ページ全体の画像を AI に見せて答えてもらう。1ページにつき1回だけ聞き、端末に覚えておく
 * （同じ PDF を次に開いたときも聞き直さない）。聞けなかったときは図なしとして読み、次の機会に聞き直す。
 */

const memory = new WeakMap<PDFPageProxy, Promise<Box[]>>()

export function pageFigures(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<Box[]> {
  let p = memory.get(page)
  if (!p) {
    p = load(page, docId, pageNumber).catch((e: unknown) => {
      console.warn('ページの図の範囲を取れませんでした', e)
      memory.delete(page)
      return []
    })
    memory.set(page, p)
  }
  return p
}

async function load(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<Box[]> {
  const saved = docId ? await savedFigures(docId, pageNumber) : null
  if (saved) return saved
  const figures = await findFigures(await capturePage(page))
  if (docId) void rememberFigures(docId, pageNumber, figures)
  return figures
}

/** 図の範囲を、待てる時間だけ待つ。端末に覚えてあればすぐ返り、AI に聞いている途中なら undefined */
export async function pageFiguresIfReady(
  page: PDFPageProxy,
  docId: string | null,
  pageNumber: number,
  waitMs = 150,
): Promise<Box[] | undefined> {
  return Promise.race([
    pageFigures(page, docId, pageNumber),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), waitMs)),
  ])
}
