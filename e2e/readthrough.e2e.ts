import { expect, test, type AppDriver } from './support/app.ts'
import { ndjson } from './support/mockApi.ts'
import { makePdf, type Item } from './support/pdfs.ts'

// ページを通して読むときの、順番・区切り・読み落とし・くり返し・意味での読み方。資料の中身はどれも、このテストのために作ったもの

const t = (text: string, x: number, y: number, size = 24): Item => ({ text, x, y, size })
const title = (s: string) => t(s, 60, 40, 36)

/** 行の一覧から、文字で始まる行の番号（1 から）を探す */
type Line = { text: string }
const at = (lines: Line[], text: string) => lines.findIndex((l) => l.text.replace(/\s/g, '').startsWith(text.replace(/\s/g, '')))
/** 読む順の答え。'F0' は図、配列は続けて読む行 */
const plan = (lines: Line[], ...order: (string | string[])[]) =>
  order.map((o) => (typeof o === 'string' && /^F\d$/.test(o) ? { figure: Number(o[1]) } : { lines: [o].flat().map((s) => at(lines, s)) }))
const info = (extra: object) => ({ body: { figures: [], summary: '', title: [], reading: [], ...extra } })

/** ページの始めから終わりまで、通して読む */
async function readPage(app: AppDriver) {
  const from = (await app.heard()).length
  await app.next()
  await expect.poll(async () => (await app.heard()).slice(from).map((h) => h.text).join(''), { timeout: 20000 }).toContain('このページはここまでです')
  await app.waitQuiet()
  return (await app.heard()).slice(from).map((h) => h.text).slice(0, -1)
}
const speakable = (app: AppDriver, text: string) =>
  app.page.evaluate(async (s) => ((await import('/src/lib/speechText.ts' as string)) as { toSpeakable: (s: string) => string }).toSpeakable(s), text)

test.beforeEach(async ({ app }) => {
  await app.page.evaluate(() => localStorage.setItem('autoRead', 'on'))
  await app.page.reload()
  await app.fake((e) => void (e.charMs = 5))
  app.api.set('/api/figures', info({}))
})

test('1 行を左右に分けて書いた所で、同じ所をくり返さずに最後まで読む', async ({ app }) => {
  await app.open(makePdf([{ items: [title('左右の行'), t('甲の名前                    乙の名前', 60, 200), t('最後の行です。', 60, 400)] }]))
  const all = (await readPage(app)).join('｜')
  expect.soft(all.match(/乙の名前/g)).toHaveLength(1)
  expect(all).toContain('最後の行です')
})

test('AI の答えた順に読み、続く行は 1 つの文にし、答えにない行も必ず読む', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    // 先に読むものが、右の段に置いてある
    return info({ title: [at(l, '畑の話')], reading: plan(l, '畑の話', ['始めの文は', '二行に続く'], '始めの終わり', '次の始まり', '次の終わり') })
  })
  await app.open(
    makePdf([{ items: [title('畑の話'), t('次の始まりです。', 60, 200), t('次の終わりです。', 60, 290), t('始めの文はここから', 560, 200), t('二行に続く。', 560, 232), t('始めの終わりです。', 560, 290), t('挙げ忘れた行です。', 60, 420)] }]),
  )
  const all = (await readPage(app)).join('｜')
  expect.soft(all).toContain('始めの文はここから二行に続く。')
  expect(all.replace(/[｜。]/g, '')).toMatch(/畑の話.*始めの文は.*始めの終わり.*次の始まり.*次の終わり/)
  expect.soft(all).toContain('挙げ忘れた行です')
})

test('題のないページの要点は、本文の途中に割り込ませない', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return { ...info({ summary: 'ページの要点です。', title: [], reading: plan(l, '前のページの続きで,', '後半の文です。') }), delay: 4000 }
  })
  await app.fake((e) => void (e.charMs = 150))
  await app.open(makePdf([{ items: [t('前のページの続きで,', 60, 40, 30), t('後半の文です。', 60, 200, 30)] }]))
  const heard = (await readPage(app)).join('｜')
  expect(heard, '最初の文と次の文の間').not.toMatch(/続きで.*要点.*後半/)
  expect(heard).toContain('後半の文です')
})

