import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from 'react'

/** 押し続けてから繰り返しを始めるまで。短すぎると、1 回だけ押したつもりでも 2 回進んでしまう */
const HOLD_DELAY_MS = 300
/** 繰り返しの間隔。ページ送りは速いほどよいので、描画が追いつかなくても番号だけは進める */
const REPEAT_MS = 30

/**
 * 押した瞬間に 1 回動き、押し続けると速く繰り返すボタンにする。
 * iPad では、キーボードのキーリピートの代わりになる（ボタンを連打しなくてよい）。
 * start() は押すたびに呼ばれ、1 歩進める関数を返す。その関数が false を返したら（端に着いたら）止める。
 * onRepeating は、繰り返しが始まったとき true、止まったとき false で呼ばれる
 */
export function useHoldRepeat(onRepeating?: (repeating: boolean) => void) {
  const timerRef = useRef<number | null>(null)
  const repeatingRef = useRef(false)
  const onRepeatingRef = useRef(onRepeating)
  useEffect(() => {
    onRepeatingRef.current = onRepeating
  }, [onRepeating])

  const setRepeating = useCallback((on: boolean) => {
    if (repeatingRef.current === on) return
    repeatingRef.current = on
    onRepeatingRef.current?.(on)
  }, [])

  const end = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setRepeating(false)
  }, [setRepeating])

  // 端に着くとボタンが押せない状態になり、ボタン自身には指を離した知らせが来ないことがあるので、画面全体で待つ
  useEffect(() => {
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    window.addEventListener('blur', end)
    return () => {
      end()
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      window.removeEventListener('blur', end)
    }
  }, [end])

  // iPad で長押ししたときの文字選択・拡大鏡を、指が触れた時点で止める（CSS の user-select だけでは出ることがある）。
  // React の onTouchStart では止められない（受け身の登録になる）ので、直接登録する。押す処理は pointer で行うので影響しない
  const blockTouch = useCallback((el: HTMLButtonElement | null) => {
    if (!el) return
    const prevent = (e: TouchEvent) => e.preventDefault()
    el.addEventListener('touchstart', prevent, { passive: false })
    return () => el.removeEventListener('touchstart', prevent)
  }, [])

  return useCallback(
    (start: () => () => boolean) => ({
      ref: blockTouch,
      onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
        if (e.button !== 0) return
        end()
        const step = start()
        if (!step()) return
        const tick = () => {
          setRepeating(true)
          if (step()) timerRef.current = window.setTimeout(tick, REPEAT_MS)
          else end()
        }
        timerRef.current = window.setTimeout(tick, HOLD_DELAY_MS)
      },
      // 指やマウスで押したときは onPointerDown で動かしたので、click ではキーボード（Enter・スペース）のときだけ動かす
      onClick: (e: MouseEvent<HTMLButtonElement>) => {
        if (e.detail === 0) start()()
      },
      // 長押しで出るメニュー（右クリックメニュー）を出さない
      onContextMenu: (e: MouseEvent<HTMLButtonElement>) => e.preventDefault(),
    }),
    [end, blockTouch, setRepeating],
  )
}
