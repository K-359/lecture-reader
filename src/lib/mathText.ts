/**
 * AI が LaTeX で書き起こした式を、声に出す文と、画面に出す文字に直す。
 *
 * 読み方を AI に任せると、同じ式でも「たす」「プラス」、「エーに」「エーツー」のように毎回変わり、
 * 分数やかっこの範囲も落ちる。AI には式を写すことだけを頼み、読み方はここの決まりで作る。
 * 耳で聞いて式を書き戻せるように、分数・ルート・行列などは、始まりと終わりが分かる言い方にする。
 */
import { letterName } from './codeSpeech'

/** 式の始まりと終わりの印（AI の返事の $…$ をこれに置き換える）。PDF の文に出てくる「$」とは区別する */
const OPEN = '\ue100'
const CLOSE = '\ue101'
const MARKED = new RegExp(`${OPEN}([^${OPEN}${CLOSE}]*)${CLOSE}`, 'g')

/** JSON の中で「\frac」の「\f」などが制御文字に化けたのを戻す */
const CONTROL: Record<string, string> = { '\f': '\\f', '\t': '\\t', '\b': '\\b', '\r': '\\r', '\v': '\\v' }

/** AI の返事の中の式（$…$・$$…$$・\(…\)・\[…\]）に、式の印を付ける */
export function markMath(text: string): string {
  const mark = (_: string, body: string) =>
    // oxlint-disable-next-line no-control-regex -- 化けた制御文字をわざと拾う
    `${OPEN}${body.replace(/[\f\t\b\r\v](?=[a-zA-Z])/g, (c) => CONTROL[c] ?? c).replace(/\n(?=(?:abla|eq?|u|i|otin|mid)\b)/g, '\\n').trim()}${CLOSE}`
  const marked = text
    .replace(/\$\$([\s\S]+?)\$\$/g, mark)
    .replace(/\\\[([\s\S]+?)\\\]/g, mark)
    .replace(/\\\(([\s\S]+?)\\\)/g, mark)
    .replace(/\$([^$]+?)\$/g, mark)
  // 命令（\frac など）が $ の外に残っていたら、日本語の手前までをまとめて式とみなす
  const bare = (s: string) => s.replace(/[^\u3005-\u3007\u3040-\u30ff\u3400-\u9fff\uff00-\uffef、。「」\n]*\\[a-zA-Z]{2,}[^\u3005-\u3007\u3040-\u30ff\u3400-\u9fff\uff00-\uffef、。「」\n]*/g, (m) => ` ${OPEN}${m.trim()}${CLOSE} `)
  // $ を付け忘れた添え字・指数（w_i、Σ^{-1}）も式とみなす。並んだ式は、続けて 1 つの式に聞こえないよう行を分ける
  return mapMath(
    marked,
    (latex) => `${OPEN}${latex}${CLOSE}`,
    (s) => /\\[a-zA-Z]{2,}/.test(s) ? bare(s) : s.replace(/(?<![A-Za-z0-9_\\])(?:[A-Za-zΑ-Ωα-ω](?:[_^](?:\{[^{}]*\}|[A-Za-z0-9]))+)+(?![A-Za-z0-9_])/g, (m) => `${OPEN}${m}${CLOSE}`),
  ).replace(new RegExp(`${CLOSE}[ \\t]+(?=${OPEN})`, 'g'), `${CLOSE}\n`)
}

/** 言葉（log など）ではない英字・数字・記号の並びで、演算の記号が入っているもの（「s = 1×0 + 1×0」など） */
const BARE = /[A-Za-z0-9Α-Ωα-ω(|√−-][A-Za-z0-9Α-Ωα-ω\s=+\-−×÷<>≤≥≦≧≠≈()|/·,.]*[A-Za-z0-9Α-Ωα-ω)|]/g

/** AI が $ を付け忘れた短い式に、印を付ける（式の書き起こしの返事だけに使う。ふつうの文やコードには使わない） */
export const markBareMath = (text: string): string =>
  mapMath(
    text,
    (latex) => `${OPEN}${latex}${CLOSE}`,
    (s) => s.replace(BARE, (m) => (/[=+×÷<>≤≥≦≧≠≈]/.test(m) && !/[A-Za-z]{3}/.test(m) ? `${OPEN}${m}${CLOSE}` : m)),
  ).replace(NAMED, (m, inside: string) => (hasMath(m) || inside.trim() === '' ? m : `${OPEN}${m}${CLOSE}`))

/** 「x[t]」「g(i, j)」「P(a|b)」のような、文の中の短い記号（大文字と小文字の区別を声にするため、式とみなす） */
const NAMED = /(?<![A-Za-z0-9\ue100])(?:Pr|[A-Za-z])[[(]([A-Za-z0-9\s,|−+-]{1,12})[\])](?![^\ue100\ue101]*\ue101)/g

export const hasMath = (text: string) => text.includes(OPEN)

/** 式の部分は math で、それ以外の部分は prose で置き換える */
export function mapMath(text: string, math: (latex: string) => string, prose: (s: string) => string): string {
  let out = ''
  let at = 0
  for (const m of text.matchAll(MARKED)) {
    out += prose(text.slice(at, m.index)) + math(m[1])
    at = m.index + m[0].length
  }
  return out + prose(text.slice(at))
}

