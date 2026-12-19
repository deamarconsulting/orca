import { describe, expect, it, vi } from 'vitest'
import {
  ContextWorkWebhook,
  readContextWorkWebhookConfig,
  WEBHOOK_RETRY_DELAYS_MS
} from './context-work-webhook'
import { installContextWorkWebhook } from './install-context-work-webhook'

function rig(respond: () => Promise<{ ok: boolean; status: number }>) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchStub = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return respond()
  }
  const timers: { callback: () => void; ms: number }[] = []
  const warn = vi.fn()
  const webhook = new ContextWorkWebhook({
    config: { url: 'http://127.0.0.1:9/hook', secret: 's3cret' },
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the webhook reads only ok and status from the response.
    fetch: fetchStub as unknown as typeof fetch,
    setTimer: (callback, ms) => timers.push({ callback, ms }),
    now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
    warn
  })
  return { calls, timers, warn, webhook }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

describe('context work webhook', () => {
  it('is a no-op without a valid URL', () => {
    expect(readContextWorkWebhookConfig({})).toBeNull()
    expect(readContextWorkWebhookConfig({ CONTEXT_WORK_WEBHOOK_URL: 'ftp://x' })).toBeNull()
    const subscribe = vi.fn()
    installContextWorkWebhook(
      { transitions: { subscribe, latestRow: vi.fn() }, listWorktrees: () => [] },
      {}
    )
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('tells a failed turn from a finished one and types the actor', () => {
    let listener: (change: unknown) => void = () => {}
    const emit = vi.fn()
    const row = {
      state: 'done',
      agentType: 'claude',
      orchestration: { taskId: 't1', dispatchId: 'd1' },
      mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: 1 }
    }
    installContextWorkWebhook(
      {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the installer reads only subscribe and latestRow.
        transitions: {
          subscribe: (fn: (change: unknown) => void) => ((listener = fn), () => {}),
          latestRow: () => row
        } as never,
        listWorktrees: () => [{ id: 'w1', path: '/repo/w1', branch: 'refs/heads/feat' }]
      },
      { CONTEXT_WORK_WEBHOOK_URL: 'http://127.0.0.1:9/hook' },
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the installer only calls emit.
      { emit } as never
    )
    listener({
      kind: 'moved',
      paneKey: 'p1',
      workspace: { worktreeId: 'w1', sshHostId: null },
      from: 'working',
      to: 'done',
      at: 1,
      transition: 'errored'
    })
    expect(emit.mock.calls[0][1]).toMatchObject({
      event: 'agent.errored',
      actor: { type: 'worker' },
      workspace: { path: '/repo/w1', branch: 'feat' }
    })
  })

  it('posts the payload with the secret header and dedupes repeats', async () => {
    const { calls, webhook } = rig(async () => ({ ok: true, status: 204 }))
    webhook.emit('pane:1', { event: 'agent.started', agent: 'claude', branch: 'feat' })
    webhook.emit('pane:1', { event: 'agent.started', agent: 'claude', branch: 'feat' })
    await flush()
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]
    expect(url).toBe('http://127.0.0.1:9/hook')
    expect(new Headers(init.headers).get('x-orca-webhook-secret')).toBe('s3cret')
    expect(JSON.parse(String(init.body))).toEqual({
      event: 'agent.started',
      eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      at: '2026-01-02T03:04:05.000Z',
      agent: 'claude',
      branch: 'feat'
    })
  })

  it('keeps one eventId across retries and gives a new event another', async () => {
    let attempts = 0
    const { calls, timers, webhook } = rig(async () => {
      if (++attempts === 1) {
        throw new Error('ECONNREFUSED')
      }
      return { ok: true, status: 204 }
    })
    webhook.emit('pane:1', { event: 'agent.started' })
    await flush()
    timers[0].callback()
    await flush()
    webhook.emit('pane:1', { event: 'agent.finished' })
    await flush()
    const ids = calls.map((call) => JSON.parse(String(call.init.body)).eventId)
    expect(ids).toHaveLength(3)
    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).not.toBe(ids[0])
  })

  it('retries with growing waits, then drops with a log that omits the secret', async () => {
    const { calls, timers, warn, webhook } = rig(async () => {
      throw new Error('ECONNREFUSED')
    })
    webhook.emit('pane:1', { event: 'agent.finished' })
    await flush()
    for (let i = 0; i < WEBHOOK_RETRY_DELAYS_MS.length; i++) {
      expect(timers[i].ms).toBe(WEBHOOK_RETRY_DELAYS_MS[i])
      timers[i].callback()
      await flush()
    }
    expect(calls).toHaveLength(1 + WEBHOOK_RETRY_DELAYS_MS.length)
    expect(timers).toHaveLength(WEBHOOK_RETRY_DELAYS_MS.length)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).not.toContain('s3cret')
  })
})