test('最初のまとまりを読んでいる間に順番が分かっても、飛ばさず、2 回読まない', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return { ...info({ title: [at(l, '小さな題')], reading: plan(l, '小さな題', '右上の注', '本文の一'), summary: '' }), delay: 3200 }
  })
  await app.fake((e) => void (e.charMs = 150))
  await app.open(makePdf([{ items: [t('右上の注ですが,', 520, 30, 30), t('小さな題', 60, 90, 30), t('本文の一です。', 60, 250, 30)] }]))
  const all = (await readPage(app)).join('｜')
  for (const s of ['右上の注', '小さな題', '本文の一']) expect.soft(all.match(new RegExp(s, 'g')), s).toHaveLength(1)
})

const SPEED = 'v = d / t = 60 / 3 = 20'
const speedPage = () => makePdf([{ items: [title('速さ'), t(SPEED, 60, 200), t('次の話です。', 60, 400)] }])
const speedMath = (c: { body: any }) => ({ body: { items: [{ lines: [at(c.body.lines, SPEED)], text: '$v=\\frac{d}{t}=\\frac{60}{3}=20$', say: '' }] } })

test('式は、順に読むときは意味で、押したときは記号どおりに読む', async ({ app }) => {
  app.api.set('/api/math', speedMath)
  app.api.set('/api/gist', { body: { says: ['速さの計算です。60を3で割って、20です。'] } })
  await app.open(speedPage())
  const all = (await readPage(app)).join('')
  expect.soft(all).toContain('速さの計算です。60を3で割って、20です。')
  expect.soft(all).not.toContain('イコール')
  await app.press(0.15, 0.4)
  await app.waitHeard(/ブイ イコール/)
  expect((await app.state()).text, '画面には正確な式').toContain('60/3')
})

for (const [name, reply] of [
  ['元の式にない数が入っていた', { body: { says: ['速さの計算です。90を3で割って、30です。'] } }],
  ['作れなかった', { status: 500, body: { error: 'だめ' } }],
] as const)
  test(`意味で読む文が使えないとき（${name}）は、記号どおりに読む`, async ({ app }) => {
    app.api.set('/api/math', speedMath)
    app.api.set('/api/gist', reply)
    await app.open(speedPage())
    const all = (await readPage(app)).join('')
    expect(all).toContain('ブイ イコール')
    expect(all).not.toContain('90')
    expect(all).toContain('次の話です')
    if (name === '作れなかった') expect(app.api.of('/api/gist').length, '失敗しても、続けて何度も聞かない').toBe(1)
  })

test('意味で聞く式がないときは、AI に聞かない', async ({ app }) => {
  const line = '朝 → 昼'
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: [at(c.body.lines, line)], text: '朝 → 昼', say: '朝から昼' }] } }))
  await app.open(makePdf([{ items: [title('一日'), t('y = 2 ^ x', 60, 300), t(line, 60, 200)] }]))
  await readPage(app)
  expect(app.api.of('/api/gist').every((c) => c.body.items.length > 0)).toBe(true)
})

test('コードは意味で読み、意味の文が作れなければ、終わりの「}」とコメントまで読む', async ({ app }) => {
  app.api.set('/api/gist', { body: { says: ['1から5まで足して、合計を表示します。'] } })
  const code = ['int sum = 0;', 'for (int k = 1; k <= 5; k++) {', '    sum += k;', '}', 'printf("%d", sum);']
  await app.open(
    makePdf([
      { items: [title('合計'), ...code.map((l, i) => t(l, l.startsWith(' ') ? 110 : 60, 150 + i * 30))] },
      { items: [title('短い形'), t('while (k < 3) {', 60, 150), t('k++; // 1つ進める', 120, 180), t('}', 60, 210), t('// ここに書く', 60, 330), t('return 0;', 60, 360)] },
    ]),
  )
  const long = (await readPage(app)).join('')
  expect.soft(long).toContain('1から5まで足して')
  expect.soft(long).not.toContain('セミコロン')
  app.api.set('/api/gist', { body: { says: [] } })
  await app.button('次のページ').click()
  const short = (await readPage(app)).join('')
  expect.soft(short).toMatch(/ホワイル.*コメント、1つ進める。中かっこ閉じ。/)
  expect.soft(short).toMatch(/コメント、ここに書く。リターン 0/)
})

