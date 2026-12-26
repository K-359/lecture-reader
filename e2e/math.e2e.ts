import { expect, test } from './support/app.ts'
import { ndjson } from './support/mockApi.ts'
import { makePdf, type Item } from './support/pdfs.ts'

// 数式のある資料で、前に見つけて直した不具合。式はどれも、このテストのために作ったもの

const t = (text: string, x: number, y: number, size = 24): Item => ({ text, x, y, size })
const title = (s: string) => t(s, 60, 40, 36)
const noFigures = { body: { figures: [], summary: '' } }

async function said(app: any, act: () => Promise<unknown>) {
  const from = (await app.heard()).length
  await act()
  await expect.poll(async () => (await app.heard()).length, { timeout: 6000 }).toBeGreaterThan(from)
  await app.waitQuiet()
  return (await app.heard()).slice(from).map((h: any) => h.text).join('｜') as string
}

/** ▼ を n 回押して、読んだ文を 1 回ずつ返す */
async function steps(app: any, n: number) {
  const out: string[] = []
  for (let i = 0; i < n; i++) out.push(await said(app, () => app.next()))
  return out
}

const shown = (app: any): Promise<string> => app.page.locator('.reader-text').innerText()

test.beforeEach(async ({ app }) => {
  app.api.set('/api/figures', noFigures)
  await app.fake((e: any) => {
    e.charMs = 5
  })
})

/** 式の書き起こし（LaTeX）を、画面の中の部品で声と画面の文字にする */
const convert = (app: any, text: string) =>
  app.page.evaluate(async (s: string) => {
    const { markMath, showMarked } = await import('/src/lib/mathText.ts' as string)
    const { toSpeakable } = await import('/src/lib/speechText.ts' as string)
    return { say: toSpeakable(markMath(s)) as string, show: showMarked(markMath(s)) as string }
  }, text) as Promise<{ say: string; show: string }>

test('分数・行列・場合分け・総和・偏微分を、範囲が分かる読み方にする', async ({ app }) => {
  const S = String.raw
  const half = await convert(app, S`$\frac{1}{3}k$`)
  expect.soft(half.say).toContain('3分の1')
  expect.soft((await convert(app, S`$\frac{a+b}{c-1}$`)).say).toMatch(/分子は、エー プラス ビー、分母は、シー マイナス 1、分数おわり/)
  expect.soft((await convert(app, S`$\begin{pmatrix}5&6\\7&8\end{pmatrix}$`)).say).toMatch(/2行2列の行列、1行目、5、6、2行目、7、8、行列おわり/)
  expect.soft((await convert(app, S`$\begin{pmatrix}5\\6\end{pmatrix}$`)).say).toMatch(/縦ベクトル、上から、5、6/)
  // 値と条件が逆に聞こえないよう、条件を先に言う
  expect.soft((await convert(app, S`$\begin{cases}1&(k>4)\\0&(k\le 4)\end{cases}$`)).say).toMatch(/ケー 大なり 4 のとき、1、.*ケー 小なりイコール 4 のとき、0/)
  expect.soft((await convert(app, S`$\sum_{i=1}^{m}a_i$`)).say).toMatch(/総和、アイ が 1 から エム まで、エー アイ/)
  expect.soft((await convert(app, S`$\frac{\partial L}{\partial a_2}$`)).say).toMatch(/エル を エー 2 で偏微分/)
  expect.soft((await convert(app, S`$A^\top a$`)).say).toMatch(/大文字のエーの転置 エー/)
  expect.soft((await convert(app, S`$b'^\top b$`)).say).toMatch(/ビーダッシュの転置 ビー/)
  expect.soft((await convert(app, S`$a_d + a_D$`)).say).toMatch(/エー ディー プラス エー 大文字のディー/)
  expect.soft((await convert(app, S`$A \xrightarrow{g} B$`)).say).toMatch(/ジー の矢印/)
  expect.soft((await convert(app, S`$(7\ 8\ 9)$`)).show).toBe('(7 8 9)')
  expect.soft((await convert(app, S`$a_1^2 + \hat{b}$`)).show).toBe('a₁² + b̂')
})

