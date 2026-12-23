/**
 * 音声合成が読み飛ばしたり変に読んだりしやすい記号を、読み方に置き換える。
 * 画面には元の文字をそのまま出し、読み上げるときだけこれを通す。
 * （VLM の結果はすでに読み方に直っているので、通しても変わらない）
 * プログラムのコードの行は、記号を省略せずに名前で読む（codeSpeech.ts）。
 */
import { codeLineToSpeech, letterName, looksLikeCode } from './codeSpeech'
import { greekName, hasMath, speakMarked } from './mathText'
import { speakSuperscripts, SUPERSCRIPT_CHARS } from './superscript'

const SUBSCRIPT = '₀₁₂₃₄₅₆₇₈₉'
/** 決まった置き換えでは読みにくい記号（式・不等号・矢印・指数など） */
const HARD = new RegExp(`[=<>≦≧≤≥≠±×÷√∑Σ∫∞^→←⇒⇔➡₀₁₂₃₄₅₆₇₈₉${SUPERSCRIPT_CHARS}]|\\d\\s*[/*]\\s*\\d|\\d\\s*[+-]\\s*\\d`)

const SYMBOLS: [RegExp, string][] = [
  [/≠/g, ' ノットイコール '],
  [/[≦≤]/g, ' 以下 '],
  [/[≧≥]/g, ' 以上 '],
  [/≈/g, ' ニアリーイコール '],
  [/=/g, ' イコール '],
  [/±/g, ' プラスマイナス '],
  [/−/g, ' マイナス '], // 数式のマイナス記号（ハイフンではない）
  [/×/g, ' かける '],
  [/÷/g, ' 割る '],
  [/[→⇒➡]\ufe0f?/g, ' から '],
  [/⚠\ufe0f?(?=\s*(?:注意|警告))/g, ' '],
  [/⚠\ufe0f?/g, ' 注意、'],
  [/[∑Σ]/g, ' シグマ '],
  [/√/g, ' ルート '],
  [/∞/g, ' 無限大 '],
  [/∫/g, ' インテグラル '],
  [/∈/g, ' 属する '],
  [/[<＜]/g, ' 小なり '],
  [/[>＞]/g, ' 大なり '],
]

/** 丸数字の並び（①〜⑳、❶〜❿、➀〜➉、➊〜➓）の、1 番目の文字と、いくつ続くか */
const CIRCLED: [string, number][] = [['①', 20], ['❶', 10], ['➀', 10], ['➊', 10]]
/** ① → 1、❶ → 1 */
const circled = (c: string) => {
  const at = (first: string) => c.charCodeAt(0) - first.charCodeAt(0)
  const [first] = CIRCLED.find(([f, count]) => at(f) >= 0 && at(f) < count)!
  return at(first) + 1
}

export function toSpeakable(text: string): string {
  // AI が書き起こした式は、決まった読み方に直す（行ごとに見ると、式がコードに見えることがあるので先に分ける）
  if (hasMath(text)) return text.split('\n').map((line) => speakMarked(line, proseToSpeakable)).join('。').replace(/\s+/g, ' ').replace(/、[、\s]*、/g, '、').replace(/[、\s]*。[、。\s]*/g, '。').trim()
  return text
    .split('\n')
    .map((line) => (looksLikeCode(line) ? codeLineToSpeech(line, proseToSpeakable) : proseToSpeakable(line)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function proseToSpeakable(text: string): string {
  // 「===見出し===」「-----」のような、同じ記号を3つ以上並べた飾りは読まない
  let out = text.replace(/([=\-~*＝ー－])\1{2,}/g, ' ')
  out = out.replace(/[₀-₉]/g, (c) => String(SUBSCRIPT.indexOf(c)))
  out = speakSuperscripts(out, letterName)
  // 行の頭の丸数字は項目の番号。「③3つの値」が「33つの値」と聞こえないよう、間を空けて読む
  out = out.replace(/^\s*[①-⑳❶-❿➀-➓]\s*/, (m) => `${circled(m.trim())}、`).replace(/[①-⑳❶-❿➀-➓]/g, (c) => ` ${circled(c)} `)
  // 見出しの番号の「導入−1」は引き算ではない。「-2」「(-1.5」は負の数
  out = out.replace(/(?<=[\u3040-\u30ff\u3400-\u9fff])−(?=\d+$)/, ' ').replace(/(?<![A-Za-z0-9\u3040-\u30ff\u3400-\u9fff)\]-])-(?=\d)/g, 'マイナス ')
  // ŷ・w̄ のように、上に印の付いた字
  out = out.normalize('NFD').replace(/([A-Za-z])\u0302/g, (_, c: string) => `${letterName(c)}ハット`).normalize('NFC').replace(/∂/g, 'デル ')
  // 確率の「P(晴|雨)」の縦棒。そのままでは声に出ず、「P(晴雨)」に聞こえる
  out = out.replace(/\(([^()|]{1,12})\|([^()|]{1,12})\)/g, ' かっこ $1 縦棒 $2 とじ ')
  // 式の外に 1 字だけ出てくるギリシャ文字（「ρは学習係数」など）。続けて書いた語はそのまま
  out = out.replace(/(?<![Α-Ωα-ω])[Α-Ωα-ω](?![Α-Ωα-ω])/g, (c) => (c === 'Σ' ? c : (greekName(c) ?? c)))
  for (const [re, word] of SYMBOLS) out = out.replace(re, word)
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * 決まった置き換えでは読みにくい行か（式・不等号・矢印・飾りの記号などを含む）。こうした行は、ページの画像を見せて
 * AI に書き起こしてもらう（pageMath.ts）。プログラムのコードの行は、記号まで名前で読むのでここには入れない
 */
export function needsAiReading(line: string): boolean {
  if (looksLikeCode(line)) return false
  return HARD.test(line)
}