test('矢印の入った文は、意味の言葉で読む。直せなければ「矢印」と言う', async ({ app }) => {
  const page = () => makePdf([{ items: [title('手続き'), t('書類が足りない → 窓口に戻る', 60, 200)] }])
  app.api.set('/api/math', { body: { items: [] } })
  app.api.set('/api/gist', { body: { says: ['書類が足りない場合は、窓口に戻る。'] } })
  await app.open(page())
  expect((await readPage(app)).join('')).toContain('書類が足りない場合は、窓口に戻る')
  expect(await speakable(app, '書類が足りない → 窓口に戻る')).toBe('書類が足りない、矢印、窓口に戻る')
})

test('記号を、前後に合わせて読む', async ({ app }) => {
  for (const [from, to] of [
    ['Tip → 先に保存する', 'Tip、先に保存する'],
    ['→ 新しい順に並べる', '新しい順に並べる'],
    ['重み-2の矢印', '重み マイナス 2の矢印'],
    ['導入-1', '導入-1'],
    ['人数は1,300人.次に,数を調べる.', '人数は1,300人。次に、数を調べる。'],
    ['設定 > 表示 > 文字の大きさ', '設定、表示、文字の大きさ'],
    ['第3回:練習(10/8)', '第3回:練習(10月8日)'],
    ['何通り????', '何通り?'],
    ['2025/4/8', '2025年4月8日'],
    ['----', ''],
    ['Pr(雨|曇) = 0.6', '曇のときの雨の確率 イコール 0.6'],
    ['大文字の X と小文字の x', '大文字のエックス と小文字の x'],
    ['printf("%.1f", x);', 'プリントエフ かっこ 文字列、パーセントドット1エフ、カンマ エックス かっこ閉じ セミコロン。'],
    ['scanf("%d", &n);', 'スキャンエフ かっこ 文字列、パーセントディー、カンマ アンパサンド エヌ かっこ閉じ セミコロン。'],
  ])
    expect.soft(await speakable(app, from), from).toBe(to)
})

test('長い文は、かっこの中や数の途中では区切らない', async ({ app }) => {
  app.api.set('/api/figures', (c) => info({ title: [0], reading: [{ lines: (c.body.lines as Line[]).map((_, i) => i).slice(1) }] }))
  await app.open(makePdf([{ items: [title('区切り'), t('参加した人は全部で1,300人で,そのうち半分が(東の町,西の町,', 60, 200, 20), t('北の町)から来ていて,残りは近くに住んでいる.', 60, 226, 20)] }]))
  const parts = await readPage(app)
  expect.soft(parts.join('')).toContain('1,300人')
  for (const p of parts) {
    expect.soft((p.match(/[(（]/g) ?? []).length, p).toBe((p.match(/[)）]/g) ?? []).length)
    expect.soft(p, p).not.toMatch(/1,$/)
  }
})

test('図を説明させるとき、図の中の字と位置を渡し、隣の図の範囲までは広げない', async ({ app }) => {
  const left = { left: 0.05, top: 0.3, right: 0.3, bottom: 0.7 }
  const right = { left: 0.36, top: 0.3, right: 0.6, bottom: 0.7 }
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return info({ title: [0], figures: [{ kind: 'diagram', box: left, labels: [at(l, '左札')] }, { kind: 'diagram', box: right, labels: [at(l, '右札')] }], reading: [{ lines: [0] }, { figure: 0 }, { figure: 1 }] })
  })
  await app.open(makePdf([{ items: [title('二つの図'), { rect: [60, 170, 220, 200] }, { rect: [350, 170, 220, 200] }, t('左札', 100, 250), t('右札', 380, 250)] }]))
  await readPage(app)
  const asked = app.api.of('/api/explain').map((c) => c.body)
  expect(asked).toHaveLength(2)
  for (const b of asked) {
    const isLeft = b.target.left < 0.2
    expect.soft(b.target.right - b.target.left).toBeLessThan(0.3)
    expect.soft(b.words.map((w: Line) => w.text)).toEqual([isLeft ? '左札' : '右札'])
  }
})

test('題や本文の折り返しは、AI の答えた組がずれていても、上から下の順につなげて読む', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return info({ title: [at(l, '港の話')], reading: plan(l, '港の話', '着くので早めに出', ['朝早くに出た船は昼までに']) })
  })
  await app.open(makePdf([{ items: [title('港の話'), t('朝早くに出た船は昼までに向こうの島の港へ', 60, 200), t('着くので早めに出かけます。', 60, 232)] }]))
  const all = (await readPage(app)).join('')
  expect(all).toContain('朝早くに出た船は昼までに向こうの島の港へ着くので早めに出かけます')
})

