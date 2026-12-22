import { type AppDriver, expect, ndjson, test, known } from '../support/app.ts'
import { makePdf, pdfs } from '../support/pdfs.ts'

// 画面の大きさ・拡大・指とマウスの不具合（確定したもの）。直ったら known() を外す

/** 右下に 1 文だけあるスライド（読むと画面が右下へ寄る） */
const cornerPdf = () => makePdf([{ items: [{ text: '左上の見出し', x: 60, y: 40, size: 36 }, { text: '右下にある短い文です。', x: 640, y: 440 }] }])

const canvasRect = (app: AppDriver) =>
  app.page.evaluate(() => {
    const r = document.querySelector('canvas.page-canvas')!.getBoundingClientRect()
    return { left: r.left, top: r.top, width: r.width, height: r.height }
  })
/** ページのうち、画面で実際に見えている高さ */
const visiblePdfHeight = (app: AppDriver) =>
  app.page.evaluate(() => {
    const c = document.querySelector('canvas.page-canvas')!.getBoundingClientRect()
    const v = document.querySelector('.viewer')!.getBoundingClientRect()
    return Math.max(0, Math.min(c.bottom, v.bottom, innerHeight) - Math.max(c.top, v.top, 0))
  })
/** 下の帯のボタンのうち、画面の外にはみ出しているもの */
const buttonsOutside = (app: AppDriver) =>
  app.page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.edge-bar .btn')]
      .filter((b) => getComputedStyle(b).visibility !== 'hidden')
      .map((b) => ({ name: b.innerText.trim(), r: b.getBoundingClientRect() }))
      .filter(({ r }) => r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1)
      .map(({ name, r }) => `${name}（下端 ${Math.round(r.bottom)}・右端 ${Math.round(r.right)}）`),
  )
const resize = async (app: AppDriver, width: number, height: number) => {
  await app.page.setViewportSize({ width, height })
  await app.page.waitForTimeout(400)
}
const hide = (app: AppDriver) => app.button('隠す（スペース）').click()

test('layout-1: 囲んでいる間に声が終わって画面が戻っても、囲み始めた場所から囲まれる', async ({ app }) => {
  known()
  await app.fake((e) => (e.charMs = 200))
  await app.open(cornerPdf(), 'c.pdf')
  await hide(app)
  await app.page.waitForTimeout(300)
  const home = await canvasRect(app)
  await app.press(0.75, 0.84)
  await app.waitHeard('右下にある短い文です。')
  await app.page.waitForTimeout(1100) // 寄り終わるまで
  const zoomed = await canvasRect(app)
  expect(zoomed.width).toBeGreaterThan(home.width * 1.2)
  const start = { x: 300, y: 200 }
  const want = { x: (start.x - zoomed.left) / zoomed.width, y: (start.y - zoomed.top) / zoomed.height }
  await app.page.mouse.move(start.x, start.y)
  await app.page.mouse.down()
  await app.page.mouse.move(start.x + 60, start.y + 60, { steps: 3 })
  await app.waitQuiet()
  await app.page.waitForTimeout(1300) // 画面が引きに戻り終わるまで
  await app.page.mouse.move(800, 500, { steps: 3 })
  await app.page.mouse.up()
  await expect.poll(() => app.api.of('/api/explain').length).toBe(1)
  const sent = app.api.of('/api/explain')[0].body.target
  expect(Math.abs(sent.left - want.x), `始点の横: 押した所 ${want.x.toFixed(3)}・送った ${sent.left.toFixed(3)}`).toBeLessThan(0.03)
  expect(Math.abs(sent.top - want.y), `始点の縦: 押した所 ${want.y.toFixed(3)}・送った ${sent.top.toFixed(3)}`).toBeLessThan(0.03)
})

test('layout-2: 画面分割の幅でも、下の帯のボタンが全部画面の中にある', async ({ app }) => {
  known()
  await app.open(pdfs.a(), 'a.pdf')
  await hide(app)
  // 横向きの iPad を半分に分けた幅（iPad Air 585・iPad mini 561・古い iPad 507）と、3 分の 1（375）
  for (const [w, h] of [[585, 820], [561, 744], [507, 768], [375, 820]]) {
    await resize(app, w, h)
    expect.soft(await buttonsOutside(app), `${w}×${h}`).toEqual([])
  }
})