// ---------- LaTeX を読む ----------

type Node =
  | { t: 'sym'; v: string } // 英字・数・記号
  | { t: 'cmd'; v: string } // \alpha など
  | { t: 'text'; v: string } // \text{…}
  | { t: 'group'; c: Node[] }
  | { t: 'frac'; a: Node[]; b: Node[] }
  | { t: 'sqrt'; c: Node[]; n: Node[] | null }
  | { t: 'accent'; v: string; c: Node[] }
  | { t: 'script'; base: Node | null; sub: Node[] | null; sup: Node[] | null }
  | { t: 'env'; v: string; rows: Node[][][] }
  | { t: 'break' }

const ACCENTS: Record<string, string> = {
  hat: 'ハット', widehat: 'ハット', bar: 'バー', overline: 'バー', tilde: 'チルダ', widetilde: 'チルダ', dot: 'ドット', ddot: 'ツードット', vec: 'ベクトル',
}
/** 見た目だけを変える命令。中身はそのまま読む */
const STYLES = new Set(['mathbf', 'boldsymbol', 'bm', 'mathit', 'mathcal', 'mathbb', 'mathsf', 'mathscr', 'mathfrak', 'pmb', 'displaystyle', 'textstyle', 'scriptstyle', 'left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'Biggl', 'Biggr', 'middle', 'limits', 'nolimits', 'boxed', 'nonumber', 'notag'])
const TEXTS = new Set(['text', 'textbf', 'textit', 'textrm', 'mbox', 'hbox', 'mathrm', 'rm', 'operatorname', 'textnormal', 'textsf'])
const SPACES = new Set([',', ';', ':', '!', ' ', 'quad', 'qquad', 'hspace', 'enspace', 'thinspace'])

/** 同じものの別の書き方をそろえる（左だけの中かっこ＋array → cases、かっこ＋array → 行列、1{,}000 → 1,000） */
const tidy = (src: string) =>
  src
    .replace(/\\left\s*\\\{\s*\\begin\{(?:array|aligned|matrix)\}(?:\{[^}]*\})?([\s\S]*?)\\end\{(?:array|aligned|matrix)\}\s*\\right\s*\./g, '\\begin{cases}$1\\end{cases}')
    .replace(/\\left\s*[([]\s*\\begin\{(array|matrix)\}([\s\S]*?)\\end\{\1\}\s*\\right\s*[)\]]/g, '\\begin{$1}$2\\end{$1}')
    .replace(/\{,\}/g, ',')
    // 「\geq」の「\」が落ちたもの
    .replace(/(?<!\\[a-zA-Z]*)(?:geq|leq|neq|times|approx)(?![a-zA-Z])/g, (m) => ` \\${m} `)
    .replace(/\.{3,}|…/g, '\\ldots ')
    // 範囲の「1〜10」
    .replace(/(\d)\s*(?:\\sim|〜|～|~)\s*(?=\d)/g, '$1\\text{から}')

function tokenize(src: string): string[] {
  return (
    tidy(src).match(/:=|==|\\[a-zA-Z]+\*?|\\\\|\\.|\d+(?:,\d{3})*(?:\.\d+)?|[\u3005-\u3007\u3040-\u30ff\u3400-\u9fff]+|\s+|[\s\S]/gu) ?? []
  )
}

function parse(src: string): Node[] {
  const tokens = tokenize(src)
  let i = 0
  const space = () => {
    while (/^\s+$/.test(tokens[i] ?? '')) i++
  }
  /** { … } の中身を文字のまま取り出す */
  const raw = (): string => {
    space()
    if (tokens[i] !== '{') return tokens[i++] ?? ''
    let depth = 0
    let s = ''
    for (; i < tokens.length; i++) {
      if (tokens[i] === '{' && depth++ === 0) continue
      if (tokens[i] === '}' && --depth === 0) {
        i++
        break
      }
      s += tokens[i]
    }
    return s
  }
  /** 命令の引数を 1 つ */
  const arg = (): Node[] => {
    space()
    if (tokens[i] === '{') {
      i++
      const c = list((t) => t === '}')
      i++
      return c
    }
    const n = atom()
    return n ? [n] : []
  }
  const env = (name: string): Node => {
    if (/^(array|tabular)/.test(name)) raw() // 列の並べ方の指定
    const rows: Node[][][] = [[]]
    for (;;) {
      const cell = list((t) => t === '&' || t === '\\\\' || t === '\\end')
      rows[rows.length - 1].push(cell)
      const end = tokens[i++]
      if (end === '\\\\') rows.push([])
      else if (end !== '&') break
    }
    raw() // \end の名前
    return { t: 'env', v: name.replace('*', ''), rows: rows.filter((r) => r.some((c) => c.length > 0)) }
  }
  const atom = (): Node | null => {
    space()
    const t = tokens[i++]
    if (t === undefined) return null
    if (t === '{') {
      const c = list((x) => x === '}')
      i++
      return { t: 'group', c }
    }
    if (t === '\\\\') return { t: 'break' }
    if (!t.startsWith('\\')) return t === '&' || t === '}' ? null : { t: 'sym', v: t }
    const name = t.slice(1)
    if (SPACES.has(name)) {
      if (name === 'hspace') raw()
      // 離して並べた数（(1\\ 2\\ 3) など）を、1 つの数にくっつけない
      return /^(?: |quad|qquad)$/.test(name) ? { t: 'sym', v: ' ' } : null
    }
    // 字の付いた矢印。矢印の上下の字は、添え字と同じ形で持つ
    if (/^x(?:long)?(?:right|left)arrow$/.test(name)) {
      let under: Node[] | null = null
      space()
      if (tokens[i] === '[') {
        i++
        under = list((x) => x === ']')
        i++
      }
      return { t: 'script', base: { t: 'cmd', v: name.includes('left') ? 'leftarrow' : 'to' }, sub: under, sup: arg() }
    }
    if (name === 'begin') return env(raw())
    if (/^[dt]?frac$/.test(name)) return { t: 'frac', a: arg(), b: arg() }
    if (name === 'sqrt') {
      let n: Node[] | null = null
      space()
      if (tokens[i] === '[') {
        i++
        n = list((x) => x === ']')
        i++
      }
      return { t: 'sqrt', c: arg(), n }
    }
    if (name in ACCENTS) return { t: 'accent', v: name, c: arg() }
    if (TEXTS.has(name)) {
      const v = raw()
      return { t: 'text', v }
    }
    if (STYLES.has(name)) {
      space()
      // \left. のような、何も描かないかっこ
      if (/^(left|right|middle)$/.test(name) && tokens[i] === '.') i++
      return null
    }
    if (/^(underset|overset|stackrel)$/.test(name)) {
      const s = arg()
      const base = arg()
      return { t: 'script', base: { t: 'group', c: base }, sub: name === 'underset' ? s : null, sup: name === 'underset' ? null : s }
    }
    if (/^(underbrace|overbrace|underline)$/.test(name)) return { t: 'group', c: arg() }
    return { t: 'cmd', v: name }
  }
  const list = (stop: (t: string) => boolean): Node[] => {
    const out: Node[] = []
    for (;;) {
      space()
      const t = tokens[i]
      if (t === undefined || stop(t)) return out
      if (t === '_' || t === '^' || t === "'") {
        const base = out.at(-1)
        const open = base?.t === 'script' ? base : null
        const node: Extract<Node, { t: 'script' }> = open ?? { t: 'script', base: out.pop() ?? null, sub: null, sup: null }
        if (!open) out.push(node)
        i++
        const c: Node[] = t === "'" ? [{ t: 'cmd', v: 'prime' }] : arg()
        if (t === '_') node.sub = [...(node.sub ?? []), ...c]
        else node.sup = [...(node.sup ?? []), ...c]
        continue
      }
      const n = atom()
      if (n) out.push(n)
    }
  }
  const out: Node[] = []
  while (i < tokens.length) {
    out.push(...list(() => false))
    i++
  }
  return out
}

// ---------- 声 ----------

const GREEK: Record<string, string> = {
  alpha: 'アルファ', beta: 'ベータ', gamma: 'ガンマ', delta: 'デルタ', epsilon: 'イプシロン', varepsilon: 'イプシロン', zeta: 'ゼータ', eta: 'イータ', theta: 'シータ', vartheta: 'シータ', iota: 'イオタ', kappa: 'カッパ', lambda: 'ラムダ', mu: 'ミュー', nu: 'ニュー', xi: 'グザイ', pi: 'パイ', rho: 'ロー', varrho: 'ロー', sigma: 'シグマ', tau: 'タウ', upsilon: 'ウプシロン', phi: 'ファイ', varphi: 'ファイ', chi: 'カイ', psi: 'プサイ', omega: 'オメガ',
}
const GREEK_CHARS = 'αβγδεζηθικλμνξοπρστυφχψω'
const GREEK_NAMES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'omicron', 'pi', 'rho', 'sigma', 'tau', 'upsilon', 'phi', 'chi', 'psi', 'omega']

/** ギリシャ文字 1 字の読み方（ω →「オメガ」、Σ →「大文字のシグマ」）。ギリシャ文字でなければ null */
export function greekName(c: string): string | null {
  const lower = c.toLowerCase() === 'ς' ? 'σ' : c.toLowerCase()
  const at = GREEK_CHARS.indexOf(lower)
  if (at < 0 || !lower) return null
  const name = GREEK[GREEK_NAMES[at]] ?? 'オミクロン'
  return c === c.toLowerCase() ? name : `大文字の${name}`
}

/** 記号の読み方。前後に少し間を空ける */
const WORDS: Record<string, string> = {
  ':=': 'コロンイコール', '==': 'イコールイコール',
  '+': 'プラス', '-': 'マイナス', '−': 'マイナス', '=': 'イコール', '<': '小なり', '>': '大なり', '/': '割る', '*': 'かける', '×': 'かける', '÷': '割る', '·': 'かける', '±': 'プラスマイナス',
  '≤': '小なりイコール', '≦': '小なりイコール', '≥': '大なりイコール', '≧': '大なりイコール', '≠': 'ノットイコール', '≈': 'ほぼイコール', '≒': 'ほぼイコール', '≡': '恒等的にイコール', '∈': '属する', '∞': '無限大', '∂': 'デル', '∇': 'ナブラ',
  '→': '矢印', '←': '左矢印', '⇒': 'ならば', '⇔': '同値', '|': '縦棒', '∑': '総和', '∏': '総積', '…': 'てんてんてん', '⋯': 'てんてんてん', '⋮': 'てんてんてん', '~': 'チルダ', '∼': '従う', '%': 'パーセント', '!': 'の階乗', ':': '、',
  times: 'かける', cdot: 'かける', div: '割る', pm: 'プラスマイナス', mp: 'マイナスプラス', ast: 'アスタリスク', star: 'スター', circ: '丸',
  leq: '小なりイコール', le: '小なりイコール', leqq: '小なりイコール', leqslant: '小なりイコール', geq: '大なりイコール', ge: '大なりイコール', geqq: '大なりイコール', geqslant: '大なりイコール', lt: '小なり', gt: '大なり', ll: '非常に小なり', gg: '非常に大なり',
  neq: 'ノットイコール', ne: 'ノットイコール', approx: 'ほぼイコール', simeq: 'ほぼイコール', fallingdotseq: 'ほぼイコール', equiv: '恒等的にイコール', sim: '従う', propto: '比例', in: '属する', notin: '属さない', subset: '含まれる', subseteq: '含まれる', cup: '和集合', cap: '共通部分', emptyset: '空集合', forall: 'すべての', exists: '存在する',
  infty: '無限大', partial: 'デル', nabla: 'ナブラ', to: '矢印', rightarrow: '矢印', longrightarrow: '矢印', mapsto: '矢印', leftarrow: '左矢印', gets: '左矢印', Rightarrow: 'ならば', Longrightarrow: 'ならば', implies: 'ならば', Leftrightarrow: '同値', Longleftrightarrow: '同値', iff: '同値', leftrightarrow: '両向き矢印', uparrow: '上矢印', downarrow: '下矢印',
  mid: '縦棒', vert: '縦棒', lvert: '縦棒', rvert: '縦棒', ldots: 'てんてんてん', dots: 'てんてんてん', cdots: 'てんてんてん', vdots: 'てんてんてん', ddots: 'てんてんてん', dotsc: 'てんてんてん', dotsb: 'てんてんてん',
  log: 'ログ', ln: 'エルエヌ', exp: 'エクスポネンシャル', sin: 'サイン', cos: 'コサイン', tan: 'タンジェント', tanh: 'ハイパボリックタンジェント', max: 'マックス', min: 'ミニマム', arg: 'アーグ', argmax: 'アーグマックス', argmin: 'アーグミニマム', lim: 'リミット', det: 'ディターミナント', Pr: 'ピーアール',
  int: '積分', sum: '総和', prod: '総積', prime: 'ダッシュ', top: '転置', intercal: '転置', ell: 'エル', hbar: 'エイチバー', angle: '角', degree: '度', therefore: 'ゆえに', because: 'なぜなら', '#': 'シャープ', '&': 'アンド', _: 'アンダーバー', $: 'ドル',
}
const OPEN_BRACKETS: Record<string, string> = { '(': 'かっこ', '[': '角かっこ', '{': '中かっこ', '⟨': '山かっこ', langle: '山かっこ' }
const CLOSE_BRACKETS = new Set([')', ']', '}', '⟩', 'rangle'])
const NORM = new Set(['|', '‖', 'Vert', 'lVert', 'rVert', 'parallel'])
const BIG_OPERATORS = new Set(['sum', 'prod', '∑', '∏', 'int', 'bigcup', 'bigcap'])
const LIMIT_WORDS = new Set(['max', 'min', 'arg', 'argmax', 'argmin', 'lim'])
/** \mathrm{…} などで書かれた、読み方の決まった言葉 */
const NAMES: Record<string, string> = { log: 'ログ', ln: 'エルエヌ', exp: 'エクスポネンシャル', max: 'マックス', min: 'ミニマム', argmax: 'アーグマックス', argmin: 'アーグミニマム', 'arg max': 'アーグマックス', 'arg min': 'アーグミニマム', Pr: 'ピーアール', sin: 'サイン', cos: 'コサイン', tan: 'タンジェント', tanh: 'ハイパボリックタンジェント' }

type Context = {
  bothCases: Set<string>
  prose: (s: string) => string
  /** 添え字の中。大文字なら必ず「大文字の」を付ける（x_d と x_D を聞き分けられるように） */
  capitals?: boolean
}

/** 1 つの字か命令なら、その名前（{X} のように囲んだだけのものも）。それ以外は空 */
const valueOf = (n: Node | undefined): string =>
  n?.t === 'sym' || n?.t === 'cmd' ? n.v : n?.t === 'text' ? n.v.trim() : n?.t === 'group' && n.c.length === 1 ? valueOf(n.c[0]) : ''
/** 余分な { } をはがす */
const unwrap = (ns: Node[]): Node[] => (ns.length === 1 && ns[0].t === 'group' ? unwrap(ns[0].c) : ns)
const isLetter = (s: string) => /^[A-Za-z]$/.test(s)

/** 続けて書いた英字（log・exp・max など）を、1 つの言葉にまとめる */
function joinWords(ns: Node[]): Node[] {
  const out: Node[] = []
  for (let i = 0; i < ns.length; i++) {
    const word = ['argmax', 'argmin', 'log', 'exp', 'max', 'min', 'tanh', 'sin', 'cos', 'tan', 'arg', 'all', 'and', 'otherwise', 'where', 'with'].find((w) => [...w].every((c, k) => valueOf(ns[i + k]) === c && ns[i + k].t === 'sym'))
    // 最後の字に添え字が付いている（max_i）
    const scripted = word
      ? undefined
      : ['argmax', 'argmin', 'log', 'exp', 'max', 'min'].find((w) => {
          const last = ns[i + w.length - 1]
          return last?.t === 'script' && valueOf(last.base ?? undefined) === w.at(-1) && [...w.slice(0, -1)].every((c, k) => valueOf(ns[i + k]) === c)
        })
    if (word) {
      out.push({ t: 'cmd', v: word })
      i += word.length - 1
    } else if (scripted) {
      const last = ns[i + scripted.length - 1] as Extract<Node, { t: 'script' }>
      out.push({ ...last, base: { t: 'cmd', v: scripted } })
      i += scripted.length - 1
    } else out.push(ns[i])
  }
  return out
}

/** 1 つの数か文字だけの、かっこで囲まなくても分かるもの */
function isSimple(ns: Node[]): boolean {
  const c = unwrap(ns)
  if (c.length !== 1) return false
  const n = c[0]
  return n.t === 'sym' || n.t === 'cmd' || n.t === 'text' || n.t === 'accent' || (n.t === 'script' && (n.sup === null || isTranspose(n.sup)))
}

const isTranspose = (ns: Node[]) => {
  const c = unwrap(ns)
  return c.length === 1 && ['top', 'intercal', 'T', '⊤'].includes(valueOf(c[0]))
}

/** 微分の分子・分母（∂J、dy、∂）。微分でなければ null */
function differential(ns: Node[]): { sign: '∂' | 'd'; rest: Node[] } | null {
  const c = unwrap(ns)
  const head = c[0]
  const v = valueOf(head)
  if (v === 'partial' || v === '∂') return { sign: '∂', rest: c.slice(1) }
  if (v === 'd') return { sign: 'd', rest: c.slice(1) }
  return null
}

function sayAll(nodes: Node[], ctx: Context): string {
  const ns = joinWords(nodes)
  const out: string[] = []
  /** 開いているノルム・縦棒の数（始まりか終わりかを見分ける） */
  let norms = 0
  for (let i = 0; i < ns.length; i++) {
    const n = ns[i]
    const v = valueOf(n)
    // \| や || は、ノルムの始まりと終わり
    const doubled = v === '|' && valueOf(ns[i + 1]) === '|' && n.t === 'sym'
    if ((n.t === 'cmd' && NORM.has(v)) || (n.t === 'sym' && v === '‖') || doubled) {
      if (doubled) i++
      out.push(norms++ % 2 === 0 ? '、ノルム' : 'ノルムとじ、')
      continue
    }
    if (n.t === 'script' && ((n.base?.t === 'cmd' && NORM.has(valueOf(n.base))) || valueOf(n.base ?? undefined) === '‖')) {
      norms++
      out.push(`ノルムとじ${scripts({ ...n, base: null }, ctx)}、`)
      continue
    }
    if (n.t === 'cmd' && v === 'arg' && ['max', 'min'].includes(valueOf(ns[i + 1]) || valueOf((ns[i + 1] as { base?: Node } | undefined)?.base))) {
      const next = ns[++i]
      const word: Node = { t: 'cmd', v: `arg${valueOf(next) || valueOf((next as { base?: Node }).base)}` }
      out.push(say(next.t === 'script' ? { ...next, base: word } : word, ctx))
      continue
    }
    // a ← b は「a に、b を代入」のほうが分かりやすいが、式の形を保つため矢印で読む
    out.push(say(n, ctx))
  }
  return out.join(' ')
}

/** 添え字と指数 */
function scripts(n: Extract<Node, { t: 'script' }>, ctx: Context): string {
  let out = ''
  if (n.sub) {
    const sub = unwrap(n.sub)
    // 「CE」のように並んだ字は、略語なのでそのまま
    const word = sub.length > 1 && sub.every((c) => /^[A-Z]$/.test(valueOf(c)))
    const said = word ? sub.map(valueOf).join('') : sayAll(sub, { ...ctx, capitals: true }).trim()
    const joined = sub.some((c) => valueOf(c) === ',')
    const operated = sub.some((c) => /^[+\-−=<>]$/.test(valueOf(c)))
    if (sub.length === 0) out = ''
    else if (operated || (joined && sub.length > 3)) out += ` 添え字 ${said.replace(/\s*、\s*/g, ' カンマ ')}、`
    else out += ` ${said.replace(/\s*、\s*/g, ' カンマ ')}`
  }
  if (n.sup) {
    let sup = unwrap(n.sup)
    // w′ の転置のように、ダッシュのあとに続くもの
    if (sup.length > 1 && valueOf(sup[0]) === 'prime') {
      out += 'ダッシュ'
      sup = sup.slice(1)
    }
    // X^t・(…)^t の t も転置
    const matrixBase = /^[A-Z)\]]$/.test(valueOf(n.base ?? undefined))
    if (isTranspose(sup) || (matrixBase && sup.length === 1 && valueOf(sup[0]) === 't')) out += 'の転置'
    else if (sup.every((c) => valueOf(c) === 'prime')) out += 'ダッシュ'.repeat(sup.length)
    else if (sup.length === 1 && ['*', 'ast', 'star'].includes(valueOf(sup[0]))) out += 'スター'
    else if (sup.length === 1 && valueOf(sup[0]) === 'circ') out += '度'
    else if (valueOf(sup[0]) === '(' && valueOf(sup.at(-1)) === ')') out += ` 上付き かっこ ${sayAll(sup.slice(1, -1), ctx).trim()} とじ`
    // 転置のあとに指数やほかの字が続くとき（X^{T}X をまとめて書いたなど）
    else {
      const said = sayAll(sup, ctx).trim()
      out += sup.length <= 2 ? `の${said}乗` : `の、${said}、乗`
    }
  }
  return out
}

