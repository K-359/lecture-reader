import { findGists, type GistItem } from './api'
import { capturePage } from './capture'
import { looksLikeCode } from './codeSpeech'
import { rememberGists, savedGists } from './library'
import { showMarked, toDollars } from './mathText'
import { pageFigures } from './pageFigures'
import { pageMath } from './pageMath'
import type { PDFPageProxy } from './pdf'
import { bounds, pageContent, textOf } from './readingOrder'
import type { TextHit } from './textLayer'

/**
 * 順に読むとき、式と長いコードを、記号の代わりに意味で読むための文。
 * 記号を 1 つずつ読むと、正しくても「何の話か」が耳では分からない。記号どおりの読みは、その式を押したときに読む。
 * 1 ページにつき 1 回だけ AI に聞き、端末に覚える。聞けなかったときは、記号どおりに読む。
 */

/** 閉じるかっこだけの行を除いて、これだけの行があるコードは、何をするコードかを言う。1 行だけでも、これより長ければ同じ（文字の数） */
const CODE_LINES = 2
const CODE_CHARS = 36
/** これより短い式は、記号どおりに読んでも分かる（画面に出す文字の数） */
const SHORT_FORMULA = 14

function isCode(hit: TextHit): boolean {
  if (hit.formula || hit.lines.filter(looksLikeCode).length < hit.lines.length * 0.6) return false
  const words = hit.lines.filter((l) => /[\p{L}\p{N}]/u.test(l)).length
  return words >= CODE_LINES || hit.lines.join('').length >= CODE_CHARS
}

