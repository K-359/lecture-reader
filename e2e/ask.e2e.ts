import { expect, test, type AppDriver } from './support/app.ts'
import { ndjson, type Call } from './support/mockApi.ts'
import { makePdf } from './support/pdfs.ts'

// 質問の答え: 読んでいる文が話している場所へ、枠が文ごとに動く

const ANSWERS = ['粉は、上の袋に入っています。', '水は、下の瓶に入っています。', '量は、自分で決めてください。']
const starts = ANSWERS.map((_, i) => ANSWERS.slice(0, i).join('').length)
const pdf = () => makePdf([{ items: [{ text: '材料の置き場', x: 60, y: 40, size: 36 }, { text: '上の袋には粉があります', x: 60, y: 200, size: 24 }, { text: '下の瓶には水があります', x: 60, y: 400, size: 24 }] }])
const at = (c: Call, text: string) => ((c.body.lines ?? []) as { text: string }[]).findIndex((l) => l.text.includes(text))
/** 声で質問して、送る */
const askNow = async (app: AppDriver) => {
  const button = app.page.locator('button.ask')
  await button.click()
  await expect(button).toHaveText('● 送る')
  await wait(600)
  await button.click()
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const top = (app: AppDriver) => app.page.locator('.highlight.focus').evaluateAll((all) => (all[0] ? Math.round(parseFloat((all[0] as HTMLElement).style.top)) : null))

test('答えの文ごとに、話している場所へ枠が動く。場所のない文では枠を出さない', async ({ app }) => {
  app.api.set('/api/ask', (c) => {
    const places = [
      { start: starts[0], lines: [at(c, '粉があります')], box: null },
      { start: starts[1], lines: [at(c, '水があります')], box: null },
      { start: starts[2], lines: [], box: null },
    ]
    return { chunks: [...ANSWERS.flatMap((text, i) => [{ wait: 60, data: ndjson({ type: 'place', ...places[i] }, { type: 'answer', text }) }]), { data: ndjson({ type: 'done', answer: ANSWERS.join(''), places }) }] }
  })
  await app.fake((e) => void (e.charMs = 90))
  await app.open(pdf())
  await askNow(app)
  await app.waitHeard('上の袋に入って')
  await expect.poll(() => top(app)).not.toBeNull()
  const first = (await top(app))!
  await app.waitHeard('下の瓶に入って')
  await expect.poll(() => top(app)).toBeGreaterThan(first + 10)
  await app.waitHeard('自分で決めて')
  await expect.poll(() => top(app)).toBeNull()
  await app.waitQuiet()
  expect((await app.heard()).map((h) => h.text).join('')).toBe(ANSWERS.join(''))
  expect(app.errors).toEqual([])
})

test('場所の付いていない文では、前の文の場所のままにする', async ({ app }) => {
  app.api.set('/api/ask', (c) => {
    const place = { start: 0, lines: [at(c, '粉があります')], box: null }
    return { chunks: [{ data: ndjson({ type: 'place', ...place }, { type: 'answer', text: ANSWERS[0] + ANSWERS[1] }) }, { data: ndjson({ type: 'done', answer: ANSWERS[0] + ANSWERS[1], places: [place] }) }] }
  })
  await app.fake((e) => void (e.charMs = 90))
  await app.open(pdf())
  await askNow(app)
  await app.waitHeard('上の袋に入って')
  const first = await top(app)
  expect(first).not.toBeNull()
  await app.waitHeard('下の瓶に入って')
  expect(await top(app)).toBe(first)
})
