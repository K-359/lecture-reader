import {
  getDocument,
  GlobalWorkerOptions,
  RenderingCancelledException,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
} from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { rememberPageDoc } from './fontRepair'

GlobalWorkerOptions.workerSrc = workerUrl

export type { PDFDocumentProxy, PDFPageProxy }

/** pdf.js が実行中に読むファイルの置き場所（vite.config.ts の pdfjsAssets で配っている） */
const ASSETS = `${import.meta.env.BASE_URL}pdfjs/`

export async function openPdf(file: File): Promise<PDFDocumentProxy> {
  return openPdfData(new Uint8Array(await file.arrayBuffer()))
}

export function openPdfData(data: Uint8Array): Promise<PDFDocumentProxy> {
  return getDocument({
    data,
    // フォントを埋め込んでいない日本語の PDF は、文字の対応表（CMap）がないと文字が全部消える
    cMapUrl: `${ASSETS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    wasmUrl: `${ASSETS}wasm/`,
    iccUrl: `${ASSETS}iccs/`,
  }).promise
}

/**
 * ページを開く。どの PDF のページかを覚えておき、文字データが化けていたときに
 * 対応表を直した PDF の同じページを探せるようにする（fontRepair.ts）
 */
export async function getPage(doc: PDFDocumentProxy, pageNumber: number): Promise<PDFPageProxy> {
  const page = await doc.getPage(pageNumber)
  rememberPageDoc(page, doc)
  return page
}

/** ページの縦横比（高さ / 幅） */
export function pageAspect(page: PDFPageProxy): number {
  const v = page.getViewport({ scale: 1 })
  return v.height / v.width
}

/**
 * ページを、横幅が pixelWidth ピクセルになるように canvas へ描く。
 * 返り値の RenderTask を cancel() すれば描画を途中でやめられる。
 */
export function renderPage(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  pixelWidth: number,
): RenderTask {
  const base = page.getViewport({ scale: 1 })
  const viewport = page.getViewport({ scale: pixelWidth / base.width })
  canvas.width = Math.floor(viewport.width)
  canvas.height = Math.floor(viewport.height)
  return page.render({ canvas, viewport })
}

/**
 * 画面の canvas にページを描く。描き終わるまでは前の絵を残しておき、できあがってから入れ替える
 * （拡大率を変えたときに、ページが一瞬まっ白になってちらつかないように）。
 */
export function paintPage(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  pixelWidth: number,
): { promise: Promise<void>; cancel: () => void } {
  const offscreen = document.createElement('canvas')
  const task = renderPage(page, offscreen, pixelWidth)
  const promise = task.promise
    .then(() => {
      canvas.width = offscreen.width
      canvas.height = offscreen.height
      canvas.getContext('2d')?.drawImage(offscreen, 0, 0)
    })
    .finally(() => releaseCanvas(offscreen))
  return { promise, cancel: () => task.cancel() }
}

/**
 * canvas の画素のメモリをすぐ手放す。iPad の Safari は canvas の画素のメモリをなかなか片付けず、
 * 合計が上限を超えると、新しい canvas が描けなくなったり、重くなったりする
 */
export function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0
  canvas.height = 0
}

export function isCancelled(error: unknown): boolean {
  return error instanceof RenderingCancelledException
}
