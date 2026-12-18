import { describe, expect, it, vi } from 'vitest'
import {
  ContextWorkWebhook,
  readContextWorkWebhookConfig,
  WEBHOOK_RETRY_DELAYS_MS
} from './context-work-webhook'
import { installContextWorkWebhook } from './install-context-work-webhook'

function rig(respond: () => Promise<{ ok: boolean; status: number }>) {
  const fetchMock = vi.fn(respond)
  const timers: { callback: () => void; ms: number }[] = []
  const warn = vi.fn()
  const webhook = new ContextWorkWebhook({
    config: { url: 'http://127.0.0.1:9/hook', secret: 's3cret' },
    fetch: fetchMock as unknown as typeof fetch,
    setTimer: (callback, ms) => timers.push({ callback, ms }),
    now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
    warn
  })
  return { fetchMock, timers, warn, webhook }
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
        transitions: {
          subscribe: (fn: (change: unknown) => void) => ((listener = fn), () => {}),
          latestRow: () => row
        } as never,
        listWorktrees: () => [{ id: 'w1', path: '/repo/w1', branch: 'refs/heads/feat' }]
      },
      { CONTEXT_WORK_WEBHOOK_URL: 'http://127.0.0.1:9/hook' },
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
    const payload = emit.mock.calls[0][1]
    expect(payload.event).toBe('agent.errored')
    expect(payload.actor.type).toBe('worker')
    expect(payload.workspace).toMatchObject({ path: '/repo/w1', branch: 'feat' })
  })

  it('posts the payload with the secret header and dedupes repeats', async () => {
    const { fetchMock, webhook } = rig(async () => ({ ok: true, status: 204 }))
    webhook.emit('pane:1', { event: 'agent.started', agent: 'claude', branch: 'feat' })
    webhook.emit('pane:1', { event: 'agent.started', agent: 'claude', branch: 'feat' })
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://127.0.0.1:9/hook')
    expect((init.headers as Record<string, string>)['x-orca-webhook-secret']).toBe('s3cret')
    expect(JSON.parse(init.body as string)).toEqual({
      event: 'agent.started',
      at: '2026-01-02T03:04:05.000Z',
      agent: 'claude',
      branch: 'feat'
    })
  })

  it('retries with growing waits, then drops with a log that omits the secret', async () => {
    const { fetchMock, timers, warn, webhook } = rig(async () => {
      throw new Error('ECONNREFUSED')
    })
    webhook.emit('pane:1', { event: 'agent.finished' })
    await flush()
    for (let i = 0; i < WEBHOOK_RETRY_DELAYS_MS.length; i++) {
      expect(timers[i].ms).toBe(WEBHOOK_RETRY_DELAYS_MS[i])
      timers[i].callback()
      await flush()
    }
    expect(fetchMock).toHaveBeenCalledTimes(1 + WEBHOOK_RETRY_DELAYS_MS.length)
    expect(timers).toHaveLength(WEBHOOK_RETRY_DELAYS_MS.length)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).not.toContain('s3cret')
  })
})