test('layout-3: 画面分割や表示の拡大で狭くても、開いた直後に PDF が見える', async ({ app }) => {
  known()
  // iPad の半分の幅と、Mac（1440×900）でブラウザの表示を 200% にしたとき
  for (const [w, h] of [[590, 820], [720, 450]]) {
    await resize(app, w, h)
    await app.open(pdfs.a(), `a${w}.pdf`)
    expect.soft(await visiblePdfHeight(app), `${w}×${h} で見える PDF の高さ`).toBeGreaterThan(60)
  }
  expect.soft(await buttonsOutside(app), '720×450 で画面の外のボタン').toEqual([])
})

test('layout-4: ボタンが 1 列に並ぶなら、下の帯は 1 段分の高さにする', async ({ app }) => {
  known()
  await app.open(pdfs.a(), 'a.pdf')
  await hide(app)
  for (const [w, h] of [[1180, 820], [1133, 744]]) {
    await resize(app, w, h)
    const s = await app.page.evaluate(() => {
      const bar = document.querySelector('.edge-bar')!
      const tops = [...bar.children].map((g) => Math.round(g.getBoundingClientRect().top))
      return { rows: new Set(tops).size, bar: bar.getBoundingClientRect().height, button: bar.querySelector('.btn')!.getBoundingClientRect().height, page: document.querySelector('.page')!.getBoundingClientRect().width }
    })
    // 段ごとのすき間（12px）を超える余りが、1 列のときに上下に空いていない
    if (s.rows === 1) expect.soft(s.bar - s.button, `${w}×${h}: 帯 ${s.bar}・ボタン ${s.button}`).toBeLessThanOrEqual(13)
    expect.soft(s.page, `${w}×${h}: 16:9 のページは横幅いっぱい`).toBeGreaterThanOrEqual(w - 2)
  }
})

test('layout-5: 押した指が少し（12px）すべっても、押した所の文を読む', async ({ app }) => {
  known()
  await app.open(pdfs.a(), 'a.pdf')
  await hide(app)
  await app.page.waitForTimeout(300)
  const r = await canvasRect(app)
  await app.page.evaluate(
    ({ x, y }) => {
      Element.prototype.setPointerCapture = () => {} // 作り物の指には使えない
      const c = document.elementFromPoint(x, y)!
      const send = (type: string, dx: number, dy: number) =>
        c.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x + dx, clientY: y + dy }))
      send('pointerdown', 0, 0)
      send('pointermove', 4, 4)
      send('pointermove', 9, 8)
      send('pointerup', 9, 8)
      c.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x + 9, clientY: y + 8 }))
    },
    { x: r.left + r.width * 0.2, y: r.top + r.height * 0.33 },
  )
  await app.waitHeard(/./)
  expect(app.api.of('/api/explain').map((c) => c.body.target)).toEqual([])
  expect(await app.heardText()).toContain('項目その一です。')
})

test('layout-6: 文の上をまっすぐ横へなぞっても、何かが読まれる', async ({ app }) => {
  known()
  // 本物のサーバーと同じ検査をする（幅か高さが 0 の範囲は断る。server/app.ts の isExplainTarget）
  app.api.set('/api/explain', (c) => {
    const t = c.body.target
    if (t.type === 'rect' && !(t.left < t.right && t.top < t.bottom)) return { status: 400, body: { error: 'リクエストの形式が正しくありません。' } }
    const s = { kind: 'diagram', summary: '図のひとことです。', bbox: { left: 0.1, top: 0.1, right: 0.5, bottom: 0.5 } }
    return { body: ndjson({ type: 'summary', ...s }, { type: 'done', ...s, steps: [] }) }
  })
  await app.open(pdfs.a(), 'a.pdf')
  await app.drag(0.08, 0.33, 0.4, 0.33)
  await expect.poll(async () => (await app.heardText()) || (await app.state()).badges.join('｜')).toMatch(/./)
  await app.page.waitForTimeout(500)
  expect((await app.state()).badges.join('｜')).not.toContain('リクエストの形式')
  expect(await app.heardText()).not.toBe('')
})

