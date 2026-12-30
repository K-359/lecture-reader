import { test as base, expect, type Page } from '@playwright/test'
import { installFakes } from './fakes.ts'
import { MockApi } from './mockApi.ts'

export { expect }
export { ndjson, type Reply, type Call } from './mockApi.ts'

export type Heard = { by: 'server' | 'browser'; text: string; at: number; end: number | null; cut: boolean; quiet?: boolean }

/** 画面を動かす道具。声・マイク・API はすべて偽物（fakes.ts・mockApi.ts） */
export class AppDriver {
  /** 画面の中で起きた例外（あれば不具合） */
  errors: string[] = []
  constructor(
    readonly page: Page,
    readonly api: MockApi,
  ) {
    page.on('pageerror', (e) => this.errors.push(e.message))
  }

  async start() {
    await this.page.goto('/')
    await expect(this.page.getByRole('button', { name: 'PDFを開く' })).toBeVisible()
  }

  /** ファイルを選んで開く。wait: 開き終わる（ページ番号が出る）まで待つ */
  async open(data: Buffer, name = 'a.pdf', wait = true) {
    await this.page.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/pdf', buffer: data })
    if (!wait) return
    await expect(this.page.locator('canvas.page-canvas')).toHaveAttribute('aria-label', new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} の `))
    await this.painted()
  }

  /** ページの絵が描き終わるまで待つ */
  async painted() {
    await expect
      .poll(() =>
        this.page.evaluate(() => {
          const c = document.querySelector<HTMLCanvasElement>('canvas.page-canvas')
          if (!c || c.width < 301 || c.height < 151) return false
          return c.getContext('2d')!.getImageData(5, 5, 1, 1).data[3] > 0
        }),
      )
      .toBe(true)
  }

  /** ページの中の位置（0〜1）をマウスで押す。touch: true なら指でタップする */
  async press(fx: number, fy: number, opts: { touch?: boolean } = {}) {
    const b = (await this.page.locator('canvas.page-canvas').boundingBox())!
    const x = b.x + b.width * fx
    const y = b.y + b.height * fy
    if (opts.touch) await this.page.touchscreen.tap(x, y)
    else await this.page.mouse.click(x, y)
  }

  /** ページの中を (x0,y0) から (x1,y1) まで（0〜1）マウスで囲む */
  async drag(x0: number, y0: number, x1: number, y1: number) {
    const b = (await this.page.locator('canvas.page-canvas').boundingBox())!
    await this.page.mouse.move(b.x + b.width * x0, b.y + b.height * y0)
    await this.page.mouse.down()
    await this.page.mouse.move(b.x + b.width * x1, b.y + b.height * y1, { steps: 5 })
    await this.page.mouse.up()
  }

  button(name: string | RegExp) {
    return this.page.getByRole('button', { name })
  }
  next() {
    return this.button('▼ 次').click()
  }
  prev() {
    return this.button('▲ 前').click()
  }

  /** 鳴った文の記録（途中で止められたものは cut: true。鳴っている途中のものは end: null） */
  heard(): Promise<Heard[]> {
    return this.page.evaluate(() => (window as any).__e2e.heard)
  }
  async heardText() {
    return (await this.heard()).map((h) => h.text).join('｜')
  }
  /** この文字を含む文が鳴るまで待つ */
  async waitHeard(text: string | RegExp, timeout = 8000) {
    await expect.poll(() => this.heardText(), { timeout }).toMatch(text instanceof RegExp ? text : new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
  /** 声が終わって静かになるまで待つ */
  async waitQuiet(timeout = 15000) {
    await expect(this.button('■ 止める')).toBeDisabled({ timeout })
  }
  /** 偽物の設定を変える。例: app.fake((e) => { e.charMs = 200 }) */
  fake(fn: (e2e: any) => void) {
    return this.page.evaluate(`(${fn.toString()})(window.__e2e)`)
  }

  /** 今の画面の様子（利用者に見えているもの） */
  state() {
    return this.page.evaluate(() => {
      const shown = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].map((e) => e.innerText.trim())
      return {
        page: shown('.page-count')[0] ?? '',
        text: shown('.reader-text')[0] ?? null,
        badges: shown('.badge'),
        alerts: shown('[role=alert]'),
        glow: Boolean(document.querySelector('.thinking-glow.on')),
        highlights: document.querySelectorAll('.highlight').length,
        chromeHidden: Boolean(document.querySelector('.app.chrome-hidden')),
        canvas: document.querySelector('canvas.page-canvas')?.getAttribute('aria-label') ?? null,
        crashed: document.getElementById('root')!.childElementCount === 0,
      }
    })
  }
}

export const test = base.extend<{ app: AppDriver }, { mockServer: MockApi }>({
  mockServer: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright は、使うものを { } で受け取る書き方を求める
    async ({}, provide) => {
      const api = new MockApi()
      await api.start(5398)
      await provide(api)
      await api.stop()
    },
    { scope: 'worker' },
  ],
  app: async ({ page, mockServer }, provide) => {
    mockServer.reset()
    await page.addInitScript(installFakes)
    const app = new AppDriver(page, mockServer)
    // 公開版の守り（public/_headers）に引っかかって動かなかった部品。E2E_PROD=1 のときだけ守りが付くので、ふだんは空のまま
    const blocked: string[] = []
    await page.exposeFunction('__blocked', (what: string) => blocked.push(what))
    await page.addInitScript(() =>
      document.addEventListener('securitypolicyviolation', (e) => (window as unknown as { __blocked: (w: string) => void }).__blocked(`${e.effectiveDirective} ${e.blockedURI}`)),
    )
    await app.start()
    await provide(app)
    expect(blocked, '守りの設定（CSP）が止めた部品').toEqual([])
  },
})
