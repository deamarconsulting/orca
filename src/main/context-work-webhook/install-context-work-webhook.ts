import type { AgentTransitionDetector } from '../agent-hooks/observations/agent-transition-detector'
import type { FolderWorkspace } from '../../shared/folder-workspaces/folder-workspace-types'
import { parseWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import {
  ContextWorkWebhook,
  readContextWorkWebhookConfig,
  type ContextWorkWebhookPayload
} from './context-work-webhook'

type ListedWorktree = { id: string; path: string; branch: string }

export type ContextWorkWebhookSources = {
  transitions: Pick<AgentTransitionDetector, 'subscribe' | 'latestRow'>
  listWorktrees: () => readonly ListedWorktree[] | undefined
  getFolderWorkspaces?: () => readonly Pick<FolderWorkspace, 'id' | 'folderPath'>[]
}

function workspaceOf(
  sources: ContextWorkWebhookSources,
  workspaceKey: string
): { workspacePath?: string; branch?: string } {
  const scope = parseWorkspaceKey(workspaceKey)
  if (scope?.type === 'folder') {
    const folder = sources
      .getFolderWorkspaces?.()
      .find((item) => item.id === scope.folderWorkspaceId)
    return folder ? { workspacePath: folder.folderPath } : {}
  }
  const id = scope?.type === 'worktree' ? scope.worktreeId : workspaceKey
  const worktree = sources.listWorktrees()?.find((item) => item.id === id)
  if (!worktree) {
    return {}
  }
  const branch = worktree.branch.replace(/^refs\/heads\//, '')
  return { workspacePath: worktree.path, ...(branch ? { branch } : {}) }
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
  return sources.transitions.subscribe((change) => {
    // The webhook must never affect the agent: any failure here is swallowed.
    try {
      if (change.kind !== 'moved') {
        return
      }
      const event =
        change.to === 'working' && change.from !== 'working'
          ? 'worker.started'
          : change.from === 'working' && change.to === 'done'
            ? 'worker.finished'
            : null
      if (!event) {
        return
      }
      const row = sources.transitions.latestRow(change.paneKey)
      const sessionId = row?.providerSession?.id ?? row?.orcaSessionId ?? undefined
      const payload: Omit<ContextWorkWebhookPayload, 'at'> = {
        event,
        ...(row?.agentType ? { agent: row.agentType } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...workspaceOf(sources, change.workspace.worktreeId)
      }
      sender.emit(`pane:${change.paneKey}`, payload)
    } catch (error) {
      console.warn('[context-work-webhook] skipped a state change', error)
    }
  })
}
