/**
 * 端末（iPad・PC のブラウザ）の中に覚えておくもの。サーバーには送らない。
 * - 最近開いた PDF と、最後に見ていたページ（次に開いたとき、続きから読めるように）
 * - 図の説明（同じ図をもう一度押したら、AI に聞き直さずにすぐ読む）
 * - ページの図の範囲（順に読むとき、図をまとめて説明するため。AI に聞くのは1ページ1回）
 *
 * PDF は中身のハッシュ（SHA-256）で見分ける。名前を変えても同じ PDF なら同じものとして扱う。
 * 保存に失敗しても（容量がいっぱい・プライベートブラウズなど）、アプリはそのまま使えるようにする。
 */
import type { Explanation, ExplainStep, MathItem, PageInfo, TableRow } from './api'

/** 覚えておく PDF の数。古いものから消す */
const MAX_FILES = 5
/** 1 ページに覚えておく図の説明の数 */
const MAX_EXPLANATIONS_PER_PAGE = 20

/**
 * AI に聞いて覚えたものの版。聞き方を変えて前の答えが使えなくなったら上げる（前のものは、その PDF を次に開いたときに消す）。
 * 2: 式を LaTeX で書き起こすようにした
 * 3: 読む順と題を、図の範囲と一緒に答えさせるようにした。図の説明の作り方も変えた
 * 4: 意味で読む文を、読む順で分けたまとまりごとに作るようにした。行の取り出し方も変わったので、行の範囲で覚えた答えは使えない
 * 5: 図の説明を、他人事の報告ではなく、作った講師が教える話し方に直した
 */
const GENERATION = 'v5'
const pageKey = (id: string, page: number) => `${id}:${GENERATION}:${page}`

export type RecentFile = { id: string; name: string; page: number; openedAt: number }
type FileRecord = RecentFile & { data: Blob }
/** picked: 利用者が囲んだ範囲の説明（図の全体とは限らない） */
export type SavedExplanation = Explanation & { picked?: boolean }
type ExplanationRecord = { key: string; items: SavedExplanation[] }

/** 最後に見ていたページは、保存の容量がいっぱいで PDF を覚えられないときのために、別の場所（localStorage）にも覚える */
const PAGES_KEY = 'lastPages'
const MAX_PAGES = 50

function lastPages(): [id: string, page: number][] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(PAGES_KEY) ?? '[]')
    return Array.isArray(list) ? (list as [string, number][]).filter((e) => Array.isArray(e) && Number.isInteger(e[1]) && e[1] > 0) : []
  } catch {
    return []
  }
}

const lastPageOf = (id: string) => lastPages().find(([key]) => key === id)?.[1]

let dbPromise: Promise<IDBDatabase> | null = null

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('lecture-reader', 1)
    req.onupgradeneeded = () => {
      const d = req.result
      d.createObjectStore('files', { keyPath: 'id' })
      d.createObjectStore('explanations', { keyPath: 'key' })
    }
    req.onsuccess = () => {
      const d = req.result
      // ブラウザがつながりを切ることがある（iPad で長く裏に回していたときなど）。次に使うときにつなぎ直す
      d.onclose = forgetDb
      d.onversionchange = () => {
        d.close()
        forgetDb()
      }
      resolve(d)
    }
    req.onerror = () => {
      forgetDb()
      reject(req.error)
    }
  })
  return dbPromise
}

