import { defineConfig, mergeConfig } from 'vite'
import base from '../vite.config.ts'

/** テスト用の画面。/api は本物の API サーバーではなく、テストが立てるモック（e2e/support/mockApi.ts）へつなぐ */
export const WEB_PORT = 5399
export const PROD_PORT = 5397
export const MOCK_API_PORT = 5398

export default defineConfig((env) => {
  const config = typeof base === 'function' ? base(env) : base
  const merged = mergeConfig(config as object, {
    cacheDir: 'e2e/.vite',
    build: { outDir: 'e2e/.dist', emptyOutDir: true },
  })
  const proxy = { '/api': `http://127.0.0.1:${MOCK_API_PORT}` }
  merged.server = { port: WEB_PORT, strictPort: true, host: '127.0.0.1', proxy, hmr: false, watch: null }
  merged.preview = { port: PROD_PORT, strictPort: true, host: '127.0.0.1', proxy }
  return merged
})