function matrix(rows: Node[][][], ctx: Context): string {
  const cell = (c: Node[]) => sayAll(c, ctx).trim() || '空き'
  const columns = Math.max(...rows.map((r) => r.length), 0)
  if (rows.length === 0) return ''
  if (columns === 1 && rows.length > 1) return `、縦ベクトル、上から、${rows.map((r) => cell(r[0])).join('、')}、ベクトルおわり、`
  if (rows.length === 1) return columns === 1 ? `、かっこ ${cell(rows[0][0])} とじ、` : `、横ベクトル、左から、${rows[0].map(cell).join('、')}、ベクトルおわり、`
  const dots = rows.some((r) => r.some((c) => /dots$/.test(valueOf(c[0])) || /[⋮⋯…]/.test(valueOf(c[0]))))
  const size = dots ? '行列' : `${rows.length}行${columns}列の行列`
  return `、${size}、${rows.map((r, i) => (r.every((c) => c.length === 0 || /dots$/.test(valueOf(c[0]))) ? 'てんてんてん' : `${dots && i === rows.length - 1 ? '最後の行' : `${i + 1}行目`}、${r.map(cell).join('、')}`)).join('、')}、行列おわり、`
}

function cases(rows: Node[][][], ctx: Context): string {
  const said = rows.map((r) => {
    const value = sayAll(r[0] ?? [], ctx).trim()
    // 条件を囲むかっこは読まない
    let cond = r.slice(1).flat()
    if (valueOf(cond[0]) === '(' && valueOf(cond.at(-1)) === ')') cond = cond.slice(1, -1)
    const condition = sayAll(cond, ctx).replace(/^[\s、]+|[\s、]+$/g, '')
    if (!condition) return value
    return /(とき|場合|なら|ならば|その他|それ以外|otherwise)[)）]?$/.test(condition) ? `${condition}、${value}` : `${condition} のとき、${value}`
  })
  return `、${rows.length}つの場合分け、${said.map((s, i) => `${i + 1}つめ、${s}`).join('、')}、場合分けおわり、`
}

