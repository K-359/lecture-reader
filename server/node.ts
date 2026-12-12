/**
 * 開発用: 手元の Node で API サーバーを動かす（npm run dev）。
 * 公開用の Cloudflare Workers では worker.ts を使う。VOICEVOX・AivisSpeech と声の聞き比べは手元でだけ使える。
 */
import { serve } from '@hono/node-server'
import { config } from 'dotenv'
import { app, describeSettings, hasCredentials, NO_KEY_MESSAGE } from './app.ts'
import { registerCompareRoutes } from './compareTts.ts'

// .env の値を、起動元のシェルから引き継いだ環境変数より優先する
config({ override: true })

// PORT ではなく API_PORT を読む。PORT は Vite 側の起動ツールが 5175 を入れてくることがあり、ぶつかって起動できなくなるため
const PORT = Number(process.env.API_PORT ?? 8787)

// 声の聞き比べ用（/compare.html）
registerCompareRoutes(app)

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`API server: http://localhost:${info.port} (${describeSettings()})`)
  if (!hasCredentials()) console.warn(`⚠ ${NO_KEY_MESSAGE}`)
})
