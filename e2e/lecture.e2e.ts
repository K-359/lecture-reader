import { expect, test, type AppDriver } from './support/app.ts'
import { ndjson, type Call } from './support/mockApi.ts'
import { makePdf, type Item } from './support/pdfs.ts'

// 「ページを通して読む」: 書いてある文と説明を交互に読まず、ページ全体を 1 本の講義として話す

type Line = { text: string }
const t = (text: string, x: number, y: number, size = 24): Item => ({ text, x, y, size })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const pdf = (pages = 2) =>
  makePdf([...Array(pages).keys()].map((n) => ({ items: [t(`${n + 1}章の見出し`, 60, 40, 36), t(`${n + 1}章の書いてある文です`, 60, 200), t(`${n + 1}章の終わりの文です`, 60, 400)] })))

/** 何ページ目の頼みか（行の文字の頭の数） */
const pageOf = (c: Call) => Number(/^(\d+)章/.exec((c.body.lines as Line[])[0].text)![1])
const at = (c: Call, text: string) => (c.body.lines as Line[]).findIndex((l) => l.text.includes(text))
/** n ページ目の話。3 文で、1 文目は見出し、2・3 文目はそれぞれの行の話 */
const talks = (c: Call, kind = '') => {
  const n = pageOf(c)
  return [
    { type: 'talk', text: `では、${n}章の話を${kind}始めます。`, lines: [at(c, '見出し')], box: null },
    { type: 'talk', text: `${n}章で大事なのは、水を先に入れることです。`, lines: [at(c, '書いてある文')], box: null },
    { type: 'talk', text: `だから${n}章では、粉はあとに入れます。`, lines: [at(c, '終わりの文')], box: null },
  ]
}
const whole = (c: Call) => ({ chunks: [{ data: ndjson(...talks(c), { type: 'done' }) }] })
const lectures = (app: AppDriver, careful?: boolean) => app.api.of('/api/lecture').filter((c) => careful === undefined || c.body.careful === careful)
const highlight = (app: AppDriver) => app.page.locator('.highlight.focus').evaluate((e) => parseFloat((e as HTMLElement).style.top))

test.beforeEach(async ({ app }) => {
  app.api.set('/api/figures', { body: { figures: [], summary: 'この要点は言いません。' } })
  await app.page.evaluate(() => localStorage.setItem('autoRead', 'on'))
  await app.page.reload()
  await app.fake((e) => void (e.charMs = 20))
})

test('ページ全体を 1 本の話として続けて話し、書いてある文や要点を間に挟まない。次のページへは勝手に進まない', async ({ app }) => {
  app.api.set('/api/lecture', whole)
  await app.open(pdf(5))
  await app.next()
  await app.waitHeard('このページはここまでです')
  await app.waitQuiet()
  const heard = (await app.heard()).map((h) => h.text).join('')
  expect(heard).toBe('では、1章の話を始めます。1章で大事なのは、水を先に入れることです。だから1章では、粉はあとに入れます。このページはここまでです。')
  await wait(700)
  expect((await app.state()).page).toBe('1/5')
  // 先に作っておくのは 2 ページ先まで（離れている間に、最後まで頼み続けない）
  expect(lectures(app).map(pageOf).sort()).toEqual([1, 2, 3])
  // ▼ で次のページの話へ
  await app.next()
  await app.waitHeard(/2ページ目です。｜?では、2章の話を始めます/)
  await app.waitHeard('だから2章では')
  expect((await app.state()).page).toBe('2/5')
})

test('話している文の場所を光らせ、画面の下には今の文だけを出す', async ({ app }) => {
  app.api.set('/api/lecture', whole)
  await app.fake((e) => void (e.charMs = 60))
  await app.open(pdf())
  await app.next()
  await app.waitHeard('1章で大事なのは')
  await expect.poll(async () => (await app.state()).text).toBe('1章で大事なのは、水を先に入れることです。')
  const second = await highlight(app)
  await app.waitHeard('だから1章では')
  await expect.poll(() => highlight(app)).toBeGreaterThan(second + 10)
  await expect.poll(async () => (await app.state()).text).toBe('だから1章では、粉はあとに入れます。')
})

