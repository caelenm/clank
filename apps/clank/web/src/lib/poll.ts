/** Pause idle panels when the tab is hidden and refresh once on return. */
export function pollVisible(refresh: () => unknown, interval: number) {
  let timer: ReturnType<typeof setInterval> | undefined
  function update() {
    clearInterval(timer)
    if (document.hidden) return
    refresh()
    timer = setInterval(refresh, interval)
  }
  if (!document.hidden) timer = setInterval(refresh, interval)
  document.addEventListener("visibilitychange", update)
  return () => {
    clearInterval(timer)
    document.removeEventListener("visibilitychange", update)
  }
}