test('AI の返事で化けた \\frac と、$ の付け忘れを直す。文の中の「$」は式とみなさない', async ({ app }) => {
  expect.soft((await convert(app, '$\frac{1}{4}$')).say).toContain('4分の1')
  expect.soft((await convert(app, '$ageq b$')).show).toBe('a ≥ b')
  expect.soft((await convert(app, 'a_i を求める')).say).toMatch(/^エー アイ を求める/)
  // 条件付き確率と、文の中の大文字・小文字
  const given = await app.page.evaluate(async () => (await import('/src/lib/speechText.ts' as string)).toSpeakable('P(赤|青)の値') as string)
  expect.soft(given).toBe('青のときの赤の確率の値')
  const cases = await app.page.evaluate(async () => {
    const { markBareMath, markMath } = await import('/src/lib/mathText.ts' as string)
    return (await import('/src/lib/speechText.ts' as string)).toSpeakable(markBareMath(markMath('値をy[k]、変数をY[k]とする'))) as string
  })
  expect.soft(cases).toMatch(/値をワイ|値を ワイ/)
  expect.soft(cases).toContain('大文字のワイ')
  const dollars = await app.page.evaluate(async () => (await import('/src/lib/speechText.ts' as string)).toSpeakable('値段は$100から$200まで') as string)
  expect.soft(dollars).toContain('$100')
})

/** 「k =」の右に縦ベクトル (5, 6)、その下に文。化けた添え字も混ざっている */
const vectorPage = () =>
  makePdf([{ items: [title('ベクトルの話'), t('k! =', 60, 170), t('5', 135, 150), t('6', 135, 186), t('"#', 160, 168, 16), t('答えの求め方を説明します。', 60, 330)] }])

/** 送られた行の一覧から、text に合う行の番号 */
const numbers = (lines: any[], ...texts: string[]) => lines.flatMap((l, i) => (texts.includes(l.text) ? [i] : []))

test('ばらばらに取り出された式を、1 つのまとまりとして 1 回だけ読む', async ({ app }) => {
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: numbers(c.body.lines, 'k! ="#', 'k! =', '5', '6', '"#'), text: String.raw`$k_1=\begin{pmatrix}5\\6\end{pmatrix}$`, say: '' }] } }))
  await app.open(vectorPage())
  const all = await steps(app, 3)
  expect.soft(all[0]).toContain('ベクトルの話')
  expect.soft(all[1]).toMatch(/ケー 1 イコール、縦ベクトル、上から、5、6/)
  expect.soft(all[2]).toContain('答えの求め方')
  await app.prev()
  await expect.poll(() => shown(app)).toBe('k₁ = [5 ； 6]')
})

test('式を押したとき、ページ全体の書き起こしがまだなら、そこだけを画像から読む。化けた字は読まない', async ({ app }) => {
  app.api.set('/api/math', { delay: 9000, body: { items: [] } })
  app.api.set('/api/read', { delay: 100, body: { text: String.raw`$k_1=\begin{pmatrix}5\\6\end{pmatrix}$` } })
  await app.open(vectorPage())
  const text = await said(app, () => app.press(0.145, 0.33))
  expect.soft(text).toMatch(/縦ベクトル、上から、5、6/)
  expect.soft(app.api.of('/api/read')[0].body.region, '囲んだ範囲をすべて書き起こさせる').toBe(true)
  expect.soft(await shown(app)).not.toContain('!')
})

test('式の中の字のない所（分数の線のあたりなど）を押しても、その式を読む', async ({ app }) => {
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: numbers(c.body.lines, 'k =', '7', '9'), text: String.raw`$k=\frac{7}{9}$`, say: '' }] } }))
  await app.open(makePdf([{ items: [title('分数の話'), t('k =', 60, 200, 40), t('7', 300, 150, 40), t('9', 300, 290, 40)] }]))
  await expect.poll(() => app.api.of('/api/math').length, { timeout: 4000 }).toBe(1)
  expect(await said(app, () => app.press(0.2, 0.47))).toMatch(/ケー イコール 9分の7/)
  expect(app.api.of('/api/explain')).toHaveLength(0)
})

test('「=」で何段も続く式の途中を AI が書き忘れたら、段ごとに書き起こし直す', async ({ app }) => {
  const rows = ['A + 2 = 5', '= 6 + 1', '= 8 + 3']
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: numbers(c.body.lines, ...rows), text: '$A+2=5$', say: '' }] } }))
  app.api.set('/api/read', (_c, n) => ({ body: { text: ['$A+2=5$', '$=6+1$', '$=8+3$'][n % 3] } }))
  await app.open(makePdf([{ items: [title('続く計算'), ...rows.map((s, i) => t(s, 60, 170 + i * 90))] }]))
  const all = (await steps(app, 4)).join('｜')
  expect.soft(all).toContain('イコール 6 プラス 1')
  expect.soft(all).toContain('イコール 8 プラス 3')
})

