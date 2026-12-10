import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'

/**
 * 文字データが化けている PDF を、埋め込まれたフォントから直す。
 *
 * PowerPoint などで作った PDF には、文字の対応表（ToUnicode）が壊れていて、
 * 「本」の代わりにフォントの中の字形の番号（「ᮏ」= 7055 番など）が入っているものがある。
 * ところが PDF に埋め込まれたフォント自体には、「文字 → 字形の番号」の正しい表（cmap）が残っていることが多い。
 * これを逆に引いて正しい ToUnicode を作り、差し替えた PDF を、文字を取り出すためだけに開き直す。
 * 画面に描く PDF はそのまま使う。
 *
 * 文字化けを見つけたページでだけ呼ばれる（化けていない PDF では pdf-lib も読み込まない）。
 * ToUnicode がフォントの表とほぼ合っている（壊れていない）フォントには手を付けない。
 */

/** ToUnicode とフォントの表の一致がこれより少なければ、ToUnicode が壊れているとみなす */
const AGREE_MIN = 0.5

// ---------- フォント（TrueType）の cmap を読む ----------

/** 字形の番号 → 文字。同じ字形に複数の文字があるときは、番号の小さい文字（ふつうの漢字など）を使う */
function glyphToChar(font: Uint8Array): Map<number, string> {
  const v = new DataView(font.buffer, font.byteOffset, font.byteLength)
  const map = new Map<number, string>()
  // フォント集（ttcf）や CFF の OpenType は扱わない
  if (font.byteLength < 12 || v.getUint32(0) !== 0x00010000) return map
  const numTables = v.getUint16(4)
  let cmap = -1
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16
    if (String.fromCharCode(font[rec], font[rec + 1], font[rec + 2], font[rec + 3]) === 'cmap') cmap = v.getUint32(rec + 8)
  }
  if (cmap < 0) return map

  // Unicode の表を探す。補助漢字まで入る形式 12 を優先し、なければ形式 4
  const subtables: { fmt: number; at: number }[] = []
  for (let i = 0; i < v.getUint16(cmap + 2); i++) {
    const rec = cmap + 4 + i * 8
    const platform = v.getUint16(rec)
    const encoding = v.getUint16(rec + 2)
    const at = cmap + v.getUint32(rec + 4)
    if (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) subtables.push({ fmt: v.getUint16(at), at })
  }
  const pairs: [number, number][] = []
  const t12 = subtables.find((t) => t.fmt === 12)
  const t4 = subtables.find((t) => t.fmt === 4)
  if (t12) {
    const n = v.getUint32(t12.at + 12)
    for (let i = 0; i < n; i++) {
      const g = t12.at + 16 + i * 12
      const start = v.getUint32(g)
      const end = v.getUint32(g + 4)
      const glyph = v.getUint32(g + 8)
      for (let c = start; c <= end && c - start < 0x10000; c++) pairs.push([c, glyph + c - start])
    }
  } else if (t4) {
    const segCount = v.getUint16(t4.at + 6) / 2
    const ends = t4.at + 14
    const starts = ends + segCount * 2 + 2
    const deltas = starts + segCount * 2
    const rangeOffsets = deltas + segCount * 2
    for (let s = 0; s < segCount; s++) {
      const start = v.getUint16(starts + s * 2)
      const end = v.getUint16(ends + s * 2)
      const delta = v.getInt16(deltas + s * 2)
      const ro = v.getUint16(rangeOffsets + s * 2)
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let glyph: number
        if (ro === 0) glyph = (c + delta) & 0xffff
        else {
          const at = rangeOffsets + s * 2 + ro + (c - start) * 2
          if (at + 2 > font.byteLength) continue
          glyph = v.getUint16(at)
          if (glyph !== 0) glyph = (glyph + delta) & 0xffff
        }
        if (glyph !== 0) pairs.push([c, glyph])
      }
    }
  }
  pairs.sort((a, b) => a[0] - b[0])
  for (const [c, glyph] of pairs) if (!map.has(glyph)) map.set(glyph, String.fromCodePoint(c))
  return map
}

// ---------- ToUnicode（CMap）を読む・書く ----------

const hexToString = (hex: string) => {
  const units: number[] = []
  for (let i = 0; i + 4 <= hex.length; i += 4) units.push(parseInt(hex.slice(i, i + 4), 16))
  if (hex.length === 2) units.push(parseInt(hex, 16))
  return String.fromCharCode(...units)
}

function parseToUnicode(text: string): Map<number, string> {
  const map = new Map<number, string>()
  for (const [, body] of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, src, dst] of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(parseInt(src, 16), hexToString(dst))
  }
  for (const [, body] of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, lo, hi, dst, list] of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]*)>|\[([^\]]*)\])/g)) {
      const from = parseInt(lo, 16)
      const to = parseInt(hi, 16)
      if (to - from > 0xffff) continue
      if (list !== undefined) {
        const items = [...list.matchAll(/<([0-9a-fA-F]*)>/g)].map((m) => hexToString(m[1]))
        items.forEach((s, i) => from + i <= to && map.set(from + i, s))
      } else {
        const base = hexToString(dst)
        for (let c = from; c <= to; c++) {
          const off = c - from
          map.set(c, base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + off))
        }
      }
    }
  }
  return map
}

