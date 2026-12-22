import { test, expect, type AppDriver, known } from '../support/app.ts'
import { pdfs } from '../support/pdfs.ts'

/** 「a11y」領域で確かめた不具合。今は失敗する（直ったら、そのテストの known() を外す）。
 * RAW=1 を付けて動かすと、known() なしの出力（どこで落ちているか）が見える */

const nd = (...lines: object[]) => lines.map((l) => JSON.stringify(l) + '\n').join('')
const forget = (app: AppDriver) => app.fake((e) => void (e.heard.length = 0))
const heardCount = async (app: AppDriver) => (await app.heard()).length
const fullscreen = async (app: AppDriver) => {
  await app.button('隠す（スペース）').click()
  expect((await app.state()).chromeHidden).toBe(true)
}
/** 下の欄のうち、実際に枠の中に見えている文字 */
const seenText = (app: AppDriver) =>
  app.page.locator('.reader-text').evaluate((p) => {
    const box = p.getBoundingClientRect()
    const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
    let out = ''
    for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null)
      for (let i = 0; i < n.length; i++) {
        const r = document.createRange()
        r.setStart(n, i)
        r.setEnd(n, i + 1)
        const q = r.getBoundingClientRect()
        const mid = (q.top + q.bottom) / 2
        if (q.height && mid > box.top && mid < box.bottom) out += n.data[i]
      }
    return out
  })

test('a11y-1 失敗したことを、声でも伝える', async ({ app }) => {
  known()
  const { api, page } = app
  await app.open(pdfs.withImage(), 'image.pdf')
  await fullscreen(app)
  // 図の説明の失敗
  api.set('/api/explain', { status: 502, body: { error: '図の説明を作れませんでした。' } })
  await app.press(0.75, 0.5, { touch: true })
  await expect(page.getByRole('alert')).toContainText('図の説明を作れませんでした')
  await page.waitForTimeout(1200)
  expect.soft(await heardCount(app), '図の説明の失敗').toBeGreaterThan(0)
  await forget(app)
  // 質問の答えの失敗
  api.set('/api/ask', { status: 502, body: { error: '答えを作れませんでした。' } })
  await app.button('声で質問する').tap()
  await app.button('質問を送る').tap()
  await expect(page.getByRole('alert')).toContainText('答えを作れませんでした')
  await page.waitForTimeout(1200)
  expect.soft(await heardCount(app), '質問の答えの失敗').toBeGreaterThan(0)
  await forget(app)
  // マイクの拒否
  await app.fake((e) => void (e.mic.deny = true))
  await app.button('声で質問する').tap()
  await expect(page.getByRole('alert')).toContainText('マイク')
  await page.waitForTimeout(1200)
  expect.soft(await heardCount(app), 'マイクの拒否').toBeGreaterThan(0)
  await forget(app)
  // 開けない PDF
  await app.open(pdfs.broken(), 'x.pdf', false)
  await expect(page.getByRole('alert')).toContainText('PDFを開けませんでした')
  await page.waitForTimeout(1200)
  expect.soft(await heardCount(app), '開けない PDF').toBeGreaterThan(0)
})

test('a11y-4 質問の答えを読んでいる間、その答えの文字が下の欄に見える', async ({ app }) => {
  known()
  app.api.set('/api/ask', { chunks: [{ data: nd({ type: 'answer', text: 'スライドの見出しです。' }) }, { wait: 50, data: nd({ type: 'done', answer: 'スライドの見出しです。', box: null }) }] })
  await app.open(pdfs.a(), 'a.pdf')
  await app.fake((e) => void (e.charMs = 250))
  await app.button('声で質問する').tap()
  await app.button('質問を送る').tap()
  await app.waitHeard('スライドの見出しです。')
  await expect(app.page.locator('.reader-text')).toContainText('スライドの見出しです。')
  await app.page.waitForTimeout(400)
  expect(await seenText(app)).toContain('スライドの見出しです。')
})

test('a11y-5 下の欄を送ったあとに別の所を押すと、新しい文が頭から見える', async ({ app }) => {
  known()
  const long = (head: string) => `${head}の最初の行です。${`${head}の続きの文が入ります。`.repeat(14)}`
  app.api.set('/api/read', (_c, nth) => ({ body: { text: long(nth === 0 ? '一回目' : '二回目') } }))
  await app.open(pdfs.scan(), 's.pdf')
  await app.press(0.5, 0.5, { touch: true })
  await app.waitHeard('一回目の最初の行です。')
  const text = app.page.locator('.reader-text')
  const b = (await text.boundingBox())!
  await app.page.mouse.move(b.x + 200, b.y + b.height / 2)
  await app.page.mouse.wheel(0, 2000)
  await expect.poll(() => text.evaluate((e) => e.scrollTop)).toBeGreaterThan(50)
  await app.press(0.3, 0.3, { touch: true })
  await app.waitHeard('二回目の最初の行です。')
  await app.page.waitForTimeout(400)
  expect(await seenText(app)).toContain('二回目の最初の行です。')
})

test('a11y-9 全画面で ▼ の返事を待っている間、待っていることが分かる', async ({ app }) => {
  known()
  app.api.set('/api/figures', { delay: 3000, body: { figures: [], summary: '' } })
  await app.open(pdfs.a(), 'a.pdf')
  await fullscreen(app)
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('項目その一です。')
  await app.waitQuiet()
  await forget(app)
  await app.button('▼ 次').tap()
  await app.page.waitForTimeout(1500)
  // まだ待っている（次の文は鳴っていない）
  expect(await app.heardText()).not.toContain('項目その二')
  expect(app.api.of('/api/figures').length).toBe(1)
  // 声・知らせの文字・点滅・光る枠の、どれか 1 つはある
  const signs = await app.page.evaluate(() => document.querySelectorAll('.badge, .pulse, .thinking-glow.on, [role=status], [aria-busy=true]').length)
  expect(signs + (await heardCount(app))).toBeGreaterThan(0)
})
