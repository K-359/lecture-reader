import { findReadings, type LineReading } from './api'
import { capturePage } from './capture'
import { rememberReadings, savedReadings } from './library'
import type { PDFPageProxy } from './pdf'
import { needsAiReading } from './speechText'
import { textBlocks } from './textLayer'

/**
 * ページの中の、記号や式を含む行の読み方（「(10 + 15) / 3 = 20」→「10たす15を3で割ると、20」など）。
 * 決まった置き換えでは、式の形や矢印・不等号の意味が伝わらないので、ページの画像を見せて AI に直してもらう。
 * 1ページにつき1回だけ聞き、端末に覚える。そうした行のないページでは聞かない。
 * 聞けなかったときは、決まった置き換えで読み、次の機会に聞き直す。
 */

const memory = new WeakMap<PDFPageProxy, Promise<LineReading[]>>()

export function pageReadings(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<LineReading[]> {
  let p = memory.get(page)
  if (!p) {
    p = load(page, docId, pageNumber).catch((e: unknown) => {
      console.warn('行の読み方を取れませんでした', e)
      memory.delete(page)
      return []
    })
    memory.set(page, p)
  }
  return p
}

async function load(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<LineReading[]> {
  const saved = docId ? await savedReadings(docId, pageNumber) : null
  // 空のときは、直す行がなかったか、AI が断ったか。直す行があれば聞き直す
  if (saved?.length) return saved
  // 同じ行は1回だけ聞く
  const blocks = await textBlocks(page).catch(() => [])
  const seen = new Set<string>()
  const lines = blocks.flatMap((b) =>
    b.lines.flatMap((text, i) => {
      if (b.garbled || seen.has(text) || !needsAiReading(text)) return []
      seen.add(text)
      return [{ text, x: b.boxes[i].left, y: b.boxes[i].top }]
    }),
  )
  const readings = lines.length ? await findReadings(await capturePage(page), lines) : []
  if (docId && readings.length) void rememberReadings(docId, pageNumber, readings)
  return readings
}

/** 読み方を、待てる時間だけ待つ。端末に覚えてあればすぐ返り、AI に聞いている途中なら undefined */
export async function pageReadingsIfReady(
  page: PDFPageProxy,
  docId: string | null,
  pageNumber: number,
  waitMs: number,
): Promise<LineReading[] | undefined> {
  return Promise.race([
    pageReadings(page, docId, pageNumber),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), waitMs)),
  ])
}
