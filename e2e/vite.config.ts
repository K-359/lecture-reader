import { readFileSync } from 'node:fs'
import { defineConfig, mergeConfig, type Plugin } from 'vite'
import base from '../vite.config.ts'

/** テスト用の画面。/api は本物の API サーバーではなく、テストが立てるモック（e2e/support/mockApi.ts）へつなぐ */
export const WEB_PORT = 5399
export const PROD_PORT = 5397
export const MOCK_API_PORT = 5398

/** 公開版（Cloudflare）が画面に付ける守り（public/_headers）を、テスト用の公開版にも付ける。守りのせいで動かなくなる所を見つけるため */
function publicHeaders(): Plugin {
  return {
    name: 'public-headers',
    configurePreviewServer(server) {
      const headers = [...readFileSync('public/_headers', 'utf8').matchAll(/^ {2}([\w-]+): (.+)$/gm)]
      server.middlewares.use((_req, res, next) => {
        for (const [, name, value] of headers) res.setHeader(name, value)
        next()
      })
    },
  }
}

export default defineConfig((env) => {
  const config = typeof base === 'function' ? base(env) : base
  const merged = mergeConfig(config as object, {
    plugins: [publicHeaders()],
    cacheDir: 'e2e/.vite',
    build: { outDir: 'e2e/.dist', emptyOutDir: true },
  })
  const proxy = { '/api': `http://127.0.0.1:${MOCK_API_PORT}` }
  merged.server = { port: WEB_PORT, strictPort: true, host: '127.0.0.1', proxy, hmr: false, watch: null }
  merged.preview = { port: PROD_PORT, strictPort: true, host: '127.0.0.1', proxy }
  return merged
})
