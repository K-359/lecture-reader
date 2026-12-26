import { expect, test, type AppDriver } from './support/app.ts'
import { makePdf, pdfs, slide, type Item } from './support/pdfs.ts'

// 前に見つけて直した、軽い不具合

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const t = (text: string, x: number, y: number, size = 24): Item => ({ text, x, y, size })
const title = (s: string) => t(s, 60, 40, 36)
const quick = (app: AppDriver) => app.fake((e) => void (e.charMs = 5))
const hide = (app: AppDriver) => app.button('隠す（スペース）').click()
const box = async (app: AppDriver, sel: string) => (await app.page.locator(sel).boundingBox())!

/** 何かを押し、その読み上げが終わるまでに鳴った文と、呼ばれた AI（声は除く）を返す */
async function said(app: AppDriver, act: () => Promise<unknown>) {
  const from = (await app.heard()).length
  const calls = app.api.calls.length
  await act()
  await expect.poll(async () => (await app.heard()).length, { timeout: 6000 }).toBeGreaterThan(from)
  await app.waitQuiet()
  const text = (await app.heard()).slice(from).map((h) => h.text).join('｜')
  return { text, ai: app.api.calls.slice(calls).map((c) => c.path).filter((p) => !p.startsWith('/api/tts')) }
}

// ---------- 読み間違い・読めない ----------

test('壊れたページでは、開けないと伝え、前のページの絵も文も残さない', async ({ app }) => {
  await quick(app)
  await app.open(makePdf([slide('壊', 1), { broken: true, items: [] }, slide('壊', 3)]))
  const height = (await box(app, '.page')).height
  expect((await said(app, () => app.button('次のページ').click())).text).toContain('2ページ目は、壊れていて開けません')
  expect(await app.page.locator('canvas.page-canvas').evaluate((c: HTMLCanvasElement) => c.width), '前のページの絵').toBe(0)
  expect((await box(app, '.page')).height, 'ページの枠の大きさは変えない').toBe(height)
  const press = await said(app, () => app.press(0.2, 0.33))
  expect(press.text).toContain('開けません')
  expect(press.text).not.toContain('1ページ')
  // ▼ で次のページへ進める
  expect((await said(app, () => app.next())).text).toContain('開けません')
  expect((await said(app, () => app.next())).text).toContain('壊の3ページの見出し')
  await app.painted()
})

test('▼ で壊れたページに来たら、1 回だけそう言い、もう一度 ▼ で次へ進む', async ({ app }) => {
  await quick(app)
  await app.open(makePdf([slide('壊', 1), { broken: true, items: [] }, slide('壊', 3)]))
  await said(app, () => app.press(0.2, 0.59)) // 1 ページ目の最後の項目
  const { text } = await said(app, () => app.next())
  expect(text.match(/開けません/g)).toHaveLength(1)
  expect((await app.state()).page).toBe('2/3')
  expect((await said(app, () => app.next())).text).toContain('壊の3ページの見出し')
})

test('影のために重ねた見出しを、1 回だけ読む', async ({ app }) => {
  await quick(app)
  await app.open(makePdf([{ items: [t('影付きの見出し', 63, 43, 40), t('影付きの見出し', 60, 40, 40), t('all はllのままです。', 60, 200)] }]))
  expect((await said(app, () => app.press(0.15, 0.11))).text).toBe('影付きの見出し')
  expect((await said(app, () => app.press(0.1, 0.4))).text).toContain('all はllのまま')
})

test('€・❶・⚠・短い式の μ がある行を、文字化けとみなさずに読む', async ({ app }) => {
  await quick(app)
  app.api.set('/api/math', { body: { items: [] } })
  await app.open(makePdf([{ items: [title('記号の話'), t('値段は€100です。', 60, 130), t('❶入力を読む', 60, 190), t('❷合計を出す', 60, 228), t('⚠ 電源を切らないこと', 60, 330), t('μ = 0', 60, 430)] }]))
  const at = (y: number) => said(app, () => app.press(0.08, (y + 14) / 540))
  const euro = await at(130)
  const two = await at(228)
  const warn = await at(330)
  const mu = await at(430)
  for (const r of [euro, two, warn, mu]) expect.soft(r.ai, r.text).not.toContain('/api/read')
  expect.soft(euro.text).toContain('€100')
  expect.soft(two.text).toBe('2、合計を出す')
  expect.soft(warn.text).toMatch(/^注意、\s*電源を切らないこと$/)
  expect.soft(mu.text).toBe('ミュー イコール 0')
})

