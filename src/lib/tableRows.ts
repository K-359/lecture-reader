import { findTableRows, type TableRow } from './api'
import { captureRegion } from './capture'
import { rememberTableRows, savedTableRows } from './library'
import type { PDFPageProxy } from './pdf'
import type { Box } from './textLayer'

/**
 * 表を1行ずつ読む文（「Aの行。処理時間は7、TATは7です。」など）と、その行の範囲。
 * 順に読むとき、表の中を ▼ で1行ずつたどるのに使う。表ごとに1回だけ AI に聞き、端末に覚える。
 * 聞けなかったときは、行に入らずに表の次へ進み、次の機会に聞き直す。
 */

/** 表の中へ入る ▼ で、行ができるのをこれ以上は待たない（たいてい先読みでできている。できなければ、表の次へ進む） */
export const TABLE_WAIT_MS = 20_000

const memory = new Map<string, Promise<TableRow[]>>()

const keyOf = (b: Box) => [b.left, b.top, b.right, b.bottom].map((v) => v.toFixed(4)).join(',')

export function tableRows(page: PDFPageProxy, docId: string | null, pageNumber: number, table: Box): Promise<TableRow[]> {
  const key = `${docId}:${pageNumber}:${keyOf(table)}`
  let p = memory.get(key)
  if (!p) {
    p = load(page, docId, pageNumber, table).catch((e: unknown) => {
      console.warn('表の行を取れませんでした', e)
      memory.delete(key)
      return []
    })
    memory.set(key, p)
  }
  return p
}

async function load(page: PDFPageProxy, docId: string | null, pageNumber: number, table: Box): Promise<TableRow[]> {
  const saved = docId ? await savedTableRows(docId, pageNumber, keyOf(table)) : null
  if (saved?.length) return saved
  const rows = await findTableRows(await captureRegion(page, table))
  // AI が断ったときの空の答えは覚えない（次に開いたときに聞き直す）
  if (docId && rows.length) void rememberTableRows(docId, pageNumber, keyOf(table), rows)
  return rows
}

/** 表の行を、待てる時間だけ待つ。分かっていなければ undefined */
export async function tableRowsIfReady(
  page: PDFPageProxy,
  docId: string | null,
  pageNumber: number,
  table: Box,
  waitMs: number,
): Promise<TableRow[] | undefined> {
  return Promise.race([
    tableRows(page, docId, pageNumber, table),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), waitMs)),
  ])
}
