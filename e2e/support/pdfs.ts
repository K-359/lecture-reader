import { readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

/**
 * テスト用の PDF を作る。日本語はフォントを埋め込まずに書く（文字データは UniJIS-UTF16-H で正しく取り出せる）。
 * 位置はページの左上から、大きさは pt。
 */
export type Item =
  | { text: string; x: number; y: number; size?: number }
  | { rect: [x: number, y: number, w: number, h: number]; fill?: boolean }
  | { image: [x: number, y: number, w: number, h: number]; gray?: number }
/** broken: ページの情報が壊れていて、開けないページにする */
export type PageSpec = { width?: number; height?: number; rotate?: number; broken?: boolean; items: Item[] }

const utf16 = (s: string) => Buffer.from(s, 'utf16le').swap16().toString('hex').toUpperCase()

export function makePdf(pages: PageSpec[]): Buffer {
  const objects: Buffer[] = []
  const add = (body: string | Buffer) => objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'))
  const stream = (dict: string, data: Buffer) => {
    const z = deflateSync(data)
    return Buffer.concat([Buffer.from(`<< ${dict} /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, Buffer.from('\nendstream')])
  }
  const first = 7
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${first + i * 2} 0 R`).join(' ')}] >>`)
  add('<< /Type /Font /Subtype /Type0 /BaseFont /HiraKakuProN-W3 /Encoding /UniJIS-UTF16-H /DescendantFonts [4 0 R] >>')
  add('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HiraKakuProN-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /DW 1000 /W [1 95 500] /FontDescriptor 5 0 R >>')
  add('<< /Type /FontDescriptor /FontName /HiraKakuProN-W3 /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>')
  // 灰色の濃淡の画像（写真やスキャンの代わり）
  const px = Buffer.from(Array.from({ length: 64 * 64 }, (_, i) => 90 + ((i % 64) + Math.floor(i / 64))))
  add(stream('/Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8', px))
  for (const [i, p] of pages.entries()) {
    const W = p.width ?? 960
    const H = p.height ?? 540
    const ops = p.items.map((it) => {
      if ('text' in it) {
        const size = it.size ?? 24
        return `BT /F1 ${size} Tf 1 0 0 1 ${it.x} ${H - it.y - size * 0.9} Tm <${utf16(it.text)}> Tj ET`
      }
      const [x, y, w, h] = 'rect' in it ? it.rect : it.image
      if ('rect' in it) return `${x} ${H - y - h} ${w} ${h} re ${it.fill ? 'f' : 'S'}`
      return `q ${w} 0 0 ${h} ${x} ${H - y - h} cm /I1 Do Q`
    })
    add(p.broken ? '<< /Type /Pages /Parent 2 0 R /Count 1 /Kids /None >>' : `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}]${p.rotate ? ` /Rotate ${p.rotate}` : ''} /Resources << /Font << /F1 3 0 R >> /XObject << /I1 6 0 R >> >> /Contents ${first + i * 2 + 1} 0 R >>`)
    add(stream('', Buffer.from(ops.join('\n'), 'latin1')))
  }
  const out: Buffer[] = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')]
  const offsets: number[] = []
  let at = out[0].length
  objects.forEach((o, i) => {
    offsets.push(at)
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')])
    out.push(b)
    at += b.length
  })
  out.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`,
    ),
  )
  return Buffer.concat(out)
}

/** 見出しと箇条書き 3 つの、ふつうのスライド。name と番号が文に入るので、どの PDF の何ページ目を読んだか分かる */
export const slide = (name: string, n: number): PageSpec => ({
  items: [
    { text: `${name}の${n}ページの見出し`, x: 60, y: 50, size: 40 },
    { text: `・${name}の${n}ページの項目その一です。`, x: 60, y: 160 },
    { text: `・${name}の${n}ページの項目その二です。`, x: 60, y: 230 },
    { text: `・${name}の${n}ページの項目その三です。`, x: 60, y: 300 },
  ],
})
export const slides = (name: string, count: number) => makePdf(Array.from({ length: count }, (_, i) => slide(name, i + 1)))

export const pdfs = {
  a: () => slides('あ', 5),
  b: () => slides('い', 3),
  many: () => slides('多', 300),
  /** 2 段組み（横長） */
  columns: () =>
    makePdf([
      {
        items: [
          { text: '二段組みの見出し', x: 60, y: 40, size: 36 },
          ...[1, 2, 3, 4].map((i) => ({ text: `左の段の${i}行目の文です。`, x: 60, y: 120 + i * 34 })),
          ...[1, 2, 3, 4].map((i) => ({ text: `右の段の${i}行目の文です。`, x: 520, y: 120 + i * 34 })),
        ],
      },
    ]),
  /** A4 縦の論文風。細かい字 */
  portrait: () =>
    makePdf(
      [1, 2].map((n) => ({
        width: 595,
        height: 842,
        items: [
          { text: `縦長の${n}ページの題`, x: 60, y: 60, size: 20 },
          ...Array.from({ length: 30 }, (_, i) => ({ text: `縦長の${n}ページの本文の${i + 1}行目です。小さな字で書いてあります。`, x: 60, y: 110 + i * 20, size: 11 })),
        ],
      })),
    ),
  /** 文字データのないスキャン（ページ全体が 1 枚の画像） */
  scan: () => makePdf([1, 2, 3].map(() => ({ items: [{ image: [0, 0, 960, 540] as [number, number, number, number] }] }))),
  /** 右側に貼られた画像のあるページ */
  withImage: () =>
    makePdf([
      { items: [{ text: '画像のあるページの見出し', x: 60, y: 40, size: 36 }, { text: '画像の左の説明の文です。', x: 60, y: 160 }, { image: [540, 140, 360, 260] }, { text: 'ページの一番下の文です。', x: 60, y: 460 }] },
      slide('画', 2),
    ]),
  /** 式と記号の行 */
  math: () =>
    makePdf([{ items: [{ text: '平均の求め方', x: 60, y: 40, size: 36 }, { text: '・(10 + 15 + 35) / 3 = 20', x: 60, y: 160 }, { text: '・式のない行です。', x: 60, y: 240 }] }]),
  empty: () => makePdf([{ items: [] }, slide('空', 2)]),
  broken: () => Buffer.concat([slides('壊', 3).subarray(0, 900), Buffer.from('ここで切れている')]),
  notPdf: () => Buffer.from('これは PDF ではありません'),
  zero: () => Buffer.alloc(0),
}

export const sample = (name: 'sample' | 'figures' | 'nonembedded-font') => readFileSync(new URL(`../../samples/${name}.pdf`, import.meta.url))