test('文字化けした行は、今まで通り AI で書き起こす', async ({ app }) => {
  await quick(app)
  const lines = ['⚄ᡞ኱Ꮫ', 'φϫιη', 'φιηλ']
  for (const line of lines) {
    const garbled = await app.page.evaluate(async (s) => {
      const { textBlocks } = await import('/src/lib/textLayer.ts' as string)
      // 文字データだけを差し替えた、にせのページ
      const page = {
        getViewport: () => ({ width: 960, height: 540, transform: [1, 0, 0, -1, 0, 540] }),
        getTextContent: async () => ({ items: [{ str: s, width: 100, transform: [24, 0, 0, 24, 60, 300] }] }),
        getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      }
      return (await textBlocks(page))[0].garbled
    }, line)
    expect.soft(garbled, line).toBe(true)
  }
})

test('質問の答えに残った記号を、読み方に直して読む', async ({ app }) => {
  await quick(app)
  const answer = '面積は3×4です。だから12→答えです。'
  const nd = (...l: object[]) => l.map((o) => JSON.stringify(o) + '\n').join('')
  app.api.set('/api/ask', { chunks: [{ data: nd({ type: 'answer', text: '面積は3×4です。だか' }) }, { wait: 200, data: nd({ type: 'answer', text: 'ら12→答えです。' }) }, { wait: 50, data: nd({ type: 'done', answer, places: [] }) }] })
  await app.open(pdfs.a(), 'a.pdf')
  for (const voice of ['Azure', '標準の声']) {
    await app.button(voice).click()
    await app.fake((e) => void (e.heard.length = 0))
    await app.page.locator('.btn.ask').click()
    await app.page.locator('.btn.ask').click()
    await app.waitHeard('答えです。')
    await app.waitQuiet()
    const text = (await app.heardText()).replaceAll('｜', '')
    expect.soft(text.replace(/\s/g, ''), voice).toContain('3かける4です。')
    expect.soft(text, voice).toContain('12、矢印、答えです。')
    expect(await app.page.locator('.reader-text').innerText(), '画面には元のまま').toContain('3×4')
  }
})

test('AI が断ったときの空の結果は覚えず、開き直したら聞き直す', async ({ app }) => {
  await quick(app)
  app.api.set('/api/figures', { body: { figures: [], summary: '' } })
  app.api.set('/api/math', { body: { items: [] } })
  const file = pdfs.math()
  const read = async () => {
    for (const s of ['平均の求め方', '35', '式のない行']) {
      await app.fake((e) => void (e.heard.length = 0))
      await app.next()
      await app.waitHeard(s)
      await app.waitQuiet()
    }
    await wait(300)
  }
  await app.open(file, 'm.pdf')
  await read()
  expect(app.api.of('/api/figures'), '開いている間は 1 回だけ').toHaveLength(1)
  expect(app.api.of('/api/math')).toHaveLength(1)
  app.api.set('/api/figures', { body: { figures: [], summary: '要点です。' } })
  await app.page.reload()
  await quick(app)
  await app.open(file, 'm.pdf')
  await app.next()
  await app.waitHeard('平均の求め方')
  await expect.poll(() => app.api.of('/api/figures').length).toBe(2)
  await expect.poll(() => app.api.of('/api/math').length).toBe(2)
})

// ---------- 場所を見失う ----------

test('拡大したまま別の PDF を開いても、ページの左上から見せる', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await hide(app)
  await app.page.mouse.move(1000, 600)
  await app.page.keyboard.down('Control')
  await app.page.mouse.wheel(0, -80)
  await app.page.keyboard.up('Control')
  await wait(900)
  const scroll = () => app.page.locator('.viewer').evaluate((v) => [v.scrollLeft, v.scrollTop])
  expect(Math.min(...(await scroll()))).toBeGreaterThan(100)
  // 形の違う PDF（縦長）
  await app.open(pdfs.portrait(), 'p.pdf')
  await wait(500)
  expect(await scroll()).toEqual([0, 0])
})

test('保存の容量がいっぱいでも、最後に見ていたページから開く', async ({ app }) => {
  const full = () =>
    app.page.evaluate(() => {
      IDBObjectStore.prototype.put = () => {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
    })
  const file = pdfs.a()
  await full()
  await app.open(file, 'a.pdf')
  for (let i = 0; i < 2; i++) await app.button('次のページ').click()
  await expect(app.page.locator('.page-count')).toHaveText('3/5')
  await app.page.reload()
  await full()
  await app.open(file, 'a.pdf')
  await expect(app.page.locator('.page-count')).toHaveText('3/5')
})

test('100 ページを超えても、◀ の場所が変わらない', async ({ app }) => {
  await app.open(pdfs.many(), 'm.pdf')
  await hide(app)
  const left = async () => (await app.button('前のページ').boundingBox())!.x
  await app.button('次のページ').click()
  const before = await left()
  await app.button('次のページ').hover()
  await app.page.mouse.down()
  await expect.poll(async () => parseInt((await app.state()).page), { timeout: 20000 }).toBeGreaterThan(105)
  await app.page.mouse.up()
  await wait(300)
  expect(await left()).toBeCloseTo(before, 0)
})

test('ページの縁で押して外で離しても、囲みの枠がマウスに付いてこない', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  const b = await box(app, 'canvas.page-canvas')
  const y = b.y + b.height * 0.33
  await app.page.mouse.move(b.x + 3, y)
  await app.page.mouse.down()
  await app.page.mouse.move(b.x - 2, y)
  await app.page.mouse.move(b.x - 60, y + 40)
  await app.page.mouse.up()
  await app.page.mouse.move(b.x + 200, y + 100, { steps: 3 })
  const w1 = await app.page.locator('.selection').count()
  await app.page.mouse.move(b.x + 400, y + 150, { steps: 3 })
  expect(w1 + (await app.page.locator('.selection').count())).toBe(0)
  // 外まで囲んだときは、縁までの範囲を説明する
  await app.page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.5)
  await app.page.mouse.down()
  await app.page.mouse.move(b.x + b.width + 40, b.y + b.height * 0.9, { steps: 2 })
  await app.page.mouse.up()
  await expect.poll(() => app.api.of('/api/explain').at(-1)?.body.target.right).toBe(1)
})

