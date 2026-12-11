/** Web Locks as a browser grants them: shared holders together, an exclusive one alone, in request order. */
export function installLocks(): () => void {
  type Mode = 'shared' | 'exclusive'
  const held: Mode[] = []
  const waiting: { mode: Mode; grant: () => void }[] = []
  const pump = () => {
    while (waiting.length > 0) {
      const next = waiting[0]!
      if (held.length > 0 && (next.mode === 'exclusive' || held.includes('exclusive'))) return
      waiting.shift()
      next.grant()
    }
  }
  const locks = {
    request(_name: string, options: { mode: Mode; signal?: AbortSignal }, callback: () => Promise<void>) {
      return new Promise<void>((resolve, reject) => {
        const waiter = {
          mode: options.mode,
          grant: () => {
            held.push(options.mode)
            void callback().then(() => {
              held.splice(held.indexOf(options.mode), 1)
              resolve()
              pump()
            })
          },
        }
        options.signal?.addEventListener('abort', () => {
          const index = waiting.indexOf(waiter)
          if (index < 0) return
          waiting.splice(index, 1)
          reject(new DOMException('Lock request aborted', 'AbortError'))
          pump()
        })
        waiting.push(waiter)
        pump()
      })
    },
  }
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
  // Removed, there are no Web Locks, even where Node has its own (Node 24.5 and later).
  return () => { Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }) }
}