test('▼▲ で次・前の文へ移る。途中で止めたら、次の ▼ は同じ文から話し直す', async ({ app }) => {
  app.api.set('/api/lecture', whole)
  await app.fake((e) => void (e.charMs = 120))
  await app.open(pdf())
  await app.next()
  await app.waitHeard('では、1章')
  await app.next()
  await app.waitHeard('1章で大事なのは')
  await app.prev()
  await expect.poll(async () => (await app.heard()).filter((h) => h.text.includes('では、1章')).length).toBe(2)
  await app.next()
  await expect.poll(async () => (await app.heard()).filter((h) => h.text.includes('1章で大事なのは')).length).toBe(2)
  await app.button('■ 止める').click()
  await wait(300)
  const before = (await app.heard()).length
  await app.next()
  await expect.poll(async () => (await app.heard()).length).toBeGreaterThan(before)
  expect((await app.heard())[before].text).toContain('1章で大事なのは')
})

test('押した所は書いてある通りに読み、そのあと、その場所の話から続ける', async ({ app }) => {
  app.api.set('/api/lecture', whole)
  await app.open(pdf())
  await wait(900)
  await app.press(0.2, 0.39)
  await app.waitHeard('このページはここまでです')
  const heard = (await app.heard()).map((h) => h.text).join('')
  expect(heard).toBe('1章の書いてある文です1章で大事なのは、水を先に入れることです。だから1章では、粉はあとに入れます。このページはここまでです。')
})

test('先に作る話が間に合わないときは、すぐ作るほうで話し始める', async ({ app }) => {
  app.api.set('/api/lecture', (c) => (c.body.careful ? { delay: 5000, chunks: [{ data: ndjson(...talks(c), { type: 'done' }) }] } : { delay: 100, chunks: [{ data: ndjson(...talks(c, 'すぐ'), { type: 'done' }) }] }))
  await app.open(pdf())
  await app.next()
  await app.waitHeard('1章の話をすぐ始めます', 4600)
  expect(lectures(app, false)).toHaveLength(1)
})

test('先に作ってあれば、すぐ作るほうは頼まない。続きとして話せるよう、前のページも渡す', async ({ app }) => {
  app.api.set('/api/lecture', whole)
  await app.open(pdf())
  await app.next()
  await app.waitHeard('このページはここまでです')
  await app.next()
  await app.waitHeard('2ページ目です')
  expect(lectures(app, false)).toHaveLength(0)
  const second = lectures(app).find((c) => pageOf(c) === 2)!
  expect(second.body.before).toContain('1章の書いてある文です')
})

test('書けた文から話し始め、途中で失敗したら、届いた所まで話してから伝える', async ({ app }) => {
  app.api.set('/api/lecture', (c) => ({
    chunks: [{ data: ndjson(talks(c)[0]) }, { wait: 1200, data: ndjson(talks(c)[1], { type: 'error', error: 'このページの話を、最後まで作れませんでした。' }) }],
  }))
  await app.open(pdf(1))
  await app.next()
  await app.waitHeard('では、1章の話を始めます')
  expect(await app.heardText()).not.toContain('大事なのは')
  await app.waitHeard('最後まで作れませんでした')
  expect(await app.heardText()).toMatch(/始めます.*大事なのは.*最後まで作れませんでした/)
})

test('話を作れなかったら、書いてある順に読む', async ({ app }) => {
  app.api.set('/api/lecture', { status: 500, body: { error: '混み合っています。' } })
  await app.open(pdf())
  await app.next()
  await app.waitHeard('このページはここまでです')
  expect(await app.heardText()).toMatch(/1章の見出し.*1章の書いてある文です.*1章の終わりの文です/)
  expect(app.errors).toEqual([])
})

