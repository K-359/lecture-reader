import { defineConfig } from '@playwright/test'

/** 公開版と同じビルド（VOICEVOX などなし・Service Worker あり）でも確かめたいときは E2E_PROD=1 */
const prod = process.env.E2E_PROD === '1'
const WEB = 'http://127.0.0.1:5399'
const PROD = 'http://127.0.0.1:5397'

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.e2e\.ts$/,
  outputDir: './.results',
  // 同時に動かすブラウザは 1 つだけ（ファンのない Mac を熱くしない。モックサーバーの番号も 1 つ）
  workers: 1,
  fullyParallel: false,
  timeout: 45_000,
  expect: { timeout: 5_000 },
  reporter: [['list']],
  use: {
    browserName: 'webkit',
    baseURL: prod ? PROD : WEB,
    // iPad Air の横向き
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
    deviceScaleFactor: 2,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    actionTimeout: 5_000,
    // 外へは何も出さない。手元のサーバー以外への通信は、行き先のないプロキシへ向かって必ず失敗する
    proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1,localhost' },
    serviceWorkers: 'block',
  },
  webServer: prod
    ? {
        command: 'npx vite build --config e2e/vite.config.ts --logLevel error && npx vite preview --config e2e/vite.config.ts',
        cwd: '..',
        url: PROD,
        timeout: 120_000,
      }
    : { command: 'npx vite --config e2e/vite.config.ts --logLevel error', cwd: '..', url: WEB, timeout: 60_000 },
})