test('箇条書きの項目は、AI が 1 つの組と答えても、1 つの文につなげない', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return info({ title: [at(l, '持ち物')], reading: [{ lines: [at(l, '持ち物')] }, { lines: l.map((_, i) => i).filter((i) => i !== at(l, '持ち物')) }] })
  })
  await app.open(makePdf([{ items: [title('持ち物'), t('• 青い水筒', 60, 180), t('• 古い地図', 60, 212), t('• 赤い手袋', 60, 244)] }]))
  const all = (await readPage(app)).join('｜')
  for (const s of ['青い水筒', '古い地図', '赤い手袋']) expect.soft(all).toContain(s)
  expect(all).not.toMatch(/水筒\s*古い|地図\s*赤い/)
})

test('図の上にある見出しは、AI が図を先と答えても、図より先に読む', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return info({
      title: [at(l, '工場')],
      figures: [{ kind: 'diagram', box: { left: 0.08, top: 0.45, right: 0.6, bottom: 0.85 }, labels: [] }],
      reading: [{ lines: [at(l, '工場')] }, { figure: 0 }, { lines: [at(l, '箱が流れる順番')] }],
    })
  })
  await app.open(makePdf([{ items: [title('工場'), t('箱が流れる順番を見てみよう。', 60, 190), { rect: [80, 260, 400, 180] }] }]))
  const all = (await readPage(app)).join('')
  expect(all.indexOf('順番を見て')).toBeGreaterThan(-1)
  expect(all.indexOf('順番を見て')).toBeLessThan(all.indexOf('図のひとことです'))
  expect(all).toContain('図のひとことです')
})

test('意味で読んだ式のあとに、文の残りの切れ端だけを読まない', async ({ app }) => {
  const line = 'v = d / t = 60 / 3 = 20'
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: [at(c.body.lines, line)], text: '$v=\\frac{d}{t}=\\frac{60}{3}=20$', say: '' }] } }))
  app.api.set('/api/gist', (c) => ({ body: { says: (c.body.items as unknown[]).map(() => '60を3で割ると、速さは20になる。') } }))
  await app.open(makePdf([{ items: [title('速さ'), t(line, 60, 200), t('となる。', 60, 232), t('次の話です。', 60, 400)] }]))
  const parts = await readPage(app)
  expect(parts.join('')).toContain('次の話です')
  expect(parts.filter((p) => /^となる/.test(p.trim()))).toEqual([])
})

test('要点は、AI が題の答えに本文まで入れていても、題のすぐ次に言う', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return info({ summary: 'この話の要点です。', title: [at(l, '市場の話'), at(l, '•魚を売る店')], reading: plan(l, '市場の話', '•魚を売る店', '•花を売る店') })
  })
  await app.fake((e) => void (e.charMs = 60))
  await app.open(makePdf([{ items: [title('市場の話'), t('• 魚を売る店', 60, 220), t('• 花を売る店', 60, 300)] }]))
  const all = (await readPage(app)).join('')
  expect(all).toMatch(/市場の話.*要点です.*魚を売る店.*花を売る店/)
})

test('同じ PDF を開き直しても、読む順は変わらない', async ({ app }) => {
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    // 要点が空の答えは、端末に覚えない
    return info({ summary: '畑の要点です。', title: [at(l, '畑の話')], reading: plan(l, '畑の話', '先に読む文', '後で読む文') })
  })
  const pdf = makePdf([{ items: [title('畑の話'), t('後で読む文です。', 60, 200), t('先に読む文です。', 60, 330)] }])
  await app.open(pdf)
  const first = (await readPage(app)).join('')
  expect.soft(first).toMatch(/先に読む文.*後で読む文/)
  await app.page.reload()
  await app.fake((e) => void (e.charMs = 5))
  await app.open(pdf)
  expect((await readPage(app)).join('')).toBe(first)
  expect(app.api.of('/api/figures'), '覚えた答えを使う').toHaveLength(1)
})

