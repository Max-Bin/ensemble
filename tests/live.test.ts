import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { keepLive } from '../src/web/live.ts'

class FakeSource extends EventTarget {
  static all: FakeSource[] = []
  readyState = 0
  onerror: (() => void) | null = null
  constructor() {
    super()
    FakeSource.all.push(this)
  }
  say(type: string, data = '{}') {
    this.readyState = 1
    this.dispatchEvent(new MessageEvent(type, { data }))
  }
  fail(readyState: number) {
    this.readyState = readyState
    this.onerror?.()
  }
  close() {
    this.readyState = 2
  }
}
const latest = () => FakeSource.all.at(-1)!

function start() {
  const on = { activity: vi.fn(), presence: vi.fn(), refresh: vi.fn(), state: vi.fn() }
  const live = keepLive(() => new FakeSource() as unknown as EventSource, on)
  return { on, live }
}
beforeEach(() => {
  FakeSource.all = []
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

test('a healthy connection is left alone', () => {
  const { on, live } = start()
  latest().say('ready')
  for (let i = 0; i < 20; i++) {
    vi.advanceTimersByTime(25_000)
    latest().say('ping')
  }
  latest().say('activity', '{"event":1}')
  expect(FakeSource.all).toHaveLength(1)
  expect(on.activity).toHaveBeenCalledWith('{"event":1}')
  expect(on.refresh).not.toHaveBeenCalled()
  expect(on.state.mock.calls).toEqual([['live']])
  live.stop()
  vi.advanceTimersByTime(120_000)
  expect(FakeSource.all).toHaveLength(1)
})

test('a connection that died without a word is replaced, and what was missed is loaded', () => {
  const { on } = start()
  const dead = latest()
  dead.say('ready')
  vi.advanceTimersByTime(46_000)
  expect(FakeSource.all).toHaveLength(2)
  expect(dead.readyState).toBe(2)
  expect(on.state).toHaveBeenLastCalledWith('interrupted')
  on.refresh.mockClear()
  latest().say('ready')
  expect(on.refresh).toHaveBeenCalledTimes(1)
  expect(on.state).toHaveBeenLastCalledWith('live')
  dead.say('activity')
  expect(on.activity).not.toHaveBeenCalled()
})

test('an error page during a restart does not end live updates for good', () => {
  const { on } = start()
  latest().say('ready')
  latest().fail(2)
  expect(on.state).toHaveBeenLastCalledWith('interrupted')
  vi.advanceTimersByTime(5_000)
  latest().fail(2)
  vi.advanceTimersByTime(5_000)
  expect(FakeSource.all).toHaveLength(3)
  latest().say('ready')
  expect(on.state).toHaveBeenLastCalledWith('live')
})

test('where live connections never work, the page still stays current', () => {
  const { on } = start()
  vi.advanceTimersByTime(60_000)
  expect(on.refresh.mock.calls.length).toBeGreaterThanOrEqual(5)
  expect(on.state).toHaveBeenLastCalledWith('interrupted')
})

test('coming back to the page loads it again at once', () => {
  const { on, live } = start()
  latest().say('ready')
  live.resume()
  expect(on.refresh).toHaveBeenCalledTimes(1)
  expect(FakeSource.all).toHaveLength(1)
  // The device slept: no timer ran, but the clock moved on.
  vi.setSystemTime(Date.now() + 600_000)
  live.resume()
  expect(FakeSource.all).toHaveLength(2)
})
