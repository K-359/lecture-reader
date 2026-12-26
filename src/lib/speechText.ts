/**
 * 音声合成が読み飛ばしたり変に読んだりしやすい記号を、読み方に置き換える。
 * 画面には元の文字をそのまま出し、読み上げるときだけこれを通す。
 * （VLM の結果はすでに読み方に直っているので、通しても変わらない）
 * プログラムのコードの行は、記号を省略せずに名前で読む（codeSpeech.ts）。
 */
import { codeLineToSpeech, identifier, letterName, looksLikeCode, stringBody, symbolName } from './codeSpeech'
import { greekName, hasMath, mapMath, markBareMath, speakMarked } from './mathText'
import { speakSuperscripts, SUPERSCRIPT_CHARS } from './superscript'

const SUBSCRIPT = '₀₁₂₃₄₅₆₇₈₉'
/** 決まった置き換えでは読みにくい記号（式・不等号・矢印・指数など） */
const HARD = new RegExp(`[=<>≦≧≤≥≠±×÷√∑Σ∫∞^→←⇒⇔➡₀₁₂₃₄₅₆₇₈₉${SUPERSCRIPT_CHARS}]|\\d\\s*[/*]\\s*\\d|\\d\\s*[+-]\\s*\\d`)

const SYMBOLS: [RegExp, string][] = [
  [/≠/g, ' ノットイコール '],
  [/[≦≤]/g, ' 小なりイコール '],
  [/[≧≥]/g, ' 大なりイコール '],
  [/≈/g, ' ニアリーイコール '],
  [/=/g, ' イコール '],
  [/±/g, ' プラスマイナス '],
  [/−/g, ' マイナス '], // 数式のマイナス記号（ハイフンではない）
  [/×/g, ' かける '],
  [/÷/g, ' 割る '],
  [/⚠\ufe0f?(?=\s*(?:注意|警告))/g, ' '],
  [/⚠\ufe0f?/g, ' 注意、'],
  // 小文字の σ と聞き分けられるように
  [/Σ/g, ' 大文字のシグマ '],
  [/∑/g, ' 総和 '],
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
  const marked = hasMath(text)
  return speakDates(text)
    .split('\n')
    .map((line) => (!hasMath(line) && looksLikeCode(line) ? codeLineToSpeech(line, proseToSpeakable) : proseToSpeakable(line)))
    .join(marked ? '。' : ' ')
    .replace(/、[、\s]*、/g, '、')
    .replace(/[、\s]*。[、。\s]*/g, '。')
    .replace(/\s+/g, ' ')
    // 「大文字の X」と書いてある所に、大文字と小文字を聞き分ける言葉がもう一度付いたもの
    .replace(/大文字の\s*(?=大文字の)/g, '')
    .replace(/^[、。\s]+/, '')
    .trim()
}

/** 式の部分は式として読み（$ の付いていない短い式も含む）、残りの記号を読み方に直す */
const proseToSpeakable = (line: string): string => speakMarked(markBareMath(speakTokens(line)), speakPlain)

/** 式を 1 字に置き換えたもの（mathText.ts）も、日本語の字と同じに扱う */
const JA = '\\ue200-\\ue5ff\\u3005-\\u3007\\u3040-\\u30ff\\u3400-\\u9fff'
const re = (source: string, flags = 'g') => new RegExp(source.replaceAll('JA', JA), flags)