/** 記号どおりに読むと、耳では分かりにくい式か */
function isHard(marked: string): boolean {
  const latex = [...toDollars(marked).matchAll(/\$([^$]*)\$/g)].map((m) => m[1])
  const all = latex.join(' ')
  // 数だけの計算（「0.15 = 0.3 × 0.5」）は、そのまま読んでも分かる。意味で読ませると、どの場所の計算かを決めつけて間違えることがある
  if (all && !/[|\u3040-\u30ff\u3400-\u9fff]/.test(marked.replace(/\s/g, '')) && !/[A-Za-z]/.test(all.replace(/\\(?:times|cdot|div|left|right|approx|quad|,)(?![A-Za-z])/g, ''))) return false
  if (/\\(?:frac|dfrac|sum|prod|int|sqrt|begin|arg|max|min|partial|to|rightarrow|leftarrow|gets|Rightarrow|Leftrightarrow|iff|implies|in|le|leq|ge|geq|mid|xrightarrow)(?![a-zA-Z])|[|‖→⇒<>]/.test(all)) return true
  if (/^\s*\$\s*=/.test(toDollars(marked)) || (all.match(/=/g)?.length ?? 0) >= 2) return true
  // 転置・逆行列・代入（「n := n + 1」）は、短くても記号の名前では意味が伝わらない
  if (/\^\s*(?:\{\s*)?(?:-\s*1|\\top|\\intercal|(?:\\(?:mathrm|mathsf|text)\s*\{\s*)?[tT](?![a-zA-Z]))|:=/.test(all)) return true
  // 文の中の矢印や不等号（「A → B」）も、意味で読む
  if (/[→⇒➡<>≤≥≦≧]/.test(marked)) return true
  return latex.reduce((n, s) => n + showMarked(`\ue100${s}\ue101`).replace(/\s/g, '').length, 0) > SHORT_FORMULA
}

/** 矢印や不等号でつないだ文（「到着 → 待つ」）。矢印は、場合・理由・順番のどれにも使われるので、前後を見て言葉に直してもらう */
const hasArrow = (hit: TextHit) => !hit.formula && !hit.garbled && /\S\s*[→⇒➡]|\S\s*[<>＜＞≤≥≦≧≠]\s*\S/.test(hit.text) && !hit.lines.some(looksLikeCode)

/** 意味で読むものか */
export const wantsGist = (hit: TextHit) => (hit.formula ? isHard(hit.formula.text) : isCode(hit) || hasArrow(hit))

const keyOf = (hit: TextHit) => hit.formula?.text ?? hit.lines.join('\n')

/**
 * 何行かの式や見出しが 1 つになった書き起こしを、別々に聞く分に分ける。まとめて聞くと、AI が 1 本目だけを説明して、残りの式や見出しを落とす。
 * 文の途中で折り返した行と、「=」で前から続く行は分けない
 */
export function piecesOf(marked: string): string[] {
  const out: string[] = []
  // 句点のあとでも分ける（何文もまとめて聞くと、途中の文が抜ける）。式の中では分けない
  const lines = marked.split(/\n+|(?<=[。．]|[\u3040-\u309f]\.\s)(?![^\ue100]*\ue101)(?![)）」』])/)
  for (const line of lines.map((s) => s.trim()).filter(Boolean)) {
    const prev = out.at(-1)
    const alone = (s: string) => /^\ue100[^\ue100\ue101]*\ue101[。．.]?$/.test(s)
    const apart = prev !== undefined && !/^\ue100\s*=/.test(line) && (/[。．.:：？?]$/.test(prev) || (alone(line) && !/[はがをにのでと、，,]$/.test(prev)) || (alone(prev) && /^(?:\ue100|[\u4e00-\u9fff\u30a0-\u30ff\d(（①-⑳])/.test(line)))
    if (prev === undefined || apart) out.push(line)
    else out[out.length - 1] = `${prev}\n${line}`
  }
  return out
}

const sentence = (s: string) => (/[。．.！!？?:：、，,]\s*$/.test(s) ? s : `${s}。`)

const memory = new WeakMap<PDFPageProxy, Promise<Record<string, string>>>()

/** 聞けなかったとき、次に聞き直すまでの時間 */
const RETRY_MS = 10_000

export function pageGists(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<Record<string, string>> {
  let p = memory.get(page)
  if (!p) {
    p = load(page, docId, pageNumber).catch((e: unknown) => {
      console.warn('式の説明を取れませんでした', e)
      // 失敗が続いているときに、まとまりごとに何度も聞き直さないよう、少し間を置く
      setTimeout(() => memory.delete(page), RETRY_MS)
      return {}
    })
    memory.set(page, p)
  }
  return p
}

async function load(page: PDFPageProxy, docId: string | null, pageNumber: number): Promise<Record<string, string>> {
  const saved = docId ? await savedGists(docId, pageNumber) : null
  if (saved) return saved
  // 図の範囲と読む順も分かってから聞く。順に読むときと同じまとまりで聞かないと、文の一部だけを説明したり、
  // 言い終えた行をもう一度読んだりする（まとまりの分け方は、読む順の答えで変わる）
  const [info, math] = await Promise.all([pageFigures(page, docId, pageNumber), pageMath(page, docId, pageNumber)])
  const { items } = await pageContent(page, info, math)
  const hits = items.flatMap((it) => (it.type === 'text' && wantsGist(it) ? [it] : []))
  if (hits.length === 0) return {}
  const unit = (v: number) => Math.min(1, Math.max(0, v))
  /** 聞く分。式の入っていない行（見出しなど）と、「k = 3 とする。」のような短い式だけの文は、聞かずにそのまま読む */
  const parts = hits.flatMap((hit) => (hit.formula ? piecesOf(hit.formula.text) : [keyOf(hit)]).map((text, _, all) => ({ hit, text, ask: !hit.formula || (text.includes('\ue100') && (all.length === 1 || isHard(text) || !all.some(isHard))) })))
  const asked = parts.filter((p) => p.ask).slice(0, 40)
  if (asked.length === 0) return {}
  const pageText = textOf(items)
  const says = await findGists(
    await capturePage(page),
    asked.map(({ hit, text }): GistItem => {
      const b = bounds(hit.boxes)
      return { kind: hit.formula ? 'formula' : isCode(hit) ? 'code' : 'text', text: toDollars(text), left: unit(b.left), top: unit(b.top), right: unit(b.right), bottom: unit(b.bottom) }
    }),
    pageText,
  )
  const sayOf = (p: (typeof parts)[number]) => {
    const say = says[asked.indexOf(p)]
    return say && (isCode(p.hit) || (isFaithful(say, `${p.text} ${pageText}`) && keepsWords(say, p.text))) ? say : ''
  }
  const gists: Record<string, string> = {}
  for (const hit of hits) {
    const own = parts.filter((p) => p.hit === hit)
    const told = own.map(sayOf)
    // 説明できなかった分は、元の式のまま読む
    if (told.some(Boolean)) gists[keyOf(hit)] = own.length === 1 ? told[0] : own.map((p, i) => sentence(told[i] || p.text)).join('')
  }
  if (docId && info.reading && Object.keys(gists).length > 0) void rememberGists(docId, pageNumber, gists)
  return gists
}

/** 数えた数（「5行2列」「3つ」など）。元の式には書かれていない */
const COUNTED = /\d+(?=\s*(?:行|列|つ|個|番|段|回|通り|次元|種類|本|乗|分の|文字|人|とも))/g

/** 説明 say に、元の式にもページにもない数が出てこないか（コードは、動かした結果の数を言うことがあるので見ない）。出てくれば、AI の作り話かもしれないので使わない */
export function isFaithful(say: string, source: string): boolean {
  const numbers = (s: string) => s.replace(/(?<=\d),(?=\d{3})/g, '').match(/\d+(?:\.\d+)?/g) ?? []
  const known = [...new Set(numbers(source))]
  // 「q_3」の添え字は記号の一部。「28.333…」を「約28.33」と丸めたものは同じ数とみなす
  const said = numbers(toDollars(say).replace(/_\{?\d+\}?/g, '').replace(COUNTED, ''))
  return said.every((n) => Number(n) <= 2 || known.some((k) => k === n || (n.includes('.') && k.startsWith(n))))
}

/** 式と文がつながったものの説明 say に、文の側の言葉が残っているか。式だけを説明して、定義や結びの文を落とすことがある */
export function keepsWords(say: string, marked: string): boolean {
  const words = marked.replace(/\ue100[^\ue101]*\ue101/g, ' ').match(/[\u4e00-\u9fff々]{2,}|[ァ-ヴー]{3,}/g) ?? []
  if (words.length < 3) return true
  const kept = words.filter((w) => say.includes(w) || (w.length >= 4 && say.includes(w.slice(0, 2)) && say.includes(w.slice(-2))))
  return kept.length / words.length >= 0.35
}

/** このまとまりを意味で読む文を、待てる時間だけ待つ。意味で読まないもの・間に合わないときは空文字 */
export async function gistFor(page: PDFPageProxy, docId: string | null, pageNumber: number, hit: TextHit, waitMs: number): Promise<string> {
  if (!wantsGist(hit)) return ''
  const gists = await Promise.race([
    pageGists(page, docId, pageNumber),
    new Promise<Record<string, string>>((resolve) => setTimeout(() => resolve({}), waitMs)),
  ])
  // 前の行の途中までの説明を使うと、残りの行が抜けたり、2 回読んだりする。同じまとまりの説明だけを使う
  return gists[keyOf(hit)] ?? ''
}

const KANA_KANJI = /[\u3040-\u30ff\u3400-\u9fff]/g

/**
 * すぐ前に意味で読んだ文 said が、次のまとまり hit の中身まで話し終えているか。説明の AI が、次の行の話まで続けてしまうことがある。
 * 言葉がほぼ全部入っていて、数字と英字も全部入っているときだけ（少しでも違えば、もう一度読む）
 */
export function isSaid(said: string, hit: TextHit): boolean {
  if (!said || hit.formula || hit.garbled || hit.math || hit.lines.some(looksLikeCode)) return false
  const text = hit.lines.join('')
  const own = (text.match(KANA_KANJI) ?? []).join('')
  if (own.length < 10) return false
  const all = (said.match(KANA_KANJI) ?? []).join('')
  let found = 0
  for (let i = 0; i + 2 <= own.length; i++) if (all.includes(own.slice(i, i + 2))) found++
  const words = text.match(/[A-Za-z]+|\d+(?:\.\d+)?/g) ?? []
  return found / (own.length - 1) >= 0.85 && words.every((w) => said.toLowerCase().includes(w.toLowerCase()))
}