test('layout-7: 拡大して見ていた場所が、メニューを出して隠したあとも見える', async ({ app }) => {
  known()
  await app.open(pdfs.a(), 'a.pdf')
  await hide(app)
  await app.page.waitForTimeout(300)
  await app.page.mouse.move(1000, 600)
  await app.page.keyboard.down('Control')
  await app.page.mouse.wheel(0, -80)
  await app.page.keyboard.up('Control')
  await app.page.waitForTimeout(900)
  const center = () =>
    app.page.evaluate(() => {
      const c = document.querySelector('canvas.page-canvas')!.getBoundingClientRect()
      const v = document.querySelector('.viewer')!.getBoundingClientRect()
      return { w: c.width, x: (v.left + v.width / 2 - c.left) / c.width, y: (v.top + v.height / 2 - c.top) / c.height }
    })
  const before = await center()
  expect(before.w).toBeGreaterThan(2000)
  expect(before.x).toBeGreaterThan(0.6)
  await app.button('メニュー').click()
  await app.page.waitForTimeout(500)
  await app.button('閉じる').click()
  await app.page.waitForTimeout(700)
  const after = await center()
  expect(after.w).toBeCloseTo(before.w, 0)
  expect.soft(Math.abs(after.x - before.x), `横 ${before.x.toFixed(2)} → ${after.x.toFixed(2)}`).toBeLessThan(0.1)
  expect.soft(Math.abs(after.y - before.y), `縦 ${before.y.toFixed(2)} → ${after.y.toFixed(2)}`).toBeLessThan(0.1)
})

test('layout-8: つまみや声の一覧にフォーカスがあっても、Esc で読み上げが止まる', async ({ app }) => {
  known()
  await app.fake((e) => (e.charMs = 400))
  await app.open(pdfs.a(), 'a.pdf')
  for (const [name, target] of [['速さのつまみ', app.page.locator('.rate input').last()], ['声の一覧', app.page.getByLabel('Azure の声')]] as const) {
    await app.press(0.2, 0.33)
    await expect(app.button('■ 止める')).toBeEnabled()
    await app.page.waitForTimeout(400)
    await target.focus()
    await app.page.keyboard.press('Escape')
    await app.page.waitForTimeout(400)
    expect.soft(await app.button('■ 止める').isDisabled(), `${name}で Esc を押したら止まった`).toBe(true)
  }
})

test('layout-9・10: CLAUDE.md の数値の決まり（押せるもの 56px 以上・文字 22px 以上）', async ({ app }) => {
  known()
  app.api.set('/api/explain', { status: 500, body: { error: '読み取りに失敗しました。' } })
  await app.open(pdfs.a(), 'a.pdf')
  const small = await app.page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('button, select, input:not([type=file])')]
      .map((e) => ({ name: e.getAttribute('aria-label') ?? (e.innerText.trim() || (e.closest('label')?.innerText.trim() ?? '')), r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && (r.width < 55.5 || r.height < 55.5))
      .map(({ name, r }) => `${name} ${Math.round(r.width)}×${Math.round(r.height)}`),
  )
  expect.soft(small, '56px より小さい、押せるもの').toEqual([])
  const sizes = () => app.page.evaluate(() => [...document.querySelectorAll('.badge')].map((e) => ({ text: (e as HTMLElement).innerText, px: parseFloat(getComputedStyle(e).fontSize) })))
  for (const full of [false, true]) {
    if (full) await hide(app)
    await app.page.waitForTimeout(300)
    await app.drag(0.3, 0.3, 0.6, 0.6)
    await expect(app.page.locator('.badge.error')).toBeVisible()
    for (const b of await sizes()) expect.soft(b.px, `${full ? '全画面' : 'ふつう'}: ${b.text}`).toBeGreaterThanOrEqual(22)
  }
})