function say(n: Node, ctx: Context): string {
  switch (n.t) {
    case 'break':
      return '。'
    case 'group':
      return sayAll(n.c, ctx)
    case 'text': {
      const v = n.v.trim()
      if (NAMES[v]) return NAMES[v]
      return isLetter(v) ? letter(v, ctx) : ctx.prose(v)
    }
    case 'accent':
      return `${sayAll(n.c, ctx).trim()}${ACCENTS[n.v]}`
    case 'sqrt': {
      const root = n.n ? `${sayAll(n.n, ctx).trim()}乗根` : 'ルート'
      return isSimple(n.c) ? `${root} ${sayAll(n.c, ctx).trim()}` : `、${root}、${sayAll(n.c, ctx).trim()}、${root}おわり、`
    }
    case 'frac': {
      const top = differential(n.a)
      const bottom = differential(n.b)
      if (top && bottom && top.sign === bottom.sign && bottom.rest.length > 0) {
        const by = sayAll(bottom.rest, ctx).trim()
        const word = top.sign === '∂' ? '偏微分' : '微分'
        return top.rest.length === 0 ? `、${by} で${word}、` : `、${sayAll(top.rest, ctx).trim()} を ${by} で${word}、`
      }
      const a = sayAll(n.a, ctx).trim()
      const b = sayAll(n.b, ctx).trim()
      if (/^\d+$/.test(b) && isSimple(n.a)) return ` ${b}分の${a}`
      return isSimple(n.a) && isSimple(n.b) ? `${b} ぶんの ${a}` : `、分数、分子は、${a}、分母は、${b}、分数おわり、`
    }
    case 'env':
      if (n.v === 'cases' || n.v === 'dcases') return cases(n.rows, ctx)
      if (/matrix$|^array$/.test(n.v)) return matrix(n.rows, ctx)
      // align・aligned・gathered など、式を何行かに分けて書いたもの
      return n.rows.map((r) => sayAll(r.flat(), ctx).trim()).join('。')
    case 'script': {
      const base = valueOf(n.base ?? undefined)
      if (/arrow$|^to$|^[→←⇒]$/.test(base)) {
        const over = [n.sup, n.sub].flatMap((c) => (c ? [sayAll(c, ctx).trim()] : [])).filter(Boolean)
        return over.length ? `、${over.join('、')} の${/left|←/.test(base) ? '左' : ''}矢印、` : say(n.base!, ctx)
      }
      if (n.base && BIG_OPERATORS.has(base)) {
        const word = base === 'int' ? '積分' : /prod|∏/.test(base) ? '総積' : /sum|∑/.test(base) ? '総和' : say(n.base, ctx)
        const sub = n.sub ? unwrap(n.sub) : []
        const from = sub.findIndex((c) => valueOf(c) === '=')
        const upper = n.sup ? sayAll(n.sup, ctx).trim() : ''
        if (from > 0) {
          const start = sayAll(sub.slice(from + 1), ctx).trim()
          return `、${word}、${sayAll(sub.slice(0, from), ctx).trim()} が ${start} から${upper ? ` ${upper} まで` : ''}、`
        }
        const lower = sayAll(sub, ctx).trim()
        if (upper && lower) return `、${word}、${lower} から ${upper} まで、`
        return lower ? `、${word}、${lower} について、` : `、${word}、`
      }
      if (n.base && LIMIT_WORDS.has(base) && n.sub) return `${say(n.base, ctx)}、${sayAll(n.sub, ctx).trim()} について、`
      return `${n.base ? say(n.base, ctx).trimEnd() : ''}${scripts(n, ctx)}`
    }
    case 'cmd':
    case 'sym':
      return symbol(n.v, ctx)
  }
}

