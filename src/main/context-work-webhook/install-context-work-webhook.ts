import type {
  AgentPaneChange,
  AgentTransitionDetector
} from '../agent-hooks/observations/agent-transition-detector'
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { FolderWorkspace } from '../../shared/folder-workspaces/folder-workspace-types'
import { parseWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import {
  ContextWorkWebhook,
  readContextWorkWebhookConfig,
  type ContextWorkWebhookEventName
} from './context-work-webhook'

type ListedWorktree = { id: string; path: string; branch: string }
type Moved = Extract<AgentPaneChange, { kind: 'moved' }>
type Row = AgentStatusIpcPayload

export type ContextWorkWebhookSources = {
  transitions: Pick<AgentTransitionDetector, 'subscribe' | 'latestRow'>
  listWorktrees: () => readonly ListedWorktree[] | undefined
  getFolderWorkspaces?: () => readonly Pick<FolderWorkspace, 'id' | 'folderPath'>[]
  botOfPane?: (paneKey: string) => string | null | undefined
}

const MAX_TEXT = 8_000

const iso = (ms: number | undefined): string | undefined =>
  ms === undefined ? undefined : new Date(ms).toISOString()

const clip = (text: string | undefined): string | undefined =>
  text && text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text

function workspaceOf(
  sources: ContextWorkWebhookSources,
  workspaceKey: string
): { path?: string; branch?: string } {
  const scope = parseWorkspaceKey(workspaceKey)
  if (scope?.type === 'folder') {
    const folder = sources
      .getFolderWorkspaces?.()
      .find((item) => item.id === scope.folderWorkspaceId)
    return folder ? { path: folder.folderPath } : {}
  }
  const id = scope?.type === 'worktree' ? scope.worktreeId : workspaceKey
  const worktree = sources.listWorktrees()?.find((item) => item.id === id)
  if (!worktree) {
    return {}
  }
  const branch = worktree.branch.replace(/^refs\/heads\//, '')
  return { path: worktree.path, ...(branch ? { branch } : {}) }
}

function eventFor(change: Moved, row: Row | null): ContextWorkWebhookEventName {
  switch (change.to) {
    case 'working':
      return change.from === 'needs-you' ? 'agent.resumed' : 'agent.started'
    case 'needs-you':
      return 'agent.needs_input'
    case 'rest': {
      // A turn the user stopped rests instead of reaching done; keep why it stopped.
      const outcome = row?.mainAgent?.outcome
      return row?.state === 'done' &&
        (row.interrupted || outcome === 'cancellation' || outcome === 'superseded')
        ? 'agent.interrupted'
        : 'agent.ended'
    }
    case 'done': {
      const outcome = row?.mainAgent?.outcome
      if (row?.sessionBoundary) {
        return 'agent.session_boundary'
      }
      if (change.transition === 'errored' || outcome === 'failure') {
        return 'agent.errored'
      }
      return row?.interrupted || outcome === 'cancellation' || outcome === 'interruption'
        ? 'agent.interrupted'
        : 'agent.finished'
    }
  }
}

function payloadFor(
  sources: ContextWorkWebhookSources,
  change: Moved,
  row: Row | null,
  actorRow: Row | null,
  event: ContextWorkWebhookEventName
): { event: ContextWorkWebhookEventName; [field: string]: unknown } {
  const botId = sources.botOfPane?.(change.paneKey) ?? undefined
  const workspace = workspaceOf(sources, change.workspace.worktreeId)
  return {
    event,
    actor: {
      type: actorRow?.orchestration ? 'worker' : botId ? 'bot' : 'agent',
      agent: actorRow?.agentType,
      model: actorRow?.model,
      sessionId: actorRow?.providerSession?.id,
      orcaSessionId: actorRow?.orcaSessionId ?? undefined,
      botId,
      paneKey: change.paneKey,
      tabId: actorRow?.tabId,
      terminalHandle: actorRow?.terminalHandle
    },
    workspace: {
      ...workspace,
      worktreeId: change.workspace.worktreeId,
      sshHostId: change.workspace.sshHostId ?? undefined,
      cwd: row?.providerSession?.cwd
    },
    transition: { from: change.from, to: change.to, kind: change.transition ?? undefined },
    state: row && {
      state: row.state,
      workingMode: row.workingMode,
      outcome: row.mainAgent?.outcome,
      failure: row.mainAgent?.failure,
      interrupted: row.interrupted,
      sessionBoundary: row.sessionBoundary,
      stateStartedAt: iso(row.stateStartedAt),
      turnStartedAt: iso(row.turnStartedAt),
      turnEndedAt: iso(row.turnEndedAt),
      turnEndDisposition: row.turnEndDisposition
    },
    activity: row && {
      prompt: clip(row.prompt),
      toolName: row.toolName,
      toolInput: clip(row.toolInput),
      interactivePrompt: clip(row.interactivePrompt),
      lastAssistantMessage: clip(row.lastAssistantMessage)
    },
    programStatus: row?.programStatus && {
      ...row.programStatus,
      observedAt: iso(row.programStatus.observedAt)
    },
    orchestration: row?.orchestration,
    subagents: row?.subagents
  }
}

/** Reads CONTEXT_WORK_WEBHOOK_URL once; without it nothing is subscribed. Returns a detach function. */
export function installContextWorkWebhook(
  sources: ContextWorkWebhookSources,
  env: Record<string, string | undefined> = process.env,
  webhook?: ContextWorkWebhook
): () => void {
  const config = readContextWorkWebhookConfig(env)
  if (!config) {
    return () => {}
  }
  const sender =
    webhook ??
    new ContextWorkWebhook({
      config,
      fetch: globalThis.fetch,
      setTimer: (callback, ms) => setTimeout(callback, ms).unref(),
      now: Date.now,
      warn: (message) => console.warn(message)
    })
  const lastRows = new Map<string, Row>()
  return sources.transitions.subscribe((change) => {
    // The webhook must never affect the agent: any failure here is swallowed.
    try {
      if (change.kind !== 'moved') {
        return
      }
      const row = sources.transitions.latestRow(change.paneKey)
      if (row) {
        if (lastRows.size >= 500) {
          for (const oldest of lastRows.keys()) {
            lastRows.delete(oldest)
            break
          }
        }
        lastRows.set(change.paneKey, row)
      }
      const event = eventFor(change, row)
      // Once the row is gone (agent ended) the last one still names who it was.
      const actorRow = row ?? lastRows.get(change.paneKey) ?? null
      sender.emit(`pane:${change.paneKey}`, payloadFor(sources, change, row, actorRow, event))
    } catch (error) {
      console.warn('[context-work-webhook] skipped a state change', error)
    }
  })
}