test('前置きの言葉だけを書いて、その下の式を書き忘れたら、式も読む', async ({ app }) => {
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: numbers(c.body.lines, '両辺を割ると', 'A + 1 = 9'), text: '両辺を$3$で割ると', say: '' }] } }))
  app.api.set('/api/read', { body: { text: '$A+1=9$' } })
  await app.open(makePdf([{ items: [title('式の変形'), t('両辺を割ると', 60, 170), t('A + 1 = 9', 60, 290)] }]))
  const all = (await steps(app, 3)).join('｜')
  expect.soft(all).toMatch(/両辺を.*割ると/)
  expect.soft(all).toContain('プラス 1 イコール 9')
})

test('左に「Step 1.」、右に中身が並ぶとき、番号を中身と一緒に読む', async ({ app }) => {
  await app.open(makePdf([{ items: [title('手順の話'), ...['材料を量る', '全部を混ぜる', '焼いて冷ます'].flatMap((s, i) => [t(`Step ${i + 1}.`, 60, 160 + i * 32), t(`${s}工程です。`, 260, 160 + i * 32)])] }]))
  const all = await steps(app, 4)
  expect(all[1]).toMatch(/Step 1\..*材料を量る/)
  expect(all[2]).toMatch(/Step 2\..*全部を混ぜる/)
})

test('式の書き起こしが失敗しても、文は今まで通り読み、式の所では画像から読む', async ({ app }) => {
  app.api.set('/api/math', { status: 502, body: { error: '式を書き起こせませんでした。' } })
  app.api.set('/api/read', { body: { text: '$k_1=5$' } })
  await app.open(vectorPage())
  const all = await steps(app, 3)
  expect.soft(all[1]).toMatch(/ケー 1 イコール 5/)
  expect.soft(all[2]).toContain('答えの求め方')
})

test('AI がどのまとまりにも入れなかった文も、読み落とさない', async ({ app }) => {
  // 関係のない文の行を、式のまとまりに入れてくることがある
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: c.body.lines.map((_: any, i: number) => i), text: '$k_1=5$', say: '' }] } }))
  await app.open(vectorPage())
  const all = (await steps(app, 3)).join('｜')
  expect.soft(all).toContain('ベクトルの話')
  expect.soft(all).toContain('答えの求め方を説明します')
})

test('図のすぐ横の見出しと問いは読み、図の部品の字は読まない', async ({ app }) => {
  const box = { left: 0.1, top: 0.35, right: 0.6, bottom: 0.8 }
  app.api.set('/api/figures', (c) => ({ body: { figures: [{ kind: 'flow', box, labels: numbers(c.body.lines, '入口', '出口', '1. 手順の話') }], summary: '' } }))
  await app.open(
    makePdf([{ items: [title('流れの話'), t('1. 手順の話', 110, 160), t('入口', 120, 250), t('出口', 420, 250), { rect: [100, 190, 470, 240] }, t('どう求めるか？', 590, 300)] }]),
  )
  const all = (await steps(app, 4)).join('｜')
  expect.soft(all).toContain('手順の話')
  expect.soft(all).toContain('どう求めるか')
  expect.soft(all).not.toContain('入口')
})

test('図の近くの式を AI が図の部品と答えても、読み落とさない', async ({ app }) => {
  const box = { left: 0.05, top: 0.25, right: 0.5, bottom: 0.9 }
  app.api.set('/api/figures', (c) => ({ body: { figures: [{ kind: 'diagram', box, labels: numbers(c.body.lines, '入口', 'A = B + C', 'k = 3') }], summary: '' } }))
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: numbers(c.body.lines, 'A = B + C'), text: '$A_1=(B+C)D$', say: '' }, { lines: numbers(c.body.lines, 'k = 3'), text: '$k=3$', say: '' }] } }))
  await app.open(makePdf([{ items: [title('図と式'), t('入口', 80, 160), t('k = 3', 80, 260), t('A = B + C', 250, 420)] }]))
  const all = (await steps(app, 3)).join('｜')
  expect.soft(all).toMatch(/エー 1 イコール かっこ ビー プラス シー とじ ディー/)
  expect.soft(all).not.toContain('ケー イコール 3')
})