const letter = (v: string, ctx: Context) => ((ctx.capitals || ctx.bothCases.has(v.toLowerCase())) && v !== v.toLowerCase() ? '大文字の' : '') + letterName(v)

function symbol(v: string, ctx: Context): string {
  if (v === ' ') return '、'
  if (/^\d/.test(v)) return v
  if (isLetter(v)) return letter(v, ctx)
  if (v === ',' || v === ';' || v === '、' || v === '，') return '、'
  if (v === '.' || v === '。' || v === '．') return '。'
  if (OPEN_BRACKETS[v]) return ` ${OPEN_BRACKETS[v]}`
  if (CLOSE_BRACKETS.has(v)) return 'とじ'
  if (GREEK[v]) return GREEK[v]
  const lower = v.charAt(0).toLowerCase() + v.slice(1)
  if (GREEK[lower]) return `大文字の${GREEK[lower]}`
  const greek = v.length === 1 ? greekName(v) : null
  if (greek) return greek
  if (WORDS[v]) return WORDS[v]
  if (/^[a-z]+$/i.test(v)) return v
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(v) ? v : ctx.prose(v)
}

/** 式（LaTeX）を声に出す文にする。prose: 式の中の言葉（\text{…}）の読み方 */
export function sayMath(latex: string, prose: (s: string) => string = (s) => s, bothCases = casesIn(latex)): string {
  return ` ${sayAll(parse(latex), { bothCases, prose })
    .replace(/\s+/g, ' ')
    .replace(/\s*([、。])\s*/g, '$1')
    .replace(/、*。[、。]*/g, '。')
    .replace(/、{2,}/g, '、')
    .replace(/^[、。\s]+/, '')
    .trim()} `
}