test('文の切れ目の読点で区切り、並びの途中では区切らない', async ({ app }) => {
  await app.open(makePdf([{ items: [title('荷物'), t('朝の9時に受付へ届いた荷物は全部で3つあり、大きい順に並べると赤、青、緑の箱になります。', 40, 200, 16)] }]))
  const parts = await readPage(app)
  expect.soft(parts.join('')).toContain('赤、青、緑の箱になります')
  for (const p of parts) expect.soft(p.trim(), p).not.toMatch(/[赤青]、$/)
})

test('同じ言葉で始まる行の並びは、1 行ずつ区切る', async ({ app }) => {
  await app.open(makePdf([{ items: [title('入力の例'), t('3以上の数を入れてください: 1', 60, 200), t('3以上の数を入れてください: 2', 60, 230), t('3以上の数を入れてください: 7', 60, 260), t('正しい数です', 60, 290)] }]))
  const parts = await readPage(app)
  for (const n of [1, 2, 7]) expect.soft(parts.some((p) => new RegExp(`ください: ?${n}。?$`).test(p.trim())), `${n}: ${parts.join('｜')}`).toBe(true)
})

test('書き起こしに隣の行の文まで入っていても、同じ文を 2 回読まない', async ({ app }) => {
  const [near, eq] = ['次の問いに答えて数の表を作ってみよう。', 'a = 3 として考える。']
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: [at(c.body.lines, eq)], text: `${near}\n$a = 3$ として考える。`, say: '' }] } }))
  await app.open(makePdf([{ items: [title('数の表'), t(near, 60, 200), t(eq, 60, 270)] }]))
  const all = (await readPage(app)).join('')
  expect(all.match(/数の表を作ってみよう/g)).toHaveLength(1)
  expect(all).toContain('として考える')
})

test('見出しと何本かの式が 1 つに書き起こされていたら、1 本ずつ聞いて、全部読む', async ({ app }) => {
  const lines = ['2. それぞれの面積は?', 'A = 3 × 4 + 1 = 13', 'B = 5 × 6 + 1 = 31']
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: lines.map((l) => at(c.body.lines, l)), text: `${lines[0]}\n$A = 3 \\times 4 + 1 = 13$\n$B = 5 \\times 6 + 1 = 31$`, say: '' }] } }))
  // まとめて聞かれたときは、1 本目だけを答える
  app.api.set('/api/gist', (c) => ({ body: { says: (c.body.items as Line[]).map((it) => (it.text.includes('13') ? '3と4を掛けて1を足し、13です。' : '5と6を掛けて1を足し、31です。')) } }))
  await app.open(makePdf([{ items: [title('面積'), t(lines[0], 60, 200), t(lines[1], 60, 235), t(lines[2], 60, 270)] }]))
  const all = (await readPage(app)).join('')
  expect(all).toMatch(/それぞれの面積は.*13です.*31です/)
})

test('意味で読む文が、文の言葉をほとんど落としていたら使わない', async ({ app }) => {
  const line = '値段 p = 5 と個数 n = 2 の積を合計金額と呼ぶ。'
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: [at(c.body.lines, '値段')], text: '値段 $p = 5$ と個数 $n = 2$ の積 $p \\times n = 10$ を合計金額と呼ぶ。', say: '' }] } }))
  app.api.set('/api/gist', { body: { says: ['5と2を掛けて10です。'] } })
  await app.open(makePdf([{ items: [title('買い物'), t(line, 60, 200)] }]))
  expect((await readPage(app)).join('')).toContain('合計金額と呼ぶ')
})

for (const [text, bad] of [
  ['この図は、3つの池が細い川でつながった形です。', /^この図は、$/],
  ['南は深さ12m、北は深さ7m、西は深さ9m、東は深さ3mです。', /(?:北|西|東)は$/],
] as const)
test(`図の説明の出だしを、切れの悪い所で切らない（${text.slice(0, 5)}）`, async ({ app }) => {
  const box = { left: 0.1, top: 0.4, right: 0.6, bottom: 0.8 }
  app.api.set('/api/figures', (c) => info({ title: [at(c.body.lines, '水の道')], figures: [{ kind: 'diagram', box, labels: [] }], reading: [{ lines: [0] }, { figure: 0 }] }))
  app.api.set('/api/explain', () => {
    const s = { kind: 'diagram', summary: '水が流れる図です。', bbox: box }
    const step = { text, box }
    return { chunks: [{ data: ndjson({ type: 'summary', ...s }) }, { data: ndjson({ type: 'step', ...step }) }, { wait: 1500, data: ndjson({ type: 'done', ...s, steps: [step] }) }] }
  })
  await app.page.evaluate(() => localStorage.setItem('autoDetail', 'on'))
  await app.page.reload()
  await app.fake((e) => void (e.charMs = 5))
  await app.open(makePdf([{ items: [title('水の道'), { rect: [100, 220, 460, 200] }] }]))
  const parts = await readPage(app)
  expect(parts.join('').replace(/\s/g, '')).toContain(text.slice(-8, -1))
  for (const p of parts) expect.soft(p.trim(), p).not.toMatch(bad)
})