const toHex = (n: number, digits: number) => n.toString(16).toUpperCase().padStart(digits, '0')
const stringToHex = (s: string) => Array.from({ length: s.length }, (_, i) => toHex(s.charCodeAt(i), 4)).join('')

function writeToUnicode(map: Map<number, string>): string {
  const entries = [...map].sort((a, b) => a[0] - b[0])
  const blocks: string[] = []
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100)
    blocks.push(`${chunk.length} beginbfchar\n${chunk.map(([c, s]) => `<${toHex(c, 4)}> <${stringToHex(s)}>`).join('\n')}\nendbfchar`)
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n')
}

// ---------- PDF のフォントを直す ----------

/** 直した PDF のデータ。直すフォントがなかったときや、読めなかったときは null */
async function repairBytes(data: Uint8Array): Promise<Uint8Array | null> {
  const { PDFDocument, PDFDict, PDFName, PDFArray, PDFRawStream, decodePDFRawStream } = await import('pdf-lib')
  const pdf = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false })
  const name = (s: string) => PDFName.of(s)
  const decode = (obj: unknown) => (obj instanceof PDFRawStream ? decodePDFRawStream(obj).decode() : null)
  let fixed = 0

  for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(name('Subtype')) !== name('Type0')) continue
    // 文字コード = 字形の番号 になっているフォント（Identity-H/V で、CIDToGIDMap が Identity）だけ直せる
    const encoding = obj.get(name('Encoding'))
    if (encoding !== name('Identity-H') && encoding !== name('Identity-V')) continue
    try {
      const descendants = obj.lookupMaybe(name('DescendantFonts'), PDFArray)
      const cid = descendants?.lookupMaybe(0, PDFDict)
      if (!cid || cid.get(name('Subtype')) !== name('CIDFontType2')) continue
      const gidMap = cid.get(name('CIDToGIDMap'))
      if (gidMap && gidMap !== name('Identity')) continue
      const fontFile = decode(cid.lookupMaybe(name('FontDescriptor'), PDFDict)?.lookup(name('FontFile2')))
      if (!fontFile) continue
      const fromFont = glyphToChar(fontFile)
      if (fromFont.size === 0) continue

      const oldBytes = decode(obj.lookup(name('ToUnicode')))
      const old = oldBytes ? parseToUnicode(new TextDecoder('latin1').decode(oldBytes)) : new Map<number, string>()
      let agree = 0
      for (const [glyph, ch] of fromFont) if (old.get(glyph)?.normalize('NFKC') === ch.normalize('NFKC')) agree++
      if (agree / fromFont.size >= AGREE_MIN) continue

      // 壊れていた。フォントの表を正として、フォントの表にない字形だけ元の対応を残す
      const merged = new Map(old)
      for (const [glyph, ch] of fromFont) merged.set(glyph, ch)
      obj.set(name('ToUnicode'), pdf.context.register(pdf.context.flateStream(writeToUnicode(merged))))
      fixed++
    } catch {
      // このフォントは直せない。ほかのフォントは続けて直す
    }
  }
  if (fixed === 0) return null
  return pdf.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false })
}

// ---------- 開いている PDF と結びつける ----------

const docOfPage = new WeakMap<PDFPageProxy, PDFDocumentProxy>()
const repaired = new WeakMap<PDFDocumentProxy, Promise<PDFDocumentProxy | null>>()
/** 直した PDF は1つだけ持っておく（別の PDF を開いたら、前のものは閉じる） */
let current: PDFDocumentProxy | null = null

/** 開いた PDF のページを覚えておく（pdf.ts の getPage から呼ぶ） */
export function rememberPageDoc(page: PDFPageProxy, doc: PDFDocumentProxy) {
  docOfPage.set(page, doc)
}

/**
 * 文字の対応表を直した PDF の、同じページ。直せない・直す必要がないときは null。
 * open には、直したデータを pdf.js で開く関数を渡す（pdf.ts と同じ設定で開くため）
 */
export async function repairedPage(
  page: PDFPageProxy,
  open: (data: Uint8Array) => Promise<PDFDocumentProxy>,
): Promise<PDFPageProxy | null> {
  const doc = docOfPage.get(page)
  if (!doc) return null
  let p = repaired.get(doc)
  if (!p) {
    p = (async () => {
      const data = await repairBytes(await doc.getData())
      if (!data) return null
      const fixed = await open(data)
      void current?.loadingTask.destroy()
      current = fixed
      return fixed
    })().catch((e: unknown) => {
      console.warn('文字の対応表を直せませんでした', e)
      return null
    })
    repaired.set(doc, p)
  }
  const fixed = await p
  return fixed ? fixed.getPage(page.pageNumber) : null
}
