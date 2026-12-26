import { expect, test, type AppDriver } from './support/app.ts'
import { pdfs } from './support/pdfs.ts'

// iPad で声が小さくなる不具合（偽物のマイクと声が、iPad の音の出し方をまねる。fakes.ts の session と silentUtterances）

const audio = (app: AppDriver) =>
  app.page.evaluate(() => {
    const e = (window as any).__e2e
    return { ...e.session, silent: e.silentUtterances } as { type: string; call: boolean; live: number; silent: number }
  })
const quiet = async (app: AppDriver) => (await app.heard()).filter((h) => h.quiet).map((h) => h.text)
const ask = (app: AppDriver) => app.page.locator('.btn.ask')
const recording = async (app: AppDriver) => {
  await ask(app).tap()
  await expect(ask(app)).toHaveText('● 送る')
}

test('質問の答えと、そのあとの読み上げを、小さい音（通話用）で鳴らさない', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await recording(app)
  await ask(app).tap()
  await app.waitHeard('答えの2文目です。')
  await app.waitQuiet()
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  expect(await quiet(app), '小さい音で鳴った文').toEqual([])

  // 2 回目の質問でも録音でき、答えは大きい音のまま
  await app.waitQuiet()
  await recording(app)
  await ask(app).tap()
  await expect.poll(async () => (await app.heard()).filter((h) => h.text.includes('答えの2文目です。')).length).toBe(2)
  expect(await quiet(app), '2 回目に小さい音で鳴った文').toEqual([])
  expect(app.errors).toEqual([])
})

test('録音をやめて読み始めたときも、小さい音で鳴らさない', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await recording(app)
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  expect(await quiet(app)).toEqual([])
})

test('マイクの準備中に「質問」を押し直しても録音でき、答えを小さい音で鳴らさない', async ({ app }) => {
  await app.fake((e) => { e.mic.delay = 600 })
  await app.open(pdfs.a(), 'a.pdf')
  await ask(app).tap()
  await new Promise((r) => setTimeout(r, 250))
  await recording(app)
  await new Promise((r) => setTimeout(r, 700))
  await ask(app).tap()
  await app.waitHeard('答えの2文目です。')
  expect(await quiet(app)).toEqual([])
  expect((await audio(app)).live, '使ったままのマイク').toBe(0)
})

test('マイクを断られたあとの読み上げも、小さい音で鳴らさない', async ({ app }) => {
  await app.fake((e) => { e.mic.deny = true })
  await app.open(pdfs.a(), 'a.pdf')
  await ask(app).tap()
  await app.waitHeard('マイクの使用が許可されていません。')
  await app.waitQuiet()
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  expect(await quiet(app)).toEqual([])
})

test('ブラウザの声の準備（無音の声）は、最初の 1 回だけ', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  await app.waitQuiet()
  await app.next()
  await app.waitHeard('項目その二です。')
  await app.waitQuiet()
  await app.press(0.2, 0.33, { touch: true })
  await expect.poll(async () => (await app.heard()).length).toBeGreaterThanOrEqual(3)
  // 毎回鳴らすと、そのたびに声の出だしが小さくなる
  expect((await audio(app)).silent).toBe(1)
})

test('質問のあと、押した直後でなくても（録音が打ち切られたときなど）、声の出口を失わずに答えを読む', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  await recording(app)
  await app.fake((e) => { e.pressed = false })
  await ask(app).tap()
  await app.waitHeard('答えの2文目です。')
  // 新しい出口は音を出せないので、作り直さない（作り直すと、ブラウザの声に変わってしまう）
  expect((await app.heard()).map((h) => h.by)).not.toContain('browser')
  expect(app.errors).toEqual([])
})

test('声の出口は、質問のたびに 1 つに保つ（開けたままためない）', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  for (let i = 1; i <= 2; i++) {
    await recording(app)
    await ask(app).tap()
    await expect.poll(async () => (await app.heard()).filter((h) => h.text.includes('答えの2文目です。')).length).toBe(i)
    await app.waitQuiet()
  }
  expect(await app.page.evaluate(() => (window as any).__e2e.audio.open)).toBe(1)
  expect(await app.page.evaluate(() => (window as any).__e2e.audio.contexts)).toBe(3)
})
