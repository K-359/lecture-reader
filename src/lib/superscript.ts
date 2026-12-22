/**
 * 指数（右上の小さい字）の扱い。
 * PDF では「n²」のように上付きの文字で入っていることも、小さい字の「2」を少し上に置いてあるだけのこともある。
 * どちらも上付きの文字（²）にそろえておき、画面にはそのまま出し、読むときは「の2乗」に直す。
 * ふつうの数字にしてしまうと「n2」「210」と読まれ、耳だけでは間違いに気づけない。
 */

const PLAIN = '0123456789+-−()abcdefghijklmnoprstuvwxyz'
const RAISED = [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ']
const TO_RAISED = new Map([...PLAIN].map((c, i) => [c, RAISED[i]]))
const TO_PLAIN = new Map([...PLAIN].map((c, i) => [RAISED[i], c]).reverse() as [string, string][])

/** 上付きの文字（正規表現の [ ] の中に入れて使う） */
export const SUPERSCRIPT_CHARS = RAISED.join('')
const RAISED_RUN = new RegExp(`[${SUPERSCRIPT_CHARS}]+`, 'g')

/** 上付きの文字と丸数字（①）は残したまま、ほかの文字を NFKC でそろえる（丸数字をふつうの数字にすると、項目の区切りが分からなくなる） */
export function normalizeKeepingMarks(s: string): string {
  return s
    .split(/([⁰¹²³⁴-⁹⁺⁻⁽⁾ⁿⁱ①-⑳]+)/)
    .map((part, i) => (i % 2 ? part : part.normalize('NFKC')))
    .join('')
}

/** 指数を付けられる文字（英数字・ギリシャ文字・閉じかっこ） */
const BASE = /[A-Za-z0-9)\]）］α-ωΑ-Ω]$/
/** log²n や sin²θ のように、長い名前でも指数を付けるもの */
const FUNCTIONS = /(?:log|sin|cos|tan|exp)$/i

/**
 * 小さく右上に置かれた字 raised が、base（すぐ左までの文字）の指数なら、上付きの文字にして返す。
 * 「1st」「用語1」「UNIX1」（脚注の番号）のように指数ではなさそうなものは null
 */
export function asExponent(base: string, raised: string): string | null {
  const s = raised.replace(/\s/g, '')
  if (!BASE.test(base) || !/^[0-9a-z+\-−()]{1,8}$/.test(s) || !/[0-9a-z]/.test(s) || /[a-z]{2}/.test(s)) return null
  if (/[A-Za-z]{3}$/.test(base) && !FUNCTIONS.test(base)) return null
  const out = [...s].map((c) => TO_RAISED.get(c))
  return out.every((c) => c !== undefined) ? out.join('') : null
}

const toPlain = (run: string) => [...run].map((c) => TO_PLAIN.get(c) ?? c).join('')

/** 指数1つの読み方（²→「の2乗」、⁻¹→「のマイナス 1乗」）。letter: 英字1文字の読み方 */
export function speakExponent(run: string, letter: (c: string) => string): string {
  const said = toPlain(run)
    .replace(/[a-z]/g, letter)
    .replace(/\+/g, ' プラス ')
    .replace(/[-−]/g, ' マイナス ')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return `の${said}乗`
}

/** 文の中の上付きの文字を、読み方に直す */
export function speakSuperscripts(text: string, letter: (c: string) => string): string {
  return text.replace(RAISED_RUN, (run, at: number) => {
    // 「用語¹」のような脚注の番号は、番号だけ読む（²・³・ⁿ は「半径²」のように日本語にも付くので、指数として読む）
    if (!BASE.test(text.slice(0, at).trimEnd()) && !/^[²³ⁿ]$/.test(run)) return ` ${toPlain(run)} `
    return speakExponent(run, letter)
  })
}

/** 化けた文字かどうかを調べる前に、上付きの文字をふつうの文字に戻す */
export const withoutSuperscripts = (s: string) => s.replace(RAISED_RUN, (run) => run.normalize('NFKC'))
