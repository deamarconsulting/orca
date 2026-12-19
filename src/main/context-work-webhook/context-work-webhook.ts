import { randomUUID } from 'node:crypto'

export type ContextWorkWebhookEventName =
  | 'agent.started'
  | 'agent.resumed'
  | 'agent.needs_input'
  | 'agent.finished'
  | 'agent.errored'
  | 'agent.interrupted'
  | 'agent.session_boundary'
  | 'agent.ended'

/** `event` and `at` are fixed; the rest is the observed row, with absent fields left out. */
export type ContextWorkWebhookPayload = {
  event: ContextWorkWebhookEventName
  at: string
  [field: string]: unknown
}

const MAX_TRACKED_KEYS = 500

export type ContextWorkWebhookConfig = { url: string; secret: string | null }

export const WEBHOOK_TIMEOUT_MS = 3_000
export const WEBHOOK_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const

export function readContextWorkWebhookConfig(
  env: Record<string, string | undefined>
): ContextWorkWebhookConfig | null {
  const raw = env.CONTEXT_WORK_WEBHOOK_URL?.trim()
  if (!raw) {
    return null
  }
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null
    }
  } catch {
    return null
  }
  return { url: raw, secret: env.CONTEXT_WORK_WEBHOOK_SECRET?.trim() || null }
}

type Deps = {
  config: ContextWorkWebhookConfig
  fetch: typeof fetch
  setTimer: (callback: () => void, ms: number) => void
  now: () => number
  warn: (message: string) => void
}

/** Fire-and-forget POSTs: short timeout, growing retries, then the event is dropped. */
export class ContextWorkWebhook {
  private readonly lastEventByKey = new Map<string, ContextWorkWebhookEventName>()

  constructor(private readonly deps: Deps) {}

  /** `dedupeKey` names the session: the same event twice in a row for it is sent once. */
  emit(
    dedupeKey: string,
    payload: { event: ContextWorkWebhookEventName; [field: string]: unknown }
  ): void {
    if (this.lastEventByKey.get(dedupeKey) === payload.event) {
      return
    }
    if (this.lastEventByKey.size >= MAX_TRACKED_KEYS) {
      for (const oldest of this.lastEventByKey.keys()) {
        this.lastEventByKey.delete(oldest)
        break
      }
    }
    this.lastEventByKey.set(dedupeKey, payload.event)
    // The body is built once, so every retry carries the same eventId for the receiver to dedupe.
    const body = JSON.stringify({
      ...payload,
      eventId: randomUUID(),
      at: new Date(this.deps.now()).toISOString()
    })
    void this.send(body, payload.event, 0)
  }

  private async send(body: string, event: string, attempt: number): Promise<void> {
    const { config } = this.deps
    try {
      const response = await this.deps.fetch(config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.secret ? { 'x-orca-webhook-secret': config.secret } : {})
        },
        body,
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
      })
      if (response.ok) {
        return
      }
      this.retryOrDrop(body, event, attempt, `HTTP ${response.status}`)
    } catch (error) {
      this.retryOrDrop(body, event, attempt, error instanceof Error ? error.name : 'error')
    }
  }

  private retryOrDrop(body: string, event: string, attempt: number, reason: string): void {
    const delay = WEBHOOK_RETRY_DELAYS_MS[attempt]
    if (delay === undefined) {
      this.deps.warn(`[context-work-webhook] dropped ${event} after retries (${reason})`)
      return
    }
    this.deps.setTimer(() => void this.send(body, event, attempt + 1), delay)
  }
}
