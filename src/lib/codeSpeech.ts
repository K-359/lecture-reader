/**
 * プログラムのコード（C 言語など）の行を、耳で聞いて書き写せる読み方に直す。
 * 例: `printf("%d\n", count);` → 「プリントエフ かっこ 文字列、パーセントディー バックスラッシュエヌ、カンマ カウント かっこ閉じ セミコロン」
 *
 * 記号は省略せずに名前で読む（学生が同じコードを書けるように）。文字列とコメントの中の日本語はそのまま読む。
 */
import { speakExponent, SUPERSCRIPT_CHARS } from './superscript'

/** よく出るキーワード・関数名。音声合成に任せると英字を1文字ずつ読んだりするので、読み方を決めておく */
const WORDS: Record<string, string> = {
  printf: 'プリントエフ',
  scanf: 'スキャンエフ',
  puts: 'プッツ',
  putchar: 'プットキャラ',
  getchar: 'ゲットキャラ',
  fgets: 'エフゲッツ',
  malloc: 'マロック',
  free: 'フリー',
  sizeof: 'サイズオブ',
  include: 'インクルード',
  define: 'デファイン',
  stdio: 'スタンダードアイオー',
  stdlib: 'スタンダードリブ',
  string: 'ストリング',
  math: 'マス',
  main: 'メイン',
  int: 'イント',
  char: 'キャラ',
  void: 'ボイド',
  double: 'ダブル',
  float: 'フロート',
  long: 'ロング',
  short: 'ショート',
  unsigned: 'アンサインド',
  const: 'コンスト',
  struct: 'ストラクト',
  typedef: 'タイプデフ',
  return: 'リターン',
  if: 'イフ',
  else: 'エルス',
  for: 'フォー',
  while: 'ホワイル',
  do: 'ドゥー',
  switch: 'スイッチ',
  case: 'ケース',
  default: 'デフォルト',
  break: 'ブレイク',
  continue: 'コンティニュー',
  NULL: 'ヌル',
  true: 'トゥルー',
  false: 'フォールス',
}

/** 読み方を決めてある言葉（予約語・関数名など）か */
export const isCodeWord = (word: string) => Object.hasOwn(WORDS, word)

/** 記号の読み方。長いものから順に当てる */
const OPERATORS: Record<string, string> = {
  '++': 'プラスプラス',
  '--': 'マイナスマイナス',
  '==': 'イコールイコール',
  '!=': 'ノットイコール',
  '<=': '小なりイコール',
  '>=': '大なりイコール',
  '&&': 'アンドアンド',
  '||': 'オアオア',
  '+=': 'プラスイコール',
  '-=': 'マイナスイコール',
  '*=': 'アスタリスクイコール',
  '/=': 'スラッシュイコール',
  '%=': 'パーセントイコール',
  '->': 'アロー',
  '=': 'イコール',
  '<': '小なり',
  '>': '大なり',
  '+': 'プラス',
  '-': 'マイナス',
  '*': 'アスタリスク',
  '/': 'スラッシュ',
  '%': 'パーセント',
  '&': 'アンド',
  '|': 'パイプ',
  '!': 'ノット',
  '^': 'ハット',
  '~': 'チルダ',
  '?': 'はてな',
  '(': 'かっこ',
  ')': 'かっこ閉じ',
  '{': '中かっこ',
  '}': '中かっこ閉じ',
  '[': '角かっこ',
  ']': '角かっこ閉じ',
  ';': 'セミコロン',
  ',': 'カンマ',
  ':': 'コロン',
  '.': 'ドット',
  '#': 'シャープ',
  _: 'アンダーバー',
}

/** 記号の並びの読み方（「&&」→「アンドアンド」、「[]」→「角かっこ」）。知らない記号はそのまま */
export const symbolName = (s: string) => {
  const sym = s.replace(/\s/g, '')
  return sym === '[]' ? '角かっこ' : sym === '{}' ? '中かっこ' : (OPERATORS[sym] ?? [...sym].map((c) => OPERATORS[c] ?? c).join(' '))
}

/** 英字1文字の読み方（%d の d や、変数 a など） */
const LETTERS: Record<string, string> = {
  a: 'エー', b: 'ビー', c: 'シー', d: 'ディー', e: 'イー', f: 'エフ', g: 'ジー', h: 'エイチ', i: 'アイ', j: 'ジェー',
  k: 'ケー', l: 'エル', m: 'エム', n: 'エヌ', o: 'オー', p: 'ピー', q: 'キュー', r: 'アール', s: 'エス', t: 'ティー',
  u: 'ユー', v: 'ブイ', w: 'ダブリュー', x: 'エックス', y: 'ワイ', z: 'ゼット',
}

/** 英字1文字の読み方（n →「エヌ」） */
export const letterName = (c: string) => LETTERS[c.toLowerCase()] ?? c

const spell = (s: string) => [...s].map(letterName).join('')

/** 文字列の中身。日本語はそのまま、書式（%d）とエスケープ（\n）は名前で読む */
export function stringBody(s: string): string {
  return s
    .replace(/\\(.)/g, (_, c: string) => ` バックスラッシュ${LETTERS[c.toLowerCase()] ?? c} `)
    .replace(/%(\d*(?:\.\d+)?)(l?[a-z])/gi, (_, width: string, conv: string) => ` パーセント${width.replace('.', 'ドット')}${spell(conv)} `)
}

