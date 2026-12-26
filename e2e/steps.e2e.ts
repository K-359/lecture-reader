import { expect, test, type AppDriver } from './support/app.ts'
import { ndjson } from './support/mockApi.ts'
import { makePdf, type Item } from './support/pdfs.ts'

// 図のくわしい説明を、全部そろうのを待たずに、届いた文から読む

const t = (text: string, x: number, y: number, size = 24): Item => ({ text, x, y, size })
const pdf = () => makePdf([{ items: [t('図のページ', 60, 40, 36), { rect: [500, 160, 300, 260] }] }])
const box = { left: 0.5, top: 0.3, right: 0.9, bottom: 0.8 }
const head = { kind: 'diagram', summary: '図のひとことです。', bbox: box }
const step = (n: number) => ({ text: `${n}つめの説明です。`, box })
/** 1 文ずつ、間を空けて届く。gap: 次の文までの時間（ミリ秒） */
const slowly = (gap: number, last: object = { type: 'done', ...head, steps: [step(1), step(2), step(3)] }) => ({
  chunks: [
    { data: ndjson({ type: 'summary', ...head }) },
    { wait: 200, data: ndjson({ type: 'step', ...step(1) }) },
    { wait: gap, data: ndjson({ type: 'step', ...step(2) }) },
    { wait: gap, data: ndjson({ type: 'step', ...step(3) }, last) },
  ],
})
const detail = (app: AppDriver) => app.page.getByRole('button', { name: 'くわしく', exact: true })
/** ひとことを聞き終わる */
async function summary(app: AppDriver) {
  await app.press(0.7, 0.55)
  await app.waitHeard('図のひとことです')
}

test.beforeEach(async ({ app }) => {
  app.api.set('/api/figures', { body: { figures: [], summary: '' } })
  await app.fake((e) => void (e.charMs = 20))
  await app.open(pdf())
})

test('最初の文が届いたら、残りを待たずに読み始め、続きも途切れずに読む', async ({ app }) => {
  app.api.set('/api/explain', slowly(1500))
  await summary(app)
  await detail(app).click()
  await app.waitHeard('1つめの説明です', 1200)
  expect((await app.heardText()).includes('2つめ')).toBe(false)
  await app.waitHeard('3つめの説明です')
  await app.waitQuiet()
  const heard = (await app.heard()).map((h) => h.text).join('')
  expect(heard.match(/1つめ/g), '同じ文を 2 回読まない').toHaveLength(1)
  expect(heard).toMatch(/1つめ.*2つめ.*3つめ/)
  expect(await app.page.locator('.reader-text').innerText()).toContain('3つめの説明です')
})

test('途中で失敗したら、届いた文は最後まで読み、そのあとで失敗を伝える', async ({ app }) => {
  app.api.set('/api/explain', slowly(400, { type: 'error', error: '図のくわしい説明を作れませんでした。' }))
  await summary(app)
  await detail(app).click()
  await app.waitHeard('作れませんでした')
  expect(await app.heardText()).toMatch(/1つめ.*2つめ.*3つめ.*作れませんでした/)
})

test('読んでいる途中で止めたら、あとから届いた文を読まない', async ({ app }) => {
  app.api.set('/api/explain', slowly(700))
  await summary(app)
  await detail(app).click()
  await app.waitHeard('1つめの説明です')
  await app.button('■ 止める').click()
  await app.page.waitForTimeout(1800)
  expect(await app.heardText()).not.toContain('2つめ')
  await expect(app.button('■ 止める')).toBeDisabled()
})

test('先読みで書いている途中の図に着いても、届いた文から読む', async ({ app }) => {
  app.api.set('/api/figures', { body: { figures: [{ kind: 'diagram', box }], summary: '' } })
  app.api.set('/api/explain', slowly(1200))
  await app.next()
  await app.waitHeard('図のページ')
  await app.waitQuiet()
  await app.next()
  await app.waitHeard('図のひとことです')
  await detail(app).click()
  await app.waitHeard('1つめの説明です', 1500)
  await app.waitHeard('3つめの説明です')
  expect(app.api.of('/api/explain'), '頼み直さない').toHaveLength(1)
})

test('ページを通して読むとき、先に届いていたくわしい説明を読んでいる間も「止める」を押せる', async ({ app }) => {
  await app.page.evaluate(() => {
    localStorage.setItem('autoRead', 'on')
    localStorage.setItem('autoDetail', 'on')
  })
  await app.page.reload()
  await app.fake((e) => void (e.charMs = 60))
  app.api.set('/api/figures', { body: { figures: [{ kind: 'diagram', box }], summary: '' } })
  // くわしい説明は、ひとことを読み終わる前に全部届いている
  app.api.set('/api/explain', slowly(1))
  await app.open(pdf())
  await app.next()
  // 待つと、最後の「ここまでです」で押せるようになってしまうので、そのときの状態を見る
  await app.waitHeard('1つめの説明です')
  expect(await app.button('■ 止める').isEnabled(), 'くわしい説明の1文目').toBe(true)
  await app.waitHeard('2つめの説明です')
  expect(await app.button('■ 止める').isEnabled(), 'くわしい説明の2文目').toBe(true)
  await app.button('■ 止める').click()
  await app.page.waitForTimeout(900)
  expect(await app.heardText()).not.toContain('3つめ')
})
