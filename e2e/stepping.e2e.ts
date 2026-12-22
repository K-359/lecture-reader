import { expect, test, type AppDriver } from './support/app.ts'
import { pdfs } from './support/pdfs.ts'

// ▼▲ を続けて押したとき・図の範囲の返事が来ないとき

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const stop = (app: AppDriver) => app.button('■ 止める')

test('▼ を続けて押したあと「止める」を押したら、静かなまま', async ({ app }) => {
  app.api.set('/api/figures', { delay: 1500, body: { figures: [], summary: '要点です。' } })
  await app.open(pdfs.a(), 'a.pdf')
  for (let i = 0; i < 4; i++) {
    await app.button('▼ 次').tap()
    await wait(200)
  }
  await stop(app).tap()
  await wait(100)
  const before = await app.heardText()
  await wait(3500)
  expect(await app.heardText(), '止めたあとに鳴った文').toBe(before)
})

test('図の範囲の返事が来なくても、止めて別のページへ移れば ▼ で読める', async ({ app }) => {
  app.api.set('/api/figures', (_c, n) => (n === 0 ? { hang: true } : { delay: 100, body: { figures: [], summary: '要点です。' } }))
  await app.open(pdfs.a(), 'a.pdf')
  await app.button('▼ 次').tap()
  await app.waitHeard('あの1ページの見出し')
  await app.waitQuiet()
  await app.button('▼ 次').tap()
  await expect(stop(app)).toBeEnabled()
  await stop(app).tap()
  await app.button('次のページ').tap()
  await expect(app.page.locator('.page-count')).toHaveText('2/5')
  await app.button('▼ 次').tap()
  await app.waitHeard('あの2ページの見出し', 6000)
})

test('図の範囲の返事が来ないままでも、▼ は待つのをやめて読み進み、次の ▼ からは待たない', async ({ app }) => {
  app.api.set('/api/figures', { hang: true })
  await app.open(pdfs.a(), 'a.pdf')
  await app.next()
  await app.waitHeard('あの1ページの見出し')
  await app.waitQuiet()
  await app.next()
  await app.waitHeard('項目その一です。', 13_000)
  await app.waitQuiet()
  await app.next()
  await app.waitHeard('項目その二です。', 3000)
})

test('▼ を続けて押すと、押した数だけ先を読む', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await app.next()
  await app.waitHeard('あの1ページの見出し')
  await app.waitQuiet()
  for (let i = 0; i < 2; i++) await app.next()
  await app.waitHeard('項目その一です。')
})