/** 名前（変数名・関数名）。決まった読み方がなければ、1文字は英字の読み方、それ以外は音声合成に任せる */
export function identifier(name: string): string {
  if (WORDS[name]) return WORDS[name]
  if (name.includes('_')) return name.split('_').map((p) => (p ? identifier(p) : '')).join(' アンダーバー ')
  if (name.length === 1) return LETTERS[name.toLowerCase()] ?? name
  return name
}

const TOKEN = new RegExp(
  [
    String.raw`\/\/.*$`, // コメント
    String.raw`\/\*.*?(?:\*\/|$)`, // コメント（/* */）
    String.raw`["“”][^"“”]*["“”]?`, // 文字列（PDF だと “ ” になっていることがある）
    String.raw`['‘’](?:\\[0-7]{1,3}|\\.|[^'‘’])?['‘’]`, // 文字 'A'、'\0'
    String.raw`#\s*include\s*<[^>]*>`, // #include <stdio.h>
    String.raw`\.{3}|…`, // 省略の点
    String.raw`\+\+|--|==|!=|<=|>=|&&|\|\||[+\-*/%]=|->`,
    String.raw`[A-Za-z_]\w*`,
    String.raw`0x[0-9A-Fa-f]+`,
    String.raw`\d+(?:\.\d+)?`,
    `[${SUPERSCRIPT_CHARS}]+`, // 指数（「2¹⁰」の ¹⁰）
    String.raw`\s+`,
    String.raw`[\u3005-\u3007\u3040-\u30ff\u3400-\u9fff]+`, // 「for (初期化; 条件式; 更新式)」のような説明の日本語
    String.raw`.`,
  ].join('|'),
  'gy',
)

/** prose: コメントの中の日本語を読み方に直す関数（speechText.ts から渡す） */
export function codeLineToSpeech(line: string, prose: (s: string) => string = (s) => s): string {
  const words: string[] = []
  for (const { 0: tok, index } of line.matchAll(TOKEN)) {
    if (/^\s+$/.test(tok)) continue
    if (tok.startsWith('//')) words.push(`、コメント、${prose(tok.slice(2).replace(/`/g, '').trim())}、`)
    else if (tok.startsWith('/*')) words.push(`、コメント、${prose(tok.replace(/^\/\*|\*\/$/g, '').trim())}、`)
    else if (/^["“”]/.test(tok)) words.push(`文字列、${stringBody(tok.replace(/^["“”]|["“”]$/g, ''))}、`)
    else if (/^['‘’]/.test(tok)) {
      const c = tok.replace(/['‘’]/g, '')
      words.push(`文字 ${c.startsWith('\\') ? stringBody(c) : spell(c)}`)
    }
    else if (/^#\s*include/.test(tok)) {
      const header = tok.replace(/^#\s*include\s*<|>$/g, '')
      words.push(`シャープ インクルード ${header.split('.').map(identifier).join(' ドット ')}`)
    } else if (/^0x/.test(tok)) words.push(`ゼロエックス ${tok.slice(2)}`)
    else if (/^[A-Za-z_]/.test(tok)) words.push(identifier(tok))
    else if (/^\d/.test(tok)) words.push(tok)
    else if (SUPERSCRIPT_CHARS.includes(tok[0])) words.push(speakExponent(tok, letterName))
    // scanf の「&age」は「かつ」ではなく、場所を渡す印
    else if (tok === '&' && /[(,=]\s*$/.test(line.slice(0, index))) words.push('アンパサンド')
    else if (/^(?:\.{3}|…)$/.test(tok)) words.push('てんてんてん')
    else words.push(OPERATORS[tok] ?? tok)
  }
  const spoken = words.join(' ').replace(/\s*、\s*/g, '、').replace(/、+/g, '、').replace(/^、|、$/g, '')
  // 1行ごとに句点で区切る。次の行とくっついて読まれず、行の切れ目で少し間が空く
  return spoken ? `${spoken}。` : ''
}

/**
 * コードの行らしいか。文字列とコメントを除いた残りがほぼ英数字と記号で、C の書き方の特徴があるもの。
 * 「中括弧{ }を使う」のような日本語の説明文は、コードとして読まない
 */
export function looksLikeCode(line: string): boolean {
  // コメントだけの行。「コメント」と言って読み、次の行と分ける
  if (/^\s*(?:\/\/|\/\*)/.test(line)) return true
  const rest = line
    .replace(/\/\/.*$/, '')
    .replace(/\/\*.*?(?:\*\/|$)/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/["“”][^"“”]*["“”]?/g, '""')
    .trim()
  if (!rest) return false
  // 「----」のような、区切りの飾り
  if (/^[-=*_~\s]+$/.test(rest)) return false
  // 「while (式)」「for (式1; 式2; 式3)」のような書き方の説明も、コードとして読む
  if (/^\s*(if|for|while|switch)\s*\(/.test(rest)) return true
  // 「struct 構造体名 {」「型名 変数名;」のような、書き方の説明。日本語の文は「;」や「{」では終わらない
  if (/[;{]\s*$/.test(rest) && !/[。、]/.test(rest)) return true
  const ascii = rest.replace(/[^\x20-\x7e]/g, '').length / rest.length
  if (ascii < 0.9) return false
  return (
    /[;{}]\s*,?\s*$/.test(rest) ||
    /^(?:0x[0-9a-f]+\s*,?\s*)+$/i.test(rest) ||
    /^\s*(#\s*include|#\s*define|return\b|break;|continue;|case\b|default\s*:|else\b|do\b)/.test(rest) ||
    /\b(if|for|while|switch)\s*\(/.test(rest) ||
    /\b(printf|scanf|puts|main)\s*\(/.test(rest) ||
    /\+\+|--|==|!=|&&|\|\|/.test(rest)
  )
}