test('作った話は端末に覚え、同じ PDF を開き直しても頼み直さない', async ({ app }) => {
  app.api.set('/api/lecture', whole)
  await app.open(pdf(1))
  await app.next()
  await app.waitHeard('このページはここまでです')
  await app.page.reload()
  await app.fake((e) => void (e.charMs = 20))
  await app.open(pdf(1))
  await app.next()
  await app.waitHeard('このページはここまでです')
  expect(lectures(app)).toHaveLength(1)
})

test('「ページを通して読む」を切っているときは、話を作らず、今まで通り 1 つずつ読む', async ({ app }) => {
  app.api.set('/api/lecture', whole)
  await app.page.evaluate(() => localStorage.setItem('autoRead', 'off'))
  await app.page.reload()
  await app.open(pdf())
  await wait(900)
  await app.next()
  await app.waitHeard('1章の見出し')
  await app.waitQuiet()
  expect(await app.heardText()).toBe('1章の見出し')
  expect(lectures(app)).toHaveLength(0)
})

/** 読んだ文を全部つないだもの */
const said = async (app: AppDriver) => (await app.heard()).map((h) => h.text).join('')
/** 先に作るほうも、すぐ作るほうも、ms だけ遅れて届く */
const slow = (ms: number) => (c: Call) => ({ delay: ms, ...whole(c) })

test('話がまだできていないときは、待つ間にページ番号と題を読み、そのまま話につなげる', async ({ app }) => {
  app.api.set('/api/lecture', slow(1500))
  await app.open(pdf())
  const pressed = await app.page.evaluate(() => performance.now())
  await app.next()
  await app.waitHeard('1ページ目')
  expect((await app.heard())[0].at - pressed).toBeLessThan(1000)
  await expect.poll(async () => (await app.state()).text).toBe('1ページ目。1章の見出し。')
  await app.waitHeard('このページはここまでです')
  expect(await said(app)).toBe('1ページ目。1章の見出し。では、1章の話を始めます。1章で大事なのは、水を先に入れることです。だから1章では、粉はあとに入れます。このページはここまでです。')
})

test('題を読んでいる間に ▼ を押すと、題だけを飛ばして、最初の文から話す', async ({ app }) => {
  app.api.set('/api/lecture', slow(700))
  await app.fake((e) => void (e.charMs = 250))
  await app.open(pdf())
  await app.next()
  await app.waitHeard('1ページ目')
  await wait(900)
  await app.fake((e) => void (e.charMs = 20))
  await app.next()
  await app.waitHeard('このページはここまでです')
  expect(await said(app)).toMatch(/では、1章の話を始めます。1章で大事なのは/)
})

test('待つ間に次のページの題を読み始めたら、画面もそのページになる。止めて ▼ を押すと、そのページの始めから', async ({ app }) => {
  app.api.set('/api/lecture', (c) => (pageOf(c) === 1 ? whole(c) : { delay: 5000, ...whole(c) }))
  await app.open(pdf(3))
  await wait(900)
  await app.next()
  await app.waitHeard('このページはここまでです')
  await app.next()
  await app.waitHeard('2ページ目。')
  await expect.poll(async () => (await app.state()).page).toBe('2/3')
  await expect(app.button('■ 止める')).toBeEnabled()
  await app.button('■ 止める').click()
  const before = (await app.heard()).length
  await wait(5200)
  expect((await app.heard()).length).toBe(before)
  await app.next()
  await app.waitHeard('では、2章の話を始めます')
  expect((await app.state()).page).toBe('2/3')
})

test('題を読んだあとで話を作れなかったら、題を言い終えてから、書いてある順に読む', async ({ app }) => {
  app.api.set('/api/lecture', { delay: 700, status: 500, body: { error: '混み合っています。' } })
  await app.open(pdf())
  await app.next()
  await app.waitHeard('このページはここまでです')
  // 題は 2 回読まない
  expect(await said(app)).toMatch(/^1ページ目。1章の見出し。(?!.*1章の見出し).*1章の書いてある文です1章の終わりの文です/)
  expect((await app.heard()).filter((h) => h.cut)).toEqual([])
  expect(app.errors).toEqual([])
})