/** 句読点・矢印・山かっこなど、前後を見ないと読み方の決まらない記号 */
const PUNCTUATION: [RegExp, string][] = [
  // 「Tip → …」のような見出し語のあとと、行の頭の矢印は、間だけ空ける。
  // ほかの矢印は、場合・理由・順番・行き先のどれにも使われるので、意味を決めつけずに「矢印」と言う
  [/^\s*[→⇒➡]\ufe0f?\s*/g, ''],
  [re('^(\\s*(?:[A-Za-z]{2,10}|注意|警告|補足|参考|ヒント|例))\\s*[→⇒➡]\\ufe0f?\\s*'), '$1、'],
  [/\s*[→⇒➡]\ufe0f?\s*/g, '、矢印、'],
  // 言葉で書いた条件付き確率（「Pr(雨|曇)」）。「曇のときの雨の確率」
  [/(?<![A-Za-z])Pr?\(\s*([\u3040-\u30ff\u3400-\u9fff]{1,10})\s*[|｜]\s*([\u3040-\u30ff\u3400-\u9fff]{1,10})\s*\)/g, '$2のときの$1の確率'],
  // 比べる記号ではない山かっこ
  [/<([^<>\s=]{1,24})>/g, ' $1 '],
  // 「,」「.」を句読点に使った日本語の文。数の中のもの（1,300・0.5）と、ファイル名はそのまま
  [re('(?<=[JA）)」』\\]])\\s*[,，]\\s*'), '、'],
  [re('[,，]\\s*(?=[JA「（])'), '、'],
  [re('(?<=[JA）)」』])\\s*[.．](?![A-Za-z0-9.])\\s*'), '。'],
  // 「…は人数.10人の…」も文の終わり。小数の「.」の前には数が来る
  [/(?<=[\u30a0-\u30ff\u3400-\u9fff）」』るただすいんせよ])[.．](?=\d)/g, '。'],
  [/(?<=\d)(?<!^\s*\d+)(?:\.\s+(?=[^\s\d])|\.(?=[\ue200-\ue5ff]))/g, '。'],
  [/•\s*/g, ''],
  // 「第1章 - 概要」
  [re('(?<=[JA0-9）)])\\s+[-–—]\\s+(?=[JA])'), '、'],
  [/(?<![A-Za-z])ReLU(?![A-Za-z])/g, 'レルー'],
  [re('(?<=\\d\\.\\d+)[.．]\\s*(?=[JA「（]|$)'), '。'],
  [re('^(\\s*\\d+)[.．]\\s*(?=[JAA-Za-z「（])'), '$1、'],
  [/([?？!！])[?？!！]+/g, '$1'],
  // 省略の点。数や文字の並びの間なら「てんてんてん」、文の終わりや単独なら読まない
  [/[,、]\s*(?:\.{3,}|…+|⋯+|・{3,})\s*(?:[,、]\s*)?(?=[^\s。.])/g, '、てんてんてん、'],
  [/、(?=[)）\]」])/g, ''],
  [/(?:\.{3,}|…+|⋯+|・{3,})/g, '、'],
  // 1〜10、732 – 1,300
  [/(?<=[\d\ue200-\ue5ff])\s*[–~〜～]\s*(?=\d)/g, 'から'],
  [/(?<=\d)\s*msec\b/g, 'ミリ秒'],
]

/** 2026/10/22 のような日付（式とみなされて印が付いていても）と、「(10/8)」のような日付。月日だけのものは、講義の日程らしい文だけで読み替える */
const speakDates = (text: string) => {
  const s = text.replace(/\ue100?(?<![\d/])((?:19|20)\d\d)\s?[/.-]\s?(1[0-2]|0?[1-9])\s?[/.-]\s?(3[01]|[12]\d|0?[1-9])(?![\d/])\ue101?/g, (_, y, m, d) => `${y}年${+m}月${+d}日`)
  return /第\s*\d+\s*回|日程|締切|期限|\d\/\d+\s*(?:[(（][日月火水木金土][)）])?\s*\d{1,2}[:：時]/.test(s) ? s.replace(/(?<![\d/])(1[0-2]|[1-9])\/(3[01]|[12]\d|[1-9])(?![\d/])/g, '$1月$2日') : s
}

/** 声に出しても読まれない、または変に読まれる ASCII の名前（ファイル名・コマンド・URL など）を、名前で読む */
const FILE = /(?<![\w./-])(?:\.{1,2}\/[\w./-]*\w|[A-Za-z_][\w-]*(?:[./][\w-]+)*\.(?:cpp|c|h|py|js|ts|java|txt|csv|pdf|out|exe|sh|html|json|md|s|o))(?![\w/])/g
/** 「gcc -o a a.c」のように、ハイフンで始まる指定の付いた命令 */
const COMMAND = /(?<![\w-])[A-Za-z][\w.]+(?: +[\w./-]+)*? +[-–]{1,2}[A-Za-z][\w-]*(?: +(?:[-–]{1,2})?[\w./-]+)*/g
const MARKS: Record<string, string> = { _: 'アンダーバー', '.': 'ドット', '/': 'スラッシュ', '-': 'ハイフン', '–': 'ハイフン' }
/** ファイル名など: 区切りの記号も名前で、1 字だけの英字は英字の名前で読む */
const spellName = (s: string) => ` ${(s.match(/[A-Za-z]+(?=[_./\-–]|$)|[_./\-–]|[^_./\-–]+/g) ?? []).map((t) => MARKS[t] ?? identifier(t)).join(' ')} `

