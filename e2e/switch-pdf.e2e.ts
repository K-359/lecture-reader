import { expect, test, type AppDriver } from './support/app.ts'
import { pdfs } from './support/pdfs.ts'

// 別の PDF を開いたとき、前の PDF の読む位置・声・AI の返事・質問のやり取りが残らないこと

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ask = (app: AppDriver) => app.page.locator('.btn.ask')
const recording = async (app: AppDriver) => {
  await ask(app).tap()
  await expect(ask(app)).toHaveText('● 送る')
}
const nd = (...lines: object[]) => lines.map((l) => JSON.stringify(l) + '\n').join('')
const FIG = { left: 0.55, top: 0.3, right: 0.95, bottom: 0.8 }
const heardCount = async (app: AppDriver) => (await app.heard()).length

test('別の PDF を開いて ▼ を押すと、その PDF の開いたページから読む', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  for (let i = 0; i < 3; i++) await app.button('次のページ').click()
  await app.press(0.2, 0.33)
  await app.waitHeard('あの4ページの項目その一です。')
  await app.waitQuiet()
  await app.open(pdfs.many(), 'b.pdf')
  await app.next()
  await app.waitHeard('多の')
  expect(await app.heardText()).toContain('多の1ページの見出し')
})

test('ページ数の少ない PDF に替えても、▼ で読み始める', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  for (let i = 0; i < 3; i++) await app.button('次のページ').click()
  await app.press(0.2, 0.33)
  await app.waitHeard('あの4ページの項目その一です。')
  await app.waitQuiet()
  await app.open(pdfs.b(), 'b.pdf')
  await app.next()
  await app.waitHeard('いの1ページの見出し', 4000)
})

test('読み上げ中に別の PDF を開くと、前の PDF の声が止まる', async ({ app }) => {
  await app.fake((e) => { e.charMs = 300 })
  await app.open(pdfs.a(), 'a.pdf')
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  await app.open(pdfs.b(), 'b.pdf')
  await wait(500)
  const still = (await app.heard()).filter((h) => h.end === null).map((h) => h.text)
  expect(still, 'B の画面で鳴り続けている声').toEqual([])
})

test('図の説明を待っている間に別の PDF を開いたら、前の PDF の説明を読まない', async ({ app }) => {
  const s = { kind: 'diagram', summary: '前の資料の図のひとことです。', bbox: FIG }
  app.api.set('/api/explain', { delay: 2500, chunks: [{ data: nd({ type: 'summary', ...s }, { type: 'done', ...s, steps: [{ text: '前の資料のくわしい説明です。', box: FIG }] }) }] })
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.press(0.75, 0.5, { touch: true })
  await expect.poll(() => app.api.of('/api/explain').length).toBe(1)
  await app.open(pdfs.a(), 'a.pdf')
  expect(await heardCount(app)).toBe(0) // 開いた時点では、まだ返事は来ていない
  await app.page.waitForTimeout(3500)
  const st = await app.state()
  expect.soft(await app.heardText(), '鳴った文').not.toContain('前の資料')
  expect.soft(st.text, '下の欄の文').not.toContain('前の資料')
  expect.soft(st.highlights, '新しい PDF の上の囲み').toBe(0)
})

test('別の PDF での最初の質問に、前の PDF でのやり取りを添えない', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await recording(app)
  await ask(app).tap()
  await app.waitHeard('答えの2文目です。')
  await app.waitQuiet()
  await app.open(pdfs.b(), 'b.pdf')
  await recording(app)
  await ask(app).tap()
  await expect.poll(() => app.api.of('/api/ask').length).toBe(2)
  const body = app.api.of('/api/ask')[1].body
  expect(body.pageText).toContain('いの1ページ')
  expect(body.history).toEqual([])
})

for (const [what, name] of [['壊れた PDF', 'broken.pdf'], ['PDF でないファイル', 'memo.txt']])
  test(`${what}を選んだときも、前の PDF の声が止まる`, async ({ app }) => {
    await app.fake((e) => { e.charMs = 300 })
    await app.open(pdfs.a(), 'a.pdf')
    await app.press(0.2, 0.33)
    await app.waitHeard('あの1ページの項目その一です。')
    await app.open(Buffer.from('これは PDF ではありません'), name, false)
    await expect.poll(async () => (await app.state()).badges.join()).toContain('PDF')
    await wait(300)
    // 鳴っているのは、失敗のお知らせだけ
    expect((await app.heard()).filter((h) => h.end === null && h.text.includes('あの'))).toEqual([])
    // 前の PDF は開いたままなので、また読める
    await app.next()
    await app.waitHeard('項目その二です。')
  })

test('「通して読む」の途中で別の PDF を開いても、新しい PDF を勝手に読み始めない', async ({ app }) => {
  await app.page.evaluate(() => localStorage.setItem('autoRead', 'on'))
  await app.page.reload()
  await app.open(pdfs.a(), 'a.pdf')
  await app.next()
  await app.waitHeard('あの1ページの見出し')
  await app.open(pdfs.b(), 'b.pdf')
  const before = await app.heardText()
  await wait(2500)
  expect(await app.heardText()).toBe(before)
})