/** 大文字と小文字の両方が出てくる英字（X と x など）。このときだけ「大文字の」を付けて読む */
export function casesIn(latex: string): Set<string> {
  const plain = latex.replace(/\\(?:text\w*|mathrm|operatorname|begin|end|mbox)\s*\{[^}]*\}/g, ' ').replace(/\\[a-zA-Z]+/g, ' ')
  const seen = new Set(plain.match(/[A-Za-z]/g) ?? [])
  return new Set([...seen].filter((c) => c === c.toLowerCase() && seen.has(c.toUpperCase())))
}

/** 印の付いた式を含む文を、声に出す文にする */
export function speakMarked(text: string, prose: (s: string) => string): string {
  const both = casesIn([...text.matchAll(MARKED)].map((m) => m[1]).join(' '))
  return mapMath(text, (latex) => sayMath(latex, prose, both), prose)
}

// ---------- 画面 ----------

const SUBS: Record<string, string> = Object.fromEntries([...'0123456789+-=()aehijklmnoprstuvx'].map((c, i) => [c, [...'₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ'][i]]))
const SUPS: Record<string, string> = Object.fromEntries([...'0123456789+-=()abcdefghijklmnoprstuvwxyzTNRDM′'].map((c, i) => [c, [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵀᴺᴿᴰᴹ′'][i]]))
const SHOWN: Record<string, string> = {
  times: '×', cdot: '·', div: '÷', pm: '±', leq: '≤', le: '≤', leqq: '≤', leqslant: '≤', geq: '≥', ge: '≥', geqq: '≥', geqslant: '≥', lt: '<', gt: '>', neq: '≠', ne: '≠', approx: '≈', simeq: '≃', equiv: '≡', sim: '∼', propto: '∝', in: '∈', notin: '∉', infty: '∞', partial: '∂', nabla: '∇', to: '→', rightarrow: '→', longrightarrow: '→', mapsto: '↦', leftarrow: '←', gets: '←', Rightarrow: '⇒', Longrightarrow: '⇒', implies: '⇒', Leftrightarrow: '⇔', Longleftrightarrow: '⇔', iff: '⇔', leftrightarrow: '↔', uparrow: '↑', downarrow: '↓',
  mid: '|', vert: '|', lvert: '|', rvert: '|', '|': '‖', Vert: '‖', lVert: '‖', rVert: '‖', parallel: '‖', ldots: '…', dots: '…', cdots: '…', vdots: '⋮', ddots: '⋱', dotsc: '…', dotsb: '…', sum: 'Σ', prod: 'Π', int: '∫', prime: '′', top: 'T', intercal: 'T', langle: '⟨', rangle: '⟩', star: '⋆', ast: '*', circ: '°', therefore: '∴', forall: '∀', exists: '∃', cup: '∪', cap: '∩', subset: '⊂', subseteq: '⊆', emptyset: '∅', ell: 'ℓ',
}
const HATS: Record<string, string> = { hat: '\u0302', widehat: '\u0302', bar: '\u0304', overline: '\u0304', tilde: '\u0303', widetilde: '\u0303', dot: '\u0307', ddot: '\u0308', vec: '\u20d7' }

const SPACED = /^(?:[=<>≤≥≠≈≃≡∼∈∉→←⇒⇔+×÷]|:=|==)$/

function showAll(nodes: Node[]): string {
  const ns = joinWords(nodes)
  return ns
    .map((n, i) => {
      const s = show(n)
      if (n.t === 'sym' || n.t === 'cmd') {
        // 符号（−1）ではなく引き算の「−」と、等号などの前後は空ける
        if (SPACED.test(s) || (/^[-−]$/.test(s) && i > 0 && !/^[(=<>+×,[{]$/.test(show(ns[i - 1])))) return ` ${s === '-' ? '−' : s} `
        if (s === '-') return '−'
        // log・max などの言葉は、前後の字とくっつかないように（かっこの前は空けない）
        if (/^[a-z]{2,}$/i.test(s)) return `${i > 0 ? ' ' : ''}${s}${/^[([{]/.test(ns[i + 1] ? show(ns[i + 1]) : '') ? '' : ' '}`
        if (s === ',') return ', '
      }
      return s
    })
    .join('')
    .replace(/\s+/g, ' ')
}

function script(ns: Node[], table: Record<string, string>, mark: string): string {
  const s = showAll(unwrap(ns)).replace(/\s/g, '').replace(/−/g, '-')
  if ([...s].every((c) => table[c])) return [...s].map((c) => table[c]).join('')
  return `${mark}${[...s].length > 1 ? `(${s})` : s}`
}

function show(n: Node): string {
  switch (n.t) {
    case 'break':
      return '\n'
    case 'group':
      return showAll(n.c)
    case 'text':
      return n.v
    case 'accent': {
      const c = showAll(n.c).trim()
      return [...c].length === 1 ? (c + HATS[n.v]).normalize('NFC') : `${c}${HATS[n.v]}`
    }
    case 'sqrt': {
      const c = showAll(n.c).trim()
      return `${n.n ? script(n.n, SUPS, '') : ''}√${isSimple(n.c) ? c : `(${c})`}`
    }
    case 'frac': {
      const side = (c: Node[]) => (isSimple(c) || differential(c) ? showAll(c).trim() : `(${showAll(c).trim()})`)
      return ` ${side(n.a)}/${side(n.b)} `
    }
    case 'env': {
      const rows = n.rows.map((r) => r.map((c) => showAll(c).trim()))
      if (n.v === 'cases' || n.v === 'dcases') return `{ ${rows.map((r) => r.join('  ')).join(' ； ')} }`
      if (/matrix$|^array$/.test(n.v)) return `[${rows.map((r) => r.join(' ')).join(' ； ')}]`
      return rows.map((r) => r.join('')).join('\n')
    }
    case 'script':
      if (n.sup && /^(?:to|leftarrow|rightarrow)$/.test(valueOf(n.base ?? undefined))) return ` ${show(n.base!)}(${showAll(n.sup).trim()}) `
      return `${n.base ? show(n.base) : ''}${n.sub ? script(n.sub, SUBS, '_') : ''}${n.sup ? script(n.sup, SUPS, '^') : ''}`
    case 'cmd':
    case 'sym': {
      if (SHOWN[n.v]) return n.t === 'sym' && n.v === '|' ? '|' : SHOWN[n.v]
      const lower = n.v.charAt(0).toLowerCase() + n.v.slice(1)
      const at = GREEK_NAMES.indexOf(lower.replace(/^var/, ''))
      if (at >= 0) return lower === n.v ? GREEK_CHARS[at] : GREEK_CHARS[at].toUpperCase()
      return n.v
    }
  }
}

/** 式（LaTeX）を、画面に出す 1 行の文字にする（x₁、1/2、[1 0 ； 0 1] など） */
export const showMath = (latex: string): string => showAll(parse(latex)).replace(/ +/g, ' ').trim()

/** 印の付いた式を含む文を、画面に出す文字にする */
export const showMarked = (text: string): string => mapMath(text, showMath, (s) => s)