/** 式を見つける前に、記号の入った名前を読み方に直す（「-」や「_」が式に見えるため） */
const speakTokens = (line: string) =>
  mapMath(
    line,
    (latex) => `\ue100${latex}\ue101`,
    (s) =>
      s
        // 離して並べた言葉（「型名 変数名」「第5回 配列」）は、続けると 1 つの長い語に聞こえる。
        // カタカナどうしは 1 つの語、短い漢字どうし（「山田 太郎」）は人の名前のことが多いので、間を空けない
        .replace(/(?<![\u3400-\u9fff])[\u3400-\u9fff]{1,3} (?=[\u3400-\u9fff]{1,3}(?![\u3400-\u9fff\u30a0-\u30ff])(?<!名))/g, (m) => m.replace(' ', '\u00a0'))
        .replace(/‒/g, '−')
        .replace(/(?<=[\u3400-\u9fff]) +(?=[\u30a0-\u30ff\u3400-\u9fff])|(?<=[\u30a0-\u30ff]) +(?=[\u3400-\u9fff])/g, '、')
        .replace(/#\s*(include|define)(?![A-Za-z])(?:\s*<([\w./]+)>)?/g, (_, word: string, file?: string) => ` シャープ ${identifier(word)} ${file ? spellName(file) : ''}`)
        // 小数の「0. 5」（式のフォントでは、点のあとが空いていることがある）
        .replace(/(?<![\d.])0\. (?=\d)/g, '0.')
        // 長い URL は、どのサイトかだけを読む（続きは画面で見られる）
        .replace(/https?:\/\/(?:www\.)?([\w.-]+)[\x21-\x27\x2a-\x7e]*/g, (_, host: string) => `ウェブのアドレス、${host.replaceAll('.', ' ドット ')}、`)
        .replace(COMMAND, (m) => m.split(/ +/).map((t) => (/[_./–-]/.test(t) ? spellName(t).trim() : t)).join('、'))
        .replace(FILE, spellName)
        // 書式の %d と、\0・\n
        .replace(/(?<![\d\s]\s*|[A-Za-z])%\d*(?:\.\d+)?(?:l?[dfscxu])(?![A-Za-z])|\\[0-7nrt](?![A-Za-z])/g, (m) => ` ${stringBody(m)} `)
        .replace(/(?<=[A-Za-z0-9\u3040-\u30ff\u3400-\u9fff\s]|^)@(?=[A-Za-z0-9])/g, ' アット '),
  )

const SYMBOL = '[-+*/%!&|<>=^~.;:?#]'
/** 文の中に、それだけで出てくる記号（「&&」、+ と -、添字の [] など）を、コードと同じ名前で読む */
const nameSymbols = (line: string) =>
  line
    .replace(new RegExp(`([「『“"‘'])\\s*(${SYMBOL}{1,3}|\\[ ?\\]|\\{ ?\\}|[{}[\\]])\\s*([」』”"’'])`, 'g'), (_, a: string, sym: string, b: string) => `${a}${symbolName(sym)}${b}`)
    // 「+, -, *, /」のような並び
    .replace(new RegExp(`(?<![\\w)\\]])${SYMBOL}{1,2}(?:\\s*[,，、]\\s*${SYMBOL}{1,2}){1,}(?![\\w(])`, 'g'), (m) => (/\.\.|^[.,\s]+$/.test(m) ? m : m.split(/\s*[,，、]\s*/).map(symbolName).join('、')))
    // 「中括弧 { }」のように名前が添えてあれば、名前だけを読む
    .replace(/(?<=括弧|かっこ|カッコ)[\s、]*(?:\[ ?\]|\{ ?\}|\( ?\))/g, '')
    .replace(/\[ ?\]/g, ' 角かっこ ')
    .replace(/\{ ?\}/g, ' 中かっこ ')
    .replace(/(?<=[A-Za-z_]\w*(?:\[[^[\]]{1,12}\])*)\[([^[\]]{1,12})\]/g, ' 角かっこ $1 とじ ')
    // 「.を使う」「*は」
    .replace(re('(?<=[、,，(（「]\\s*|^)\\.(?=[をはがとで演])'), ' ドット ')
    .replace(/(?<=[\s、,，(（])([!&|~^%*+/])(?=\s*(?:[をはがで]|演算子|記号))/g, (_, c: string) => ` ${symbolName(c)} `)
    .replace(/(?<=\s)[*|](?=\s|$|[、。])/g, (c) => ` ${c === '|' ? '縦棒' : symbolName(c)} `)
    .replace(/(?<![:/])\/\/\s*/g, '、コメント、')
    .replace(re('(?<=[\\sJA]|^)->(?=[\\sJA])'), '→')
    .replace(/&&|\|\||!=|(?<!=)==(?!=)|->|(?<=[\w)\]]\s?)[+\-*/]=|(?<=[A-Za-z\])])(?:\+\+|--)(?!-)/g, (m) => ` ${symbolName(m)} `)
    .replace(/\s*\^\s*(\d+|[A-Za-z](?![A-Za-z]))/g, (_, n: string) => `の${letterName(n)}乗`)
    // 「count + 1」のように、言葉どうしの計算
    .replace(re('(?<=[\\w)\\]JA]\\s?)\\+(?=\\s?[\\w([JA])'), ' プラス ')
    .replace(/(?<=[\w)\]] )-(?= [A-Za-z(])|(?<=[A-Za-z)\]] )-(?= \d)/g, ' マイナス ')
    .replace(/(?<=[\w)\]]\s?)\*(?=\s?[\w(])/g, ' かける ')
    // 最適な重みの w*
    .replace(re('(?<=(?<![A-Za-z0-9])[A-Za-z]|[\\ue200-\\ue5ff])\\*(?=[\\sJA、。，,)）]|$)'), 'スター ')
    // 「2x4の配列」と、× の印（「×で示す」）
    .replace(/(?<![\w.])([1-9]\d*)x(?=[1-9]\d*(?!\w))/g, '$1 かける ')
    .replace(/[○◯]×/g, 'まるばつ')
    .replace(/×(?=\s*(?:[のでがをはと]|印))/g, 'ばつ')
    // 0 と 1 の組の並び（「00、01、10」）。「じゅう」と読まれないようにする
    .replace(/(?<![\d.,])[01]{2,4}(?:(?:\s*、\s*|\s*[,，]\s+)[01]{2,4})+(?![\d.])/g, (m) => (/(?<!\d)0\d/.test(m) ? m.replace(/[01]/g, (d) => (d === '0' ? 'ゼロ' : 'イチ')).replace(/\s*[,，]\s*/g, '、') : m))
    // 言葉を並べた「/」。「円/月」のような割合はそのまま
    .replace(re('(?<=[JA）)])\\s*/\\s*(?=[JAA-Za-z（(])(?!(?:秒|分|時|日|月|年|人|個|回)(?![JA]))|(?<=[A-Za-z)])\\s*/\\s*(?=[JA（])'), '、')

