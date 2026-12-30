/**
 * 開発用のサーバーを、この PC（と、npm run dev:lan のときは同じ Wi-Fi）の画面からだけ使えるようにするための確かめ。
 *
 * 127.0.0.1 だけで待ち受けていても、悪意のあるサイトは、自分のドメインの行き先を 127.0.0.1 に付け替えて、
 * 利用者のブラウザから呼ばせることができる（DNS リバインディング）。そのときの Host はそのサイトの名前になるので、
 * localhost か IP アドレスで呼ばれたときだけ通す
 */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return false
  const name = host.replace(/:\d+$/, '').toLowerCase()
  return name === 'localhost' || name.endsWith('.localhost') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(name) || /^\[[0-9a-f:.]+\]$/.test(name)
}