test('何文も続く段落は、式のある文だけを聞き、ほかの文は落とさずに読む', async ({ app }) => {
  const lines = ['箱の重さを a = 3 × 4 + 5 = 17 とする。', 'この重さを基準の値と呼ぶ。']
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: [at(c.body.lines, '箱の重さ'), at(c.body.lines, 'この重さ')], text: '箱の重さを $a = 3 \\times 4 + 5 = 17$ とする。この重さを基準の値と呼ぶ。', say: '' }] } }))
  app.api.set('/api/gist', (c) => ({ body: { says: (c.body.items as Line[]).map(() => '箱の重さは、3と4を掛けて5を足した17です。') } }))
  await app.open(makePdf([{ items: [title('箱'), t(lines[0], 60, 200), t(lines[1], 60, 235)] }]))
  const all = (await readPage(app)).join('')
  expect(all).toContain('5を足した17です')
  expect(all).toContain('基準の値と呼ぶ')
  expect(app.api.of('/api/gist').flatMap((c) => c.body.items as Line[]).map((it) => it.text).join('')).not.toContain('基準の値')
})

test('番号だけ挙げて中身を書いていない式は、その所だけを書き起こし直して読む', async ({ app }) => {
  const [eq, prose] = ['s = p × q + 40', '荷物の数を p = 2 として考える。']
  // 上の式の行も書いたと答えているのに、文しか書いていない
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: [at(c.body.lines, eq), at(c.body.lines, prose)], text: '荷物の数を $p = 2$ として考える。', say: '' }] } }))
  app.api.set('/api/read', { body: { text: '$s = p \\times q + 40$' } })
  await app.open(makePdf([{ items: [title('荷物'), t(eq, 60, 180), t(prose, 60, 250)] }]))
  const all = (await readPage(app)).join('')
  expect(all).toMatch(/エス イコール .*40.*荷物の数/)
})

test('数だけの計算は、AI に意味を聞かずに、そのまま読む', async ({ app }) => {
  const line = '0.12 = 0.3 × 0.4'
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: [at(c.body.lines, line)], text: '$0.12 = 0.3 \\times 0.4 = 0.6 \\times 0.2$', say: '' }] } }))
  app.api.set('/api/gist', (c) => ({ body: { says: (c.body.items as Line[]).map(() => 'はじめの部屋から次の部屋へ進む計算です。') } }))
  await app.open(makePdf([{ items: [title('計算'), t(line, 60, 200)] }]))
  const all = (await readPage(app)).join('')
  expect(all).toContain('0.3 かける 0.4')
  expect(all).not.toContain('部屋')
})

test('表の目盛りの「・・・ 11 12」を箇条書きの見出しとみなして、図のあとで読まない', async ({ app }) => {
  const cells = [t('0 1 2', 80, 230, 18), t('・・・ 11 12', 330, 230, 18), t('掃除当番4', 330, 256, 18), ...[0, 1, 2, 3, 4, 5, 6].map((i) => t(`赤${i}`, 80 + i * 60, 330, 18))]
  app.api.set('/api/figures', (c) => {
    const l = c.body.lines as Line[]
    return info({
      title: [at(l, '当番の表')],
      figures: [{ kind: 'diagram', box: { left: 0.05, top: 0.38, right: 0.62, bottom: 0.72 }, labels: l.map((_, i) => i).filter((i) => i !== at(l, '当番の表') && !l[i].text.includes('11')) }],
      reading: [{ lines: [at(l, '当番の表')] }, { figure: 0 }],
    })
  })
  await app.open(makePdf([{ items: [title('当番の表'), { rect: [50, 215, 540, 170] }, ...cells] }]))
  const all = (await readPage(app)).join('')
  expect(all).toContain('図のひとことです')
  expect(all).not.toMatch(/11 ?12|掃除当番/)
})