function forgetDb() {
  dbPromise = null
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function store(name: 'files' | 'explanations', mode: IDBTransactionMode) {
  try {
    return (await db()).transaction(name, mode).objectStore(name)
  } catch {
    // つながりが切れていた。つなぎ直して、もう一度だけ試す
    forgetDb()
    return (await db()).transaction(name, mode).objectStore(name)
  }
}

/** PDF の中身から ID を作る */
export async function fileIdOf(data: ArrayBuffer): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 開いた PDF を覚える。すでに覚えていれば、最後に見ていたページを返す */
export async function rememberFile(id: string, name: string, data: Blob): Promise<number> {
  let page = lastPageOf(id) ?? 1
  try {
    const files = await store('files', 'readwrite')
    const old = (await done(files.get(id))) as FileRecord | undefined
    page = lastPageOf(id) ?? old?.page ?? 1
    await done(files.put({ id, name, data, page, openedAt: Date.now() } satisfies FileRecord))
    // 多すぎたら古いものから消す（その PDF の図の説明も消す）
    const all = ((await done((await store('files', 'readonly')).getAll())) as FileRecord[]).sort(
      (a, b) => b.openedAt - a.openedAt,
    )
    for (const f of all.slice(MAX_FILES)) await forgetFile(f.id)
    void forgetOldAnswers(id).catch(() => undefined)
    // iPad の Safari が容量不足のときに勝手に消さないよう頼んでおく（断られても困らない）
    void navigator.storage?.persist?.()
    return page
  } catch (e) {
    // 容量がいっぱいで覚えられなくても、前に見ていたページは返す
    console.warn('PDF を端末に覚えられませんでした', e)
    return page
  }
}

/** 前の版で覚えた、AI の答えを消す */
async function forgetOldAnswers(id: string): Promise<void> {
  const explanations = await store('explanations', 'readwrite')
  const keys = (await done(explanations.getAllKeys())) as string[]
  for (const key of keys.filter((k) => k.startsWith(`${id}:`) && !k.startsWith(`${id}:${GENERATION}:`))) await done(explanations.delete(key))
}

export async function forgetFile(id: string): Promise<void> {
  try {
    await done((await store('files', 'readwrite')).delete(id))
    const explanations = await store('explanations', 'readwrite')
    const keys = (await done(explanations.getAllKeys())) as string[]
    for (const key of keys.filter((k) => k.startsWith(`${id}:`))) await done(explanations.delete(key))
  } catch (e) {
    console.warn('覚えた PDF を消せませんでした', e)
  }
}

/** 最近開いた PDF（新しい順） */
export async function recentFiles(): Promise<RecentFile[]> {
  try {
    const all = (await done((await store('files', 'readonly')).getAll())) as FileRecord[]
    return all
      .sort((a, b) => b.openedAt - a.openedAt)
      .map(({ id, name, page, openedAt }) => ({ id, name, page: lastPageOf(id) ?? page, openedAt }))
  } catch {
    return []
  }
}

export async function loadFile(id: string): Promise<File | null> {
  try {
    const rec = (await done((await store('files', 'readonly')).get(id))) as FileRecord | undefined
    return rec ? new File([rec.data], rec.name, { type: 'application/pdf' }) : null
  } catch {
    return null
  }
}

/** 最後に見ていたページを覚える */
export async function rememberPage(id: string, page: number): Promise<void> {
  try {
    const others = lastPages().filter(([key]) => key !== id)
    localStorage.setItem(PAGES_KEY, JSON.stringify([[id, page], ...others].slice(0, MAX_PAGES)))
  } catch {
    // 覚えられなくても読むのには困らない
  }
  try {
    const files = await store('files', 'readwrite')
    const rec = (await done(files.get(id))) as FileRecord | undefined
    if (rec && rec.page !== page) await done(files.put({ ...rec, page }))
  } catch {
    // 覚えられなくても読むのには困らない
  }
}

export async function savedExplanations(id: string, page: number): Promise<SavedExplanation[]> {
  try {
    const rec = (await done((await store('explanations', 'readonly')).get(pageKey(id, page)))) as ExplanationRecord | undefined
    return rec?.items ?? []
  } catch {
    return []
  }
}

export async function rememberExplanation(id: string, page: number, ex: SavedExplanation): Promise<void> {
  if (!ex.bbox) return
  try {
    const key = pageKey(id, page)
    const explanations = await store('explanations', 'readwrite')
    const rec = (await done(explanations.get(key))) as ExplanationRecord | undefined
    const items = [ex, ...(rec?.items ?? [])].slice(0, MAX_EXPLANATIONS_PER_PAGE)
    await done(explanations.put({ key, items } satisfies ExplanationRecord))
  } catch (e) {
    console.warn('図の説明を端末に覚えられませんでした', e)
  }
}

type FiguresRecord = { key: string } & PageInfo
type TableRecord = { key: string; rows: TableRow[] }
type MathRecord = { key: string; items: MathItem[] }

/**
 * ページの図の範囲と要点。まだ聞いていなければ null。
 * 図の説明と同じ置き場所に「:figures」を付けた名前で置く（PDF を消すと一緒に消える）
 */
export async function savedFigures(id: string, page: number): Promise<PageInfo | null> {
  try {
    const rec = (await done((await store('explanations', 'readonly')).get(`${pageKey(id, page)}:figures`))) as FiguresRecord | undefined
    if (!rec) return null
    const { key: _, ...info } = rec
    return info
  } catch {
    return null
  }
}

export async function rememberFigures(id: string, page: number, info: PageInfo): Promise<void> {
  try {
    await done((await store('explanations', 'readwrite')).put({ key: `${pageKey(id, page)}:figures`, ...info } satisfies FiguresRecord))
  } catch (e) {
    console.warn('ページの図の範囲を端末に覚えられませんでした', e)
  }
}

/** 式の書き起こし。まだ聞いていなければ null */
export async function savedMath(id: string, page: number): Promise<MathItem[] | null> {
  try {
    const rec = (await done((await store('explanations', 'readonly')).get(`${pageKey(id, page)}:math`))) as MathRecord | undefined
    return rec?.items ?? null
  } catch {
    return null
  }
}

export async function rememberMath(id: string, page: number, items: MathItem[]): Promise<void> {
  try {
    await done((await store('explanations', 'readwrite')).put({ key: `${pageKey(id, page)}:math`, items } satisfies MathRecord))
  } catch (e) {
    console.warn('式の書き起こしを端末に覚えられませんでした', e)
  }
}

type GistRecord = { key: string; gists: Record<string, string> }

/** 式とコードを意味で読む文（gists.ts）。まだ聞いていなければ null */
export async function savedGists(id: string, page: number): Promise<Record<string, string> | null> {
  try {
    const rec = (await done((await store('explanations', 'readonly')).get(`${pageKey(id, page)}:gist`))) as GistRecord | undefined
    return rec?.gists ?? null
  } catch {
    return null
  }
}

export async function rememberGists(id: string, page: number, gists: Record<string, string>): Promise<void> {
  try {
    await done((await store('explanations', 'readwrite')).put({ key: `${pageKey(id, page)}:gist`, gists } satisfies GistRecord))
  } catch (e) {
    console.warn('式の説明を端末に覚えられませんでした', e)
  }
}

/** 表を1行ずつ読む文。key は表の範囲から作る名前。まだ聞いていなければ null */
export async function savedTableRows(id: string, page: number, key: string): Promise<TableRow[] | null> {
  try {
    const rec = (await done((await store('explanations', 'readonly')).get(`${pageKey(id, page)}:table:${key}`))) as TableRecord | undefined
    return rec?.rows ?? null
  } catch {
    return null
  }
}

export async function rememberTableRows(id: string, page: number, key: string, rows: TableRow[]): Promise<void> {
  try {
    await done((await store('explanations', 'readwrite')).put({ key: `${pageKey(id, page)}:table:${key}`, rows } satisfies TableRecord))
  } catch (e) {
    console.warn('表の行を端末に覚えられませんでした', e)
  }
}

type LectureRecord = { key: string; steps: ExplainStep[] }

/** ページを通して読むときの講義（lectures.ts）。まだ作っていなければ null */
export async function savedLecture(id: string, page: number): Promise<ExplainStep[] | null> {
  try {
    const rec = (await done((await store('explanations', 'readonly')).get(`${pageKey(id, page)}:lecture`))) as LectureRecord | undefined
    return rec?.steps.length ? rec.steps : null
  } catch {
    return null
  }
}

export async function rememberLecture(id: string, page: number, steps: ExplainStep[]): Promise<void> {
  try {
    await done((await store('explanations', 'readwrite')).put({ key: `${pageKey(id, page)}:lecture`, steps } satisfies LectureRecord))
  } catch (e) {
    console.warn('ページの話を端末に覚えられませんでした', e)
  }
}
