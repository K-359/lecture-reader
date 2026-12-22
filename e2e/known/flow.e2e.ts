import { expect, ndjson, test, type AppDriver, known } from '../support/app.ts'
import { pdfs } from '../support/pdfs.ts'

// 見つけてあるが、まだ直していない不具合（読み上げ・質問の流れ）。直ったら known() を外す

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const mic = (app: AppDriver) => app.page.evaluate(() => (window as any).__e2e.mic as { asked: number; recording: number; released: number })
/** 「質問」のボタン。録音中は「● 送る」、考え中は「考え中」に変わる */
const ask = (app: AppDriver) => app.page.locator('.btn.ask')
const stop = (app: AppDriver) => app.button('■ 止める')
const recording = async (app: AppDriver) => {
  await ask(app).tap()
  await expect(ask(app)).toHaveText('● 送る')
}

test('flow-4: 録音中に画面を押して読み始めたら、録音をやめる', async ({ app }) => {
  known()
  await app.fake((e) => { e.charMs = 200 })
  await app.open(pdfs.a(), 'a.pdf')
  await recording(app)
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  await wait(300)
  expect((await mic(app)).recording, '読み上げ中に続いている録音').toBe(0)
})

test('flow-5: 録音中は「止める」で録音をやめられ、何も送らない', async ({ app }) => {
  known()
  await app.open(pdfs.a(), 'a.pdf')
  await recording(app)
  await expect(stop(app), '録音中の「止める」').toBeEnabled({ timeout: 1500 })
  await stop(app).tap()
  await expect(ask(app)).toHaveText('質問')
  expect((await mic(app)).recording).toBe(0)
  expect(app.api.of('/api/stt').length).toBe(0)
})

test('flow-6: マイクの準備中に「質問」を 2 回押しても、録音は 1 つだけ', async ({ app }) => {
  known()
  await app.fake((e) => { e.mic.delay = 600 })
  await app.open(pdfs.a(), 'a.pdf')
  await ask(app).tap()
  await wait(250)
  await ask(app).tap()
  await wait(1200)
  await expect(ask(app)).toHaveText('● 送る')
  await ask(app).tap()
  await app.waitHeard('答えの2文目です。')
  await app.waitQuiet()
  expect((await mic(app)).recording, '答えを聞いたあとも続いている録音').toBe(0)
})

test('flow-7: マイクの準備中に別の所を読み始めたら、あとから録音を始めない', async ({ app }) => {
  known()
  await app.fake((e) => { e.mic.delay = 600; e.charMs = 200 })
  await app.open(pdfs.a(), 'a.pdf')
  await ask(app).tap()
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  await wait(1200)
  expect((await mic(app)).recording, '読み上げ中に始まった録音').toBe(0)
})

test('flow-8: 質問には、直前まで聞いていた文を添える', async ({ app }) => {
  known()
  await app.open(pdfs.a(), 'a.pdf')
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  await app.waitQuiet()
  await recording(app)
  await ask(app).tap()
  await app.waitHeard('答えの2文目です。')
  expect(app.api.of('/api/ask')[0].body.focusText).toContain('項目その一です。')
})

test('flow-10: 続きの作成に失敗しても、声が出ている間は「止める」が押せる', async ({ app }) => {
  known()
  await app.fake((e) => { e.charMs = 200 })
  const s = { kind: 'diagram', summary: '左から右へ三つの箱が矢印でつながる流れの図です。', bbox: { left: 0.5, top: 0.2, right: 0.95, bottom: 0.8 } }
  app.api.set('/api/explain', { chunks: [{ data: ndjson({ type: 'summary', ...s }) }, { wait: 1200, data: ndjson({ type: 'error', error: '図の説明を作れませんでした。' }) }] })
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.press(0.75, 0.5, { touch: true })
  await app.waitHeard('左から右へ三つの箱')
  await expect(app.page.getByText('図の説明を作れませんでした。')).toBeVisible()
  expect((await app.heard()).at(-1)!.end, 'まだ鳴っている').toBeNull()
  await expect(stop(app)).toBeEnabled({ timeout: 1000 })
})

test('flow-11: 押して読むだけなら、図の範囲を AI に聞かない（README）', async ({ app }) => {
  known()
  await app.open(pdfs.a(), 'a.pdf')
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('あの1ページの項目その一です。')
  await app.waitQuiet()
  await wait(500)
  expect(app.api.of('/api/figures').length).toBe(0)
})
