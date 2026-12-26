import { looksLikeCode } from './codeSpeech'
import { bounds, type FlowHit } from './readingOrder'
import { toSpeakable } from './speechText'
import type { Box } from './textLayer'

/** 読み上げる文の一部と、読んでいる間に光らせる範囲 */
export type Segment = { text: string; box: Box | null }

/** 部分ごとに読み方に直してからつなぐ。つないだ文字列の何文字目からがどの部分かも返す */
export function joinSegments(segments: Segment[]) {
  const parts = segments.map((seg) => ({ ...seg, text: toSpeakable(seg.text) })).filter((seg) => seg.text)
  let joined = ''
  const starts: number[] = []
  for (const part of parts) {
    // 英数字どうしがくっつかないように、間に空白を入れる（日本語の間には入れない）
    if (/[A-Za-z0-9]$/.test(joined) && /^[A-Za-z0-9]/.test(part.text)) joined += ' '
    starts.push(joined.length)
    joined += part.text
  }
  return { parts, joined, starts }
}

/**
 * まとまりの i 行目のあとで、文が切れているか。ほかの行よりずっと短い行（題や見出し、箇条書きでない短い行）は、
 * 折り返しではなく、そこで終わっている。続けて読むと、次の行と 1 つの文に聞こえる。
 * 順に読むときは、行の並びと言葉からもっとくわしく調べてある（readingOrder.ts の breaks）ので、それを使う
 */
function endsShort(hit: FlowHit, i: number): boolean {
  if (i >= hit.lines.length - 1 || hit.boxes.length !== hit.lines.length) return false
  const line = hit.lines[i]
  if (looksLikeCode(line) || /[。．.、，,：:；;！？!?]\s*$/.test(line)) return false
  if (hit.breaks) return hit.breaks[i] ?? false
  // 矢印や番号で始まる行は、前の行の続きではない
  if (/^\s*(?:[→⇒➡※]|[①-⑳❶-❿]|[(（]\d+[)）]|例[)）:：])/.test(hit.lines[i + 1])) return true
  const all = bounds(hit.boxes)
  return hit.boxes[i].right - all.left < (all.right - all.left) * 0.75
}

/** 次の行がコードの、言葉の行（書式の「文 …」の次の「}」など）。続けて読むと、1 つの言葉に聞こえる */
const beforeCode = (lines: string[], i: number) =>
  i + 1 < lines.length && !looksLikeCode(lines[i]) && looksLikeCode(lines[i + 1]) && !/[。．.、，,：:；;！？!?]\s*$/.test(lines[i])

/** 「main.」と「c を開く」のように、点の所で折り返したファイル名を、次の行にまとめる（文の終わりの点と読まないように） */
function unsplitNames(lines: string[]): string[] {
  const out = [...lines]
  for (let i = 0; i + 1 < out.length; i++) {
    const name = /[A-Za-z0-9_]+\.$/.exec(out[i])?.[0]
    if (!name || name === out[i].trim() || !/^[a-z]{1,4}(?![A-Za-z0-9])/.test(out[i + 1]) || looksLikeCode(out[i])) continue
    out[i] = out[i].slice(0, -name.length)
    out[i + 1] = name + out[i + 1]
  }
  return out
}

/**
 * 文字のまとまりを読むときの部分（1行ずつ。読んでいる行を光らせる）。
 * AI が書き起こした式のまとまりは、行ごとに分けず、全体で 1 つの部分にする。
 * gist: 式や長いコードを、記号の代わりに意味で読む文（gists.ts）
 */
export function hitSegments(hit: FlowHit, prefix = '', gist = ''): Segment[] {
  const lines = unsplitNames(hit.lines)
  const segments: Segment[] = gist
    ? [{ text: gist, box: bounds(hit.boxes) }]
    : hit.formula
    ? [{ text: hit.formula.say || hit.formula.text, box: bounds(hit.boxes) }]
    : lines.map((line, i) => ({ text: endsShort(hit, i) || beforeCode(lines, i) ? `${line}。` : line, box: hit.boxes[i] ?? null }))
  if (prefix) segments.unshift({ text: prefix, box: null })
  return segments
}

/** 画面下に出す文字。日本語の文はつなげて読みやすくし、コードの行は PDF と同じく1行ずつ改行する */
export function displayText(hit: FlowHit): string {
  if (hit.formula) return hit.formula.text
  return hit.lines.reduce((acc, line, i) => {
    const breakHere = i > 0 && (looksLikeCode(line) || looksLikeCode(hit.lines[i - 1]) || endsShort(hit, i - 1))
    return acc + (breakHere ? '\n' : '') + line
  }, '')
}
