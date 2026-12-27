/**
 * Keeps one live connection to the server, and notices when it only looks alive.
 *
 * A browser does not retry after an error page, which a proxy sends while the
 * server restarts, and it may never report a connection that died while the
 * device slept or changed networks. The server says something at least every 25
 * seconds, so silence is the sign. While there is no working connection, each
 * check also loads everything again, so the page stays current either way.
 */
export const CHECK_EVERY = 5_000
const LONGEST_SILENCE = 40_000
const FIRST_WORD_WITHIN = 10_000
const CLOSED = 2

export interface LiveListener {
  /** Something happened. The text is the event as JSON. */
  activity(data: string): void
  /** Somebody came, went or changed their profile. */
  presence(): void
  /** Something may have been missed, so load everything again. */
  refresh(): void
  state(state: 'live' | 'interrupted'): void
}

export function keepLive(connect: () => EventSource, on: LiveListener) {
  let source: EventSource
  let ready = false
  let missed = false
  let heard = 0

  const interrupted = () => {
    ready = false
    missed = true
    on.state('interrupted')
  }
  const open = () => {
    const current = (source = connect())
    heard = Date.now()
    const listen = (type: string, then: (data: string) => void) =>
      current.addEventListener(type, (message) => {
        if (current !== source) return
        heard = Date.now()
        then((message as MessageEvent<string>).data)
      })
    listen('ready', () => {
      ready = true
      if (missed) on.refresh()
      missed = false
      on.state('live')
    })
    listen('activity', on.activity)
    listen('presence', on.presence)
    listen('ping', () => {})
    current.onerror = () => {
      if (current === source) interrupted()
    }
  }
  const check = () => {
    const silence = Date.now() - heard
    if (source.readyState !== CLOSED && silence < (ready ? LONGEST_SILENCE : FIRST_WORD_WITHIN)) return
    source.close()
    interrupted()
    on.refresh()
    open()
  }

  open()
  const timer = setInterval(check, CHECK_EVERY)
  return {
    /** The person is looking again after the page was hidden, or the network came back. */
    resume() {
      on.refresh()
      check()
    },
    stop() {
      clearInterval(timer)
      source.close()
    },
  }
}
