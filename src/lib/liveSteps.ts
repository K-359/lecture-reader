import type { ExplainStep } from './api'

/**
 * 図のくわしい説明の、書けたところまで。1 文ずつ届くので、全部そろうのを待たずに読み始められる。
 * 先読みで頼んだものを、図に着いたときに途中から受け取れるよう、届いた文はためておく
 */
export class LiveSteps {
  steps: ExplainStep[] = []
  state: 'writing' | 'done' | 'failed' = 'writing'
  /** 失敗したときに伝える文 */
  problem = ''
  private watchers = new Set<() => void>()

  add(step: ExplainStep) {
    if (this.state !== 'writing') return
    this.steps = [...this.steps, step]
    this.tell()
  }
  /** 全部そろった。steps には、届いた文を含む全部を渡す */
  finish(steps: ExplainStep[]) {
    if (this.state !== 'writing') return
    this.steps = steps
    this.state = 'done'
    this.tell()
  }
  fail(problem: string) {
    if (this.state !== 'writing') return
    this.problem = problem
    this.state = 'failed'
    this.tell()
  }
  /** 今の状態と、変わるたびに fn を呼ぶ。fn が false を返したらやめる */
  watch(fn: () => boolean) {
    if (!fn()) return
    const each = () => {
      if (!fn()) this.watchers.delete(each)
    }
    this.watchers.add(each)
  }
  private tell() {
    for (const w of [...this.watchers]) w()
  }
}