test('枠で囲んだ式を AI が図と答えても、式として読む', async ({ app }) => {
  const box = { left: 0.04, top: 0.25, right: 0.3, bottom: 0.45 }
  app.api.set('/api/figures', { body: { figures: [{ kind: 'other', box, labels: [] }], summary: '' } })
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: numbers(c.body.lines, 'k! ="#', 'k! =', '5', '6', '"#'), text: '$k_1=56$', say: '' }] } }))
  await app.open(vectorPage())
  expect((await steps(app, 2))[1]).toMatch(/ケー 1 イコール 56/)
  expect(app.api.of('/api/explain')).toHaveLength(0)
})

test('囲んだ所を AI が「何もない」と答えたら、書き起こしに切り替える', async ({ app }) => {
  const none = { kind: 'none', summary: 'ここには図も文字もありません', bbox: null }
  app.api.set('/api/explain', { body: Buffer.from(ndjson({ type: 'summary', ...none }, { type: 'done', ...none, steps: [] })), headers: { 'Content-Type': 'application/x-ndjson' } })
  app.api.set('/api/read', { body: { text: '$k=7$' } })
  await app.open(vectorPage())
  const text = await said(app, () => app.drag(0.05, 0.25, 0.3, 0.5))
  expect(text).toMatch(/ケー イコール 7/)
  expect(text).not.toContain('ありません')
})

test('題しかないページでは、要点を言わない', async ({ app }) => {
  app.api.set('/api/figures', { body: { figures: [], summary: '式を使って順に説明します。' } })
  await app.open(makePdf([{ items: [title('題だけのページ')] }, { items: [title('次のページ'), t('本文です。', 60, 200)] }]))
  const all = await steps(app, 2)
  expect(all[0]).toContain('題だけのページ')
  expect(all[1]).toContain('2ページ目です')
})

test('下端の高さが少し違う字が混ざった行を、離れた順に読まない', async ({ app }) => {
  // 欧文の数字だけ 2pt 低い（和文と欧文でフォントが違うスライドの形）
  await app.open(makePdf([{ items: [title('数の話'), t('学習用: ', 60, 200), t('1,234', 162, 202.9, 23), t('枚と', 224, 200), t('検証用: ', 60, 232), t('567', 162, 234.9, 23), t('枚です。', 200, 232)] }]))
  const all = (await steps(app, 2)).join('｜')
  expect(all).toMatch(/学習用:\s*1,234\s*枚と[。｜]*検証用:\s*567\s*枚です/)
})

test('短い見出しと次の行の間、「ü」の印、1 字ずつ離した字を正しく読む', async ({ app }) => {
  await app.open(
    makePdf([
      { items: [title('細かい話'), t('まとめ', 60, 150), t('次の行はとても長い説明の文がここに続いています。', 60, 180), t('ü', 60, 300), t('確かめる項目です。', 84, 300), t('ネ ッ ト に 入 力 する。', 60, 420)] },
    ]),
  )
  const all = (await steps(app, 4)).join('｜')
  expect.soft(all).toMatch(/まとめ。[｜]?次の行/)
  expect.soft(all).not.toContain('ü')
  expect.soft(all).toContain('ネットに入力')
})

test('式のまとまりに離れた図の字が混ざっても、図の余白を押せば図を説明する', async ({ app }) => {
  // AI が、右の式のまとまりに、左の図の軸の名前「高さ」まで入れてきた
  app.api.set('/api/math', (c) => ({ body: { items: [{ lines: numbers(c.body.lines, '高さ', 'A + B = 9'), text: '$A+B=9$', say: '' }] } }))
  await app.open(makePdf([{ items: [title('図と式'), t('高さ', 60, 150), { rect: [60, 190, 380, 280] }, t('A + B = 9', 620, 420)] }]))
  await expect.poll(() => app.api.of('/api/math').length, { timeout: 4000 }).toBe(1)
  await app.page.waitForTimeout(200)
  expect(await said(app, () => app.press(0.3, 0.6))).toContain('図のひとことです')
  // 混ざった字は、読み落とさずに別に読む
  expect(await said(app, () => app.press(0.08, 0.3))).toContain('高さ')
})