/** 式ではない部分（式は 1 字に置き換えてある）の記号を、読み方に直す */
function speakPlain(source: string): string {
  let text = nameSymbols(source)
  // 「課題 > 3回目」のように、画面をたどる順を示す「>」が 2 つ以上ある行。大小を比べているのではない
  if ((text.match(/[>＞]/g)?.length ?? 0) >= 2 && !/[<＜=＝]/.test(text)) text = text.replace(/\s*[>＞]\s*/g, '、')
  for (const [pattern, word] of PUNCTUATION) text = text.replace(pattern, word)
  // 「===見出し===」「-----」のような、同じ記号を3つ以上並べた飾りは読まない
  let out = text.replace(/([=\-~*＝ー－])\1{2,}/g, ' ')
  out = out.replace(/[₀-₉]/g, (c) => String(SUBSCRIPT.indexOf(c)))
  out = speakSuperscripts(out, letterName)
  // 行の頭の丸数字は項目の番号。「③3つの値」が「33つの値」と聞こえないよう、間を空けて読む
  out = out.replace(/^\s*[①-⑳❶-❿➀-➓]\s*/, (m) => `${circled(m.trim())}、`).replace(/[①-⑳❶-❿➀-➓]/g, (c) => ` ${circled(c)} `)
  // 見出しの番号の「導入−1」は引き算ではない。「-2」「(-1.5」は負の数
  out = out.replace(/(?<=[\u3040-\u30ff\u3400-\u9fff])−(?=\d+$)/, ' ').replace(/(?<![A-Za-z0-9\u3040-\u30ff\u3400-\u9fff)\]-])-(?=\d)/g, 'マイナス ')
  // 「重み-2」「aが-0.8」も負の数。行の終わりの「導入-1」や「図-2」は番号
  out = out.replace(re('(?<!(?:図|表|式|章|節|第|問|例|課題|演習|導入))(?<=[JA）)])\\s*[-−](?=\\d)(?!\\d+\\s*$)'), ' マイナス ')
  out = out.replace(re('(?<=[がはをにとも])\\s*[-−](?=\\d)'), ' マイナス ')
  // 分数
  out = out.replace(/(?<![\d/.A-Za-z])(\d{1,3})\/(\d{1,3})(?![\d/.A-Za-z])/g, '$2分の$1')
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
