/**
 * samples/private の講義資料（著作物）の文が、git に入っているファイルに写っていないかを調べる（scripts/security-check.sh から呼ぶ）。
 * 出すのは場所と長さだけ。資料の文も、ファイルの名前も出さない。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

/** これ以上続けて同じなら知らせる（文字数）。短い用語が偶然重なる分は出さない */
const MIN = 14
/** そのうち、日本語がこれより少ないもの（プログラムの決まり文句など）は出さない */
const MIN_JAPANESE = 10

const DIR = 'samples/private'
const pdfs = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.toLowerCase().endsWith('.pdf')) : []
if (pdfs.length === 0) {
  console.log(`(${DIR} に PDF がないので、調べていません)`)
  process.exit(0)
}

const plain = (s) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
const known = new Set()
for (const name of pdfs) {
  const doc = await getDocument({
    data: new Uint8Array(readFileSync(`${DIR}/${name}`)),
    verbosity: 0,
    cMapUrl: 'node_modules/pdfjs-dist/cmaps/',
    cMapPacked: true,
  }).promise
  for (let n = 1; n <= doc.numPages; n++) {
    const { items } = await (await doc.getPage(n)).getTextContent()
    const text = plain(items.map((i) => i.str ?? '').join(''))
    for (let i = 0; i + MIN <= text.length; i++) known.add(text.slice(i, i + MIN))
  }
}

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter((f) => /\.(?:tsx?|m?js|md|html|css|sh|py|jsonc?)$/.test(f) && f !== 'package-lock.json' && existsSync(f))
let found = 0
for (const file of files) {
  for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
    const text = plain(line)
    let best = ''
    for (let from = 0; from + MIN <= text.length; from++) {
      let to = from
      while (to + MIN <= text.length && known.has(text.slice(to, to + MIN))) to++
      if (to === from) continue
      const same = text.slice(from, to + MIN - 1)
      if (same.length > best.length && (same.match(/[ぁ-んァ-ヶー一-龠]/g) ?? []).length >= MIN_JAPANESE) best = same
      from = to
    }
    if (best) {
      found++
      console.log(`  ${file}:${i + 1}  ${best.length}文字`)
    }
  }
}
console.log(found === 0 ? `なし（PDF ${pdfs.length} 個と見比べた）` : `${found} か所。自分で作った文に差し替える`)