test('「隠す」やスペースでメニューを隠しても、キーボードの場所が残る', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  const focused = () => app.page.evaluate(() => (document.activeElement as HTMLElement).innerText)
  await app.button('隠す（スペース）').focus()
  await app.page.keyboard.press('Enter')
  expect(await focused()).toBe('メニュー')
  await app.page.keyboard.press('Enter')
  expect((await app.state()).chromeHidden).toBe(false)
  await app.button('標準の声').focus()
  await app.page.keyboard.press(' ')
  await wait(200)
  expect((await app.state()).chromeHidden).toBe(true)
  expect(await focused()).toBe('メニュー')
})

// ---------- 見えにくい・じゃまになる ----------

test('「考え中」がはっきり見え、読み上げ用の名前も合っている', async ({ app }) => {
  app.api.set('/api/ask', { hang: true })
  await app.open(pdfs.a(), 'a.pdf')
  await app.page.locator('.btn.ask').click()
  await app.page.locator('.btn.ask').click()
  const button = app.page.getByRole('button', { name: /考え中/ })
  await expect(button).toHaveText('考え中')
  await expect(button).toHaveCSS('opacity', '1')
})

test('ログイン切れの案内は、ほかのボタンに重ならず、通信できたら消える', async ({ app }) => {
  await quick(app)
  await app.open(pdfs.scan(), 's.pdf')
  app.api.set('/api/read', (_c, nth) => (nth < 2 ? { status: 403, body: { error: 'ログインの期限が切れました。' } } : { body: { text: '読めました。' } }))
  const overlaps = () =>
    app.page.evaluate(() => {
      const b = document.querySelector('.login-banner')!.getBoundingClientRect()
      return [...document.querySelectorAll<HTMLElement>('.btn, .select, .rate, .floating-status, canvas')]
        .filter((e) => !e.closest('.login-banner'))
        .filter((e) => {
          const r = e.getBoundingClientRect()
          return r.width > 0 && Math.min(r.right, b.right) - Math.max(r.left, b.left) > 1 && Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top) > 1
        })
        .map((e) => e.innerText || e.className)
    })
  // いつもの声は、読めなかったお知らせでも使う。ログイン切れの間は使えない
  app.api.set('/api/tts', { status: 403, body: { error: 'ログインの期限が切れました。' } })
  await app.press(0.5, 0.5)
  await expect(app.page.locator('.login-banner')).toBeVisible()
  expect.soft(await overlaps(), 'メニューを出しているとき').toEqual([])
  await hide(app)
  await app.press(0.5, 0.5)
  await expect(app.page.locator('.floating-status')).toBeVisible()
  expect.soft(await overlaps(), '全画面').toEqual([])
  await app.waitQuiet()
  app.api.set('/api/tts', (c) => ({ headers: { 'Content-Type': 'audio/mpeg' }, body: Buffer.from(JSON.stringify({ tts: c.body.text, speed: 1 })) }))
  await app.press(0.5, 0.5)
  await expect(app.page.locator('.login-banner')).toBeHidden()
})

test('「視差効果を減らす」をあとからオンにしたら、寄る動きが切れる', async ({ app }) => {
  const toggle = app.button('読む所に寄る')
  await app.open(pdfs.a(), 'a.pdf')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  // 使っている間
  await app.page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  // 自分でオンにしたら、開き直してもオンのまま
  await toggle.click()
  await app.page.reload()
  await app.open(pdfs.a(), 'a.pdf')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  // アプリを閉じている間に、オフ → オン
  await app.page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(() => app.page.evaluate(() => localStorage.getItem('reducedMotion'))).toBe('off') // 切り替わりが届くまで
  await app.page.goto('about:blank')
  await app.page.emulateMedia({ reducedMotion: 'reduce' })
  await app.start()
  await app.open(pdfs.a(), 'a.pdf')
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
})
