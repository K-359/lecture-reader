import { looksLikeCode } from './codeSpeech'
import { bounds } from './readingOrder'
import { toSpeakable } from './speechText'
import type { Box, TextHit } from './textLayer'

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
 * 折り返しではなく、そこで終わっている。続けて読むと、次の行と 1 つの文に聞こえる
 */
function endsShort(hit: TextHit, i: number): boolean {
  if (i >= hit.lines.length - 1 || hit.boxes.length !== hit.lines.length) return false
  const line = hit.lines[i]
  if (looksLikeCode(line) || /[。．.、，,：:；;！？!?]\s*$/.test(line)) return false
  const all = bounds(hit.boxes)
  return hit.boxes[i].right - all.left < (all.right - all.left) * 0.75
}

/**
 * 文字のまとまりを読むときの部分（1行ずつ。読んでいる行を光らせる）。
 * AI が書き起こした式のまとまりは、行ごとに分けず、全体で 1 つの部分にする
 */
export function hitSegments(hit: TextHit, prefix = ''): Segment[] {
  const segments: Segment[] = hit.formula
    ? [{ text: hit.formula.say || hit.formula.text, box: bounds(hit.boxes) }]
    : hit.lines.map((line, i) => ({ text: endsShort(hit, i) ? `${line}。` : line, box: hit.boxes[i] ?? null }))
  if (prefix) segments.unshift({ text: prefix, box: null })
  return segments
}

/** 画面下に出す文字。日本語の文はつなげて読みやすくし、コードの行は PDF と同じく1行ずつ改行する */
export function displayText(hit: TextHit): string {
  if (hit.formula) return hit.formula.text
  return hit.lines.reduce((acc, line, i) => {
    const breakHere = i > 0 && (looksLikeCode(line) || looksLikeCode(hit.lines[i - 1]) || endsShort(hit, i - 1))
    return acc + (breakHere ? '\n' : '') + line
  }, '')
}
