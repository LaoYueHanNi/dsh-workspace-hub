import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { normalizePath } from '../../shared/naming.ts'
import {
  buildSessionTree,
  filterVisibleSessions,
  flattenSessionTree,
  type FlattenedSessionTreeItem,
} from '../../shared/session-tree.ts'
import type {
  ArtifactEntry,
  HubErrorCode,
  ManagedSessionRole,
  PriorityLevel,
  RequirementStatus,
  WorkTaskStatus,
  WorkTaskView,
} from '../../shared/types.ts'
import { HubRpcError, hubApi } from '../api.ts'
import type { LocaleKey, TranslateFn } from '../locales.ts'
import type { SessionLiveStatusKind } from '../store/hub-store.ts'
import type { RequirementCockpitProps } from '../view-contracts.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import { SessionStatusDot } from '../components/SessionStatusDot.tsx'
import base from '../styles/tokens-base.module.css'
import css from '../styles/cockpit.module.css'

type TaskGroupMode = 'status' | 'project'
type HandoffStatus = 'done' | 'in_review' | 'blocked'

interface PreviewDocument {
  relativePath: string
  absolutePath: string
  content: string
  truncated: boolean
}

const REQUIREMENT_STATUSES: readonly RequirementStatus[] = [
  'triage',
  'shaping',
  'in_progress',
  'in_review',
  'completed',
  'canceled',
]

const REQUIREMENT_STATUS_KEY: Readonly<Record<RequirementStatus, LocaleKey>> = {
  triage: 'req.status.triage',
  shaping: 'req.status.shaping',
  in_progress: 'req.status.in_progress',
  in_review: 'req.status.in_review',
  completed: 'req.status.completed',
  canceled: 'req.status.canceled',
}

const PRIORITY_LEVELS: readonly PriorityLevel[] = ['urgent', 'high', 'medium', 'low']

const PRIORITY_LABEL_KEY: Readonly<Record<PriorityLevel, LocaleKey>> = {
  urgent: 'req.priority.urgent',
  high: 'req.priority.high',
  medium: 'req.priority.medium',
  low: 'req.priority.low',
}

const TASK_STATUS_ORDER: readonly WorkTaskStatus[] = [
  'in_progress',
  'pending',
  'in_review',
  'blocked',
  'done',
  'canceled',
]

const TASK_STATUS_KEY: Readonly<Record<WorkTaskStatus, LocaleKey>> = {
  pending: 'task.status.pending',
  in_progress: 'task.status.in_progress',
  in_review: 'task.status.in_review',
  done: 'task.status.done',
  blocked: 'task.status.blocked',
  canceled: 'task.status.canceled',
}

const ROLE_LABEL_KEY: Readonly<Record<ManagedSessionRole, LocaleKey>> = {
  discussion: 'session.role.discussion',
  coordinator: 'session.role.coordinator',
  'project-focus': 'session.role.project-focus',
  derived: 'session.role.derived',
}

const LIVE_STATUS_KEY: Readonly<Record<SessionLiveStatusKind, LocaleKey>> = {
  attention: 'session.live.attention',
  failed: 'session.live.failed',
  running: 'session.live.running',
  unread: 'session.live.unread',
  idle: 'session.live.idle',
}

const ERROR_CODE_KEY: Readonly<Record<HubErrorCode, LocaleKey>> = {
  'bad-request': 'errors.bad-request',
  'not-found': 'errors.not-found',
  'session-ownership-conflict': 'errors.session-ownership-conflict',
  'task-revision-conflict': 'errors.task-revision-conflict',
  'task-cycle-detected': 'errors.task-cycle-detected',
  'worktree-branch-conflict': 'errors.worktree-branch-conflict',
  'worktree-service-unavailable': 'errors.worktree-service-unavailable',
  'prompt-dispatch-unavailable': 'errors.prompt-dispatch-unavailable',
  'internal-error': 'errors.internal-error',
}

function cx(...classes: ReadonlyArray<string | false | null | undefined>): string {
  return classes.filter((c): c is string => typeof c === 'string' && c.length > 0).join(' ')
}

function formatError(err: unknown, t: TranslateFn): string {
  if (err instanceof HubRpcError) {
    const localized = t(ERROR_CODE_KEY[err.code])
    return err.message !== '' && err.message !== localized ? `${localized} (${err.message})` : localized
  }
  return err instanceof Error ? err.message : String(err)
}

async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    await navigator.clipboard.writeText(text)
  }
}

function resolveChangeAbsolutePath(cwd: string, filePath: string): string {
  const trimmed = filePath.trim()
  if (/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(trimmed)) {
    return normalizePath(trimmed)
  }
  const baseDir = normalizePath(cwd).replace(/\/+$/, '')
  return normalizePath(`${baseDir}/${trimmed}`)
}

function taskStatusBadgeClass(status: WorkTaskStatus): string | undefined {
  switch (status) {
    case 'in_progress':
      return base.badgeBrand
    case 'in_review':
      return base.badgeWarn
    case 'done':
      return base.badgeSuccess
    case 'blocked':
      return base.badgeError
    case 'canceled':
      return base.badgeMuted
    case 'pending':
      return undefined
  }
}

function priorityBadgeClass(priority: PriorityLevel): string | undefined {
  switch (priority) {
    case 'urgent':
      return base.badgeError
    case 'high':
      return base.badgeWarn
    case 'medium':
      return base.badgeBrand
    case 'low':
      return base.badgeMuted
  }
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens: ReactNode[] = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let lastIndex = 0
  let match: RegExpExecArray | null = pattern.exec(text)
  let keyIdx = 0

  while (match !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index))
    }
    const raw = match[0]
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push(
        <code key={`ic-${keyIdx++}`} className={css.mdInlineCode}>
          {raw.slice(1, -1)}
        </code>,
      )
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push(<strong key={`b-${keyIdx++}`}>{raw.slice(2, -2)}</strong>)
    }
    lastIndex = match.index + raw.length
    match = pattern.exec(text)
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex))
  }
  return tokens
}

function LightweightMarkdown({ content }: { content: string }) {
  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n/g, '\n').split('\n')
    const nodes: ReactNode[] = []
    let i = 0
    let blockKey = 0

    while (i < lines.length) {
      const line = lines[i] ?? ''

      if (line.trim() === '') {
        i += 1
        continue
      }

      if (line.trimStart().startsWith('```')) {
        const codeLines: string[] = []
        i += 1
        while (i < lines.length && !(lines[i] ?? '').trimStart().startsWith('```')) {
          codeLines.push(lines[i] ?? '')
          i += 1
        }
        if (i < lines.length) i += 1
        nodes.push(
          <pre key={`code-${blockKey++}`} className={css.codePre}>
            <code>{codeLines.join('\n')}</code>
          </pre>,
        )
        continue
      }

      if (/^---+$|^\*\*\*+$/.test(line.trim())) {
        nodes.push(<hr key={`hr-${blockKey++}`} className={css.mdHr} />)
        i += 1
        continue
      }

      const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line)
      if (headingMatch !== null) {
        const level = headingMatch[1]!.length
        const body = renderInlineMarkdown(headingMatch[2]!)
        if (level === 1) {
          nodes.push(<h1 key={`h1-${blockKey++}`} className={css.mdH1}>{body}</h1>)
        } else if (level === 2) {
          nodes.push(<h2 key={`h2-${blockKey++}`} className={css.mdH2}>{body}</h2>)
        } else {
          nodes.push(<h3 key={`h3-${blockKey++}`} className={css.mdH3}>{body}</h3>)
        }
        i += 1
        continue
      }

      if (line.trimStart().startsWith('>')) {
        const quoteLines: string[] = []
        while (i < lines.length && (lines[i] ?? '').trimStart().startsWith('>')) {
          quoteLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''))
          i += 1
        }
        nodes.push(
          <blockquote key={`q-${blockKey++}`} className={css.mdQuote}>
            {renderInlineMarkdown(quoteLines.join('\n'))}
          </blockquote>,
        )
        continue
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = []
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '')) {
          items.push((lines[i] ?? '').replace(/^\s*[-*+]\s+/, ''))
          i += 1
        }
        nodes.push(
          <ul key={`ul-${blockKey++}`} className={css.mdList}>
            {items.map((item, idx) => <li key={idx}>{renderInlineMarkdown(item)}</li>)}
          </ul>,
        )
        continue
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = []
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
          items.push((lines[i] ?? '').replace(/^\s*\d+\.\s+/, ''))
          i += 1
        }
        nodes.push(
          <ol key={`ol-${blockKey++}`} className={css.mdList}>
            {items.map((item, idx) => <li key={idx}>{renderInlineMarkdown(item)}</li>)}
          </ol>,
        )
        continue
      }

      const paraLines: string[] = [line]
      i += 1
      while (
        i < lines.length
        && (lines[i] ?? '').trim() !== ''
        && !/^(?:#{1,3}\s|```|>|\s*[-*+]\s|\s*\d+\.\s|---+$|\*\*\*+$)/.test(lines[i] ?? '')
      ) {
        paraLines.push(lines[i] ?? '')
        i += 1
      }
      nodes.push(
        <p key={`p-${blockKey++}`} className={css.mdP}>
          {renderInlineMarkdown(paraLines.join('\n'))}
        </p>,
      )
    }

    return nodes
  }, [content])

  return <div className={css.mdRoot}>{blocks}</div>
}

/**
 * Requirement Cockpit: command header, Task DAG execution surface,
 * cross-repo Delivery Readiness Matrix, session lineage trees, and shared artifacts drawer.
 */
export function RequirementCockpit({
  store,
  state,
  panel,
  requirement,
  t,
  onBackToKanban,
  onOpenSession,
  onOpenFileInSessionSidebar,
  onStayOnWorkbenchBriefly,
  onOpenTaskEdit,
  onOpenFanOut,
  onOpenBindSession,
  onOpenWorktreeModal,
  onSwitchView,
  onNotify,
}: RequirementCockpitProps) {
  // Header transient states
  const [editingDesc, setEditingDesc] = useState(false)
  const [descDraft, setDescDraft] = useState('')
  const [savingHeader, setSavingHeader] = useState(false)
  const [checkingHealth, setCheckingHealth] = useState(false)
  const [rebuildingWorkspace, setRebuildingWorkspace] = useState(false)
  const [archiveStopActive, setArchiveStopActive] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [confirmDeleteReq, setConfirmDeleteReq] = useState(false)
  const [deletingReq, setDeletingReq] = useState(false)
  const [managingProjects, setManagingProjects] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Task DAG states
  const [loadingTasks, setLoadingTasks] = useState(false)
  const [taskGroupMode, setTaskGroupMode] = useState<TaskGroupMode>('status')
  const [selectedTaskIds, setSelectedTaskIds] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedHandoffs, setExpandedHandoffs] = useState<ReadonlySet<string>>(() => new Set())
  const [handoffFormTaskId, setHandoffFormTaskId] = useState<string | null>(null)
  const [handoffStatus, setHandoffStatus] = useState<HandoffStatus>('done')
  const [handoffSummary, setHandoffSummary] = useState('')
  const [handoffVerification, setHandoffVerification] = useState('')
  const [handoffArtifactsText, setHandoffArtifactsText] = useState('')
  const [submittingHandoff, setSubmittingHandoff] = useState(false)
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null)
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set())

  // Delivery Readiness Matrix states
  const [refreshingDelivery, setRefreshingDelivery] = useState(false)
  const [expandedChangeSessions, setExpandedChangeSessions] = useState<ReadonlySet<string>>(() => new Set())

  // Shared Artifacts & Preview Drawer states
  const [artifacts, setArtifacts] = useState<ArtifactEntry[]>([])
  const [loadingArtifacts, setLoadingArtifacts] = useState(false)
  const [showNewArtifact, setShowNewArtifact] = useState(false)
  const [newArtifactName, setNewArtifactName] = useState('')
  const [previewDoc, setPreviewDoc] = useState<PreviewDocument | null>(null)

  const snapshot = state.snapshot
  const capabilities = snapshot?.capabilities
  const gitWorktreeAvailable = capabilities?.gitWorktreeAvailable === true
  const promptDispatchAvailable = capabilities?.promptDispatchAvailable === true

  const tasks = state.tasksByRequirement[requirement.id]
  const taskList = tasks ?? []
  const health = state.healthByRequirement[requirement.id]
  const delivery = state.deliveryByRequirement[requirement.id]
  const unavailablePathSet = useMemo(() => new Set(health?.unavailablePaths ?? []), [health])

  const flashCopied = useCallback((key: string): void => {
    setCopiedKey(key)
    setTimeout(() => {
      setCopiedKey(cur => (cur === key ? null : cur))
    }, 1500)
  }, [])

  const loadArtifacts = useCallback(async (reqId: string): Promise<void> => {
    setLoadingArtifacts(true)
    try {
      const res = await hubApi.listArtifacts(reqId)
      setArtifacts(res.artifacts)
    } catch (err) {
      setArtifacts([])
      onNotify('error', formatError(err, t))
    } finally {
      setLoadingArtifacts(false)
    }
  }, [onNotify, t])

  // Reset requirement-scoped UI state and fetch tasks/artifacts on mount or requirement change.
  useEffect(() => {
    let cancelled = false

    setEditingDesc(false)
    setConfirmDeleteReq(false)
    setManagingProjects(false)
    setSelectedTaskIds(new Set())
    setExpandedHandoffs(new Set())
    setHandoffFormTaskId(null)
    setConfirmDeleteTaskId(null)
    setExpandedChangeSessions(new Set())
    setShowNewArtifact(false)
    setNewArtifactName('')
    setPreviewDoc(null)

    if (store.getSnapshot().tasksByRequirement[requirement.id] === undefined) {
      setLoadingTasks(true)
      void store.loadRequirementTasks(requirement.id)
        .catch((err) => {
          if (!cancelled) onNotify('error', formatError(err, t))
        })
        .finally(() => {
          if (!cancelled) setLoadingTasks(false)
        })
    }

    setLoadingArtifacts(true)
    void hubApi.listArtifacts(requirement.id)
      .then((res) => {
        if (!cancelled) setArtifacts(res.artifacts)
      })
      .catch((err) => {
        if (!cancelled) {
          setArtifacts([])
          onNotify('error', formatError(err, t))
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingArtifacts(false)
      })

    return () => {
      cancelled = true
    }
  }, [requirement.id, store, onNotify, t])

  // Close drawer or confirm dialog with Escape.
  useEffect(() => {
    if (previewDoc === null && !confirmDeleteReq) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (confirmDeleteReq) setConfirmDeleteReq(false)
        else if (previewDoc !== null) setPreviewDoc(null)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [previewDoc, confirmDeleteReq])

  // Filter all sessions for this requirement strictly through `filterVisibleSessions` (hides blank === true).
  const reqVisibleSessions = useMemo(() => {
    if (snapshot === null) return []
    const raw = Object.values(snapshot.sessions).filter(
      record => record.scope === 'requirement' && record.requirementId === requirement.id,
    )
    return filterVisibleSessions(raw, snapshot.sessionRuntime)
  }, [snapshot, requirement.id])

  const coordinatorTree = useMemo(() => {
    const coords = reqVisibleSessions.filter(record => record.role === 'coordinator')
    return flattenSessionTree(
      buildSessionTree(coords, {
        runtimeMap: snapshot?.sessionRuntime ?? {},
        includeBlank: false,
      }),
    )
  }, [reqVisibleSessions, snapshot])

  const subSessionTree = useMemo(() => {
    const subs = reqVisibleSessions.filter(record => record.role !== 'coordinator')
    return flattenSessionTree(
      buildSessionTree(subs, {
        runtimeMap: snapshot?.sessionRuntime ?? {},
        includeBlank: false,
      }),
    )
  }, [reqVisibleSessions, snapshot])

  const preferredSidebarSessionId = useMemo(() => {
    if (snapshot === null) return undefined
    const existing = reqVisibleSessions.filter(
      s => snapshot.sessionRuntime[s.sessionId]?.existsInHost !== false,
    )
    const coord = existing.find(s => s.role === 'coordinator')
    return (coord ?? existing[0])?.sessionId
  }, [snapshot, reqVisibleSessions])

  const latestUndoBatch = useMemo(() => {
    const candidates = (snapshot?.archiveBatches ?? [])
      .filter(batch => batch.requirementId === requirement.id && batch.revertedAt === undefined)
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
    return candidates[0]
  }, [snapshot, requirement.id])

  const reqCollisions = useMemo(
    () => (snapshot?.repoCollisions ?? []).filter(col => col.requirementIds.includes(requirement.id)),
    [snapshot, requirement.id],
  )

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of panel.projects) {
      map.set(p.id, p.name)
    }
    for (const p of requirement.projects) {
      map.set(p.projectId, p.nameSnapshot)
    }
    return map
  }, [panel.projects, requirement.projects])

  const selectedReadyTasks = useMemo(
    () => taskList.filter(task => task.ready && selectedTaskIds.has(task.id)),
    [taskList, selectedTaskIds],
  )

  const taskSummary = snapshot?.taskSummaries[requirement.id]

  const groupedTasks = useMemo(() => {
    if (taskGroupMode === 'status') {
      const groups: Array<{ key: string; label: string; items: WorkTaskView[] }> = []
      for (const status of TASK_STATUS_ORDER) {
        const items = taskList.filter(task => task.status === status)
        if (items.length === 0) continue
        if (status === 'pending') {
          items.sort((a, b) => Number(b.ready) - Number(a.ready))
        }
        groups.push({
          key: `status:${status}`,
          label: t(TASK_STATUS_KEY[status]),
          items,
        })
      }
      return groups
    }

    const groups: Array<{ key: string; label: string; items: WorkTaskView[] }> = []
    const seenProjectIds = new Set<string>()
    for (const proj of requirement.projects) {
      seenProjectIds.add(proj.projectId)
      const items = taskList.filter(task => task.projectId === proj.projectId)
      if (items.length > 0) {
        groups.push({
          key: `proj:${proj.projectId}`,
          label: proj.nameSnapshot,
          items,
        })
      }
    }
    for (const task of taskList) {
      if (task.projectId !== undefined && !seenProjectIds.has(task.projectId)) {
        seenProjectIds.add(task.projectId)
        const items = taskList.filter(item => item.projectId === task.projectId)
        groups.push({
          key: `proj:${task.projectId}`,
          label: projectNameById.get(task.projectId) ?? task.projectId,
          items,
        })
      }
    }
    const sharedItems = taskList.filter(task => task.projectId === undefined)
    if (sharedItems.length > 0) {
      groups.push({
        key: 'proj:shared',
        label: t('task.noProject'),
        items: sharedItems,
      })
    }
    return groups
  }, [taskGroupMode, taskList, requirement.projects, projectNameById, t])

  // ---- Header Handlers ----

  const handleStatusChange = async (status: RequirementStatus): Promise<void> => {
    if (requirement.status === status) return
    setSavingHeader(true)
    try {
      const res = await hubApi.updateRequirement({ requirementId: requirement.id, status })
      if (res.warnings.length > 0) onNotify('warn', res.warnings.join(' '))
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setSavingHeader(false)
    }
  }

  const handlePriorityChange = async (rawValue: string): Promise<void> => {
    const priority = rawValue === '' ? null : (rawValue as PriorityLevel)
    setSavingHeader(true)
    try {
      const res = await hubApi.updateRequirement({ requirementId: requirement.id, priority })
      if (res.warnings.length > 0) onNotify('warn', res.warnings.join(' '))
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setSavingHeader(false)
    }
  }

  const handleSaveDescription = async (): Promise<void> => {
    const trimmed = descDraft.trim()
    setSavingHeader(true)
    try {
      const res = await hubApi.updateRequirement({
        requirementId: requirement.id,
        description: trimmed === '' ? null : trimmed,
      })
      if (res.warnings.length > 0) onNotify('warn', res.warnings.join(' '))
      setEditingDesc(false)
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setSavingHeader(false)
    }
  }

  const handleInspectHealth = async (): Promise<void> => {
    setCheckingHealth(true)
    try {
      await store.inspectRequirementHealth(requirement.id)
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setCheckingHealth(false)
    }
  }

  const handleRebuildWorkspace = async (): Promise<void> => {
    setRebuildingWorkspace(true)
    try {
      const res = await hubApi.rebuildRequirementWorkspace(requirement.id)
      if (res.warnings.length > 0) onNotify('warn', res.warnings.join(' '))
      await store.inspectRequirementHealth(requirement.id)
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setRebuildingWorkspace(false)
    }
  }

  const handleArchiveSessions = async (): Promise<void> => {
    setArchiving(true)
    // Preserve V1 hidden defense #1: prevent DSH ui-workspace from navigating away when archiving active session.
    onStayOnWorkbenchBriefly(2000)
    try {
      const res = await hubApi.archiveRequirementSessions(requirement.id, archiveStopActive)
      onStayOnWorkbenchBriefly(1200)
      const msg = t('session.archiveResult', { archived: res.archivedIds.length })
        + (res.skippedActive.length > 0 ? t('session.archiveSkipped', { skipped: res.skippedActive.length }) : '')
      onNotify(res.skippedActive.length > 0 ? 'warn' : 'info', msg)
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setArchiving(false)
    }
  }

  const handleUndoArchive = async (): Promise<void> => {
    if (latestUndoBatch === undefined) return
    setArchiving(true)
    try {
      const res = await hubApi.unarchiveRequirementSessions(requirement.id, latestUndoBatch.id)
      onNotify('info', t('session.undoResult', { count: res.restoredIds.length }))
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setArchiving(false)
    }
  }

  const handleConfirmDeleteRequirement = async (): Promise<void> => {
    setDeletingReq(true)
    try {
      await hubApi.deleteRequirement(requirement.id)
      setConfirmDeleteReq(false)
      onBackToKanban()
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setDeletingReq(false)
    }
  }

  const handleToggleProjectInReq = async (projectId: string, currentlyAttached: boolean): Promise<void> => {
    try {
      const res = await hubApi.updateRequirement({
        requirementId: requirement.id,
        ...(currentlyAttached ? { removeProjectIds: [projectId] } : { addProjectIds: [projectId] }),
      })
      if (res.warnings.length > 0) onNotify('warn', res.warnings.join(' '))
    } catch (err) {
      onNotify('error', formatError(err, t))
    }
  }

  // ---- Task DAG Handlers ----

  const markTaskBusy = (taskId: string, busy: boolean): void => {
    setBusyTaskIds((prev) => {
      const next = new Set(prev)
      if (busy) next.add(taskId)
      else next.delete(taskId)
      return next
    })
  }

  const handleToggleCriterion = async (task: WorkTaskView, idx: number, checked: boolean): Promise<void> => {
    const nextCriteria = task.acceptanceCriteria.map((item, i) =>
      (i === idx ? { ...item, done: checked } : item),
    )
    markTaskBusy(task.id, true)
    try {
      const res = await hubApi.upsertTasks({
        requirementId: requirement.id,
        items: [{
          id: task.id,
          expectedRevision: task.revision,
          acceptanceCriteria: nextCriteria,
        }],
      })
      if (res.warnings.length > 0) onNotify('warn', res.warnings.join(' '))
    } catch (err) {
      onNotify('error', formatError(err, t))
      if (err instanceof HubRpcError && err.code === 'task-revision-conflict') {
        void store.loadRequirementTasks(requirement.id)
      }
    } finally {
      markTaskBusy(task.id, false)
    }
  }

  const handleOpenTaskFocusSession = async (task: WorkTaskView): Promise<void> => {
    markTaskBusy(task.id, true)
    try {
      const res = await hubApi.createRequirementSession({
        requirementId: requirement.id,
        ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
        taskId: task.id,
      })
      onOpenSession(res.sessionId)
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      markTaskBusy(task.id, false)
    }
  }

  const handleDispatchSingleTask = async (task: WorkTaskView): Promise<void> => {
    markTaskBusy(task.id, true)
    try {
      const res = await hubApi.dispatchTasks({
        requirementId: requirement.id,
        taskIds: [task.id],
        autoPrompt: true,
      })
      if (res.warnings.length > 0) {
        onNotify('warn', res.warnings.join(' '))
      } else {
        onNotify('info', t('task.fanOutResult', { count: res.dispatched.length }))
      }
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      markTaskBusy(task.id, false)
    }
  }

  const handleOpenHandoffForm = (task: WorkTaskView): void => {
    if (handoffFormTaskId === task.id) {
      setHandoffFormTaskId(null)
      return
    }
    setHandoffFormTaskId(task.id)
    setHandoffStatus(task.status === 'blocked' ? 'blocked' : 'done')
    setHandoffSummary(task.handoff?.summary ?? '')
    setHandoffVerification(task.handoff?.verification ?? '')
    setHandoffArtifactsText((task.handoff?.artifacts ?? []).join(', '))
  }

  const handleSubmitHandoff = async (task: WorkTaskView): Promise<void> => {
    const summary = handoffSummary.trim()
    if (summary === '') return
    const verification = handoffVerification.trim()
    const artifactItems = handoffArtifactsText
      .split(/[\n,]/)
      .map(s => s.trim())
      .filter(Boolean)

    setSubmittingHandoff(true)
    try {
      const res = await hubApi.handoffTask({
        requirementId: requirement.id,
        taskId: task.id,
        expectedRevision: task.revision,
        status: handoffStatus,
        summary,
        ...(verification !== '' ? { verification } : {}),
        ...(artifactItems.length > 0 ? { artifacts: artifactItems } : {}),
      })
      setHandoffFormTaskId(null)
      setExpandedHandoffs(prev => {
        const next = new Set(prev)
        next.add(task.id)
        return next
      })
      if (res.newlyReadyTasks.length > 0) {
        const ids = res.newlyReadyTasks.map(item => item.id).join(', ')
        onNotify('info', `${t('task.readyBadge')}: ${ids}`)
      }
    } catch (err) {
      onNotify('error', formatError(err, t))
      if (err instanceof HubRpcError && err.code === 'task-revision-conflict') {
        void store.loadRequirementTasks(requirement.id)
      }
    } finally {
      setSubmittingHandoff(false)
    }
  }

  const handleDeleteTask = async (taskId: string): Promise<void> => {
    markTaskBusy(taskId, true)
    try {
      await hubApi.deleteTask(requirement.id, taskId)
      setConfirmDeleteTaskId(null)
      setSelectedTaskIds(prev => {
        if (!prev.has(taskId)) return prev
        const next = new Set(prev)
        next.delete(taskId)
        return next
      })
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      markTaskBusy(taskId, false)
    }
  }

  // ---- Delivery Handlers ----

  const handleRefreshDelivery = async (): Promise<void> => {
    setRefreshingDelivery(true)
    try {
      await store.inspectRequirementDelivery(requirement.id)
    } catch (err) {
      onNotify('error', formatError(err, t))
    } finally {
      setRefreshingDelivery(false)
    }
  }

  // ---- Session Handlers ----

  const handleCreateSession = async (projectId?: string): Promise<void> => {
    try {
      const res = await hubApi.createRequirementSession({
        requirementId: requirement.id,
        ...(projectId !== undefined ? { projectId } : {}),
      })
      onOpenSession(res.sessionId)
    } catch (err) {
      onNotify('error', formatError(err, t))
    }
  }

  const handleUpdateSessionTag = async (
    sessionId: string,
    patch: { projectId?: string | null; taskId?: string | null },
  ): Promise<void> => {
    try {
      await hubApi.bindSession({
        action: 'bind',
        requirementId: requirement.id,
        sessionId,
        ...patch,
      })
    } catch (err) {
      onNotify('error', formatError(err, t))
    }
  }

  const handleUnbindSession = async (sessionId: string): Promise<void> => {
    try {
      await hubApi.bindSession({ action: 'unbind', sessionId })
    } catch (err) {
      onNotify('error', formatError(err, t))
    }
  }

  // ---- Artifact Handlers ----

  const handleCreateArtifact = async (): Promise<void> => {
    const rel = newArtifactName.trim()
    if (rel === '') return
    try {
      await hubApi.createArtifact(requirement.id, rel)
      setNewArtifactName('')
      setShowNewArtifact(false)
      await loadArtifacts(requirement.id)
    } catch (err) {
      onNotify('error', formatError(err, t))
    }
  }

  const handleOpenPreview = async (relativePath: string): Promise<void> => {
    try {
      const doc = await hubApi.readArtifact(requirement.id, relativePath)
      setPreviewDoc(doc)
    } catch (err) {
      onNotify('error', formatError(err, t))
    }
  }

  const handleOpenArtifactInSidebar = (absolutePath: string): void => {
    if (preferredSidebarSessionId === undefined) return
    onOpenFileInSessionSidebar(preferredSidebarSessionId, absolutePath)
  }

  const renderSessionRow = (item: FlattenedSessionTreeItem) => {
    const { record, runtime, depth } = item
    const liveStatus = store.getSessionLiveStatus(record.sessionId)
    const missingTaskOption = record.taskId !== undefined
      && !taskList.some(task => task.id === record.taskId)

    return (
      <div
        key={record.sessionId}
        className={css.sessionRow}
        style={depth > 0 ? { marginLeft: Math.min(depth, 4) * 18 } : undefined}
      >
        <button
          type="button"
          className={css.sessionMain}
          title={t('attention.jumpToSession')}
          onClick={() => onOpenSession(record.sessionId)}
        >
          {depth > 0 && <span className={css.hintText} aria-hidden="true">↳</span>}
          <SessionStatusDot status={liveStatus} title={t(LIVE_STATUS_KEY[liveStatus])} />
          <span className={css.sessionTitle}>{runtime?.title ?? record.sessionId}</span>
          <span className={cx(base.badge, record.role === 'coordinator' && base.badgeBrand)}>
            {t(ROLE_LABEL_KEY[record.role])}
          </span>
          {runtime?.archived === true && (
            <span className={cx(base.badge, base.badgeMuted)}>{t('session.stateArchived')}</span>
          )}
        </button>

        <div className={css.sessionControls}>
          <select
            className={css.miniSelect}
            aria-label={t('session.changeTask')}
            value={record.taskId ?? ''}
            onChange={(e) => {
              const nextTaskId = e.target.value === '' ? null : e.target.value
              void handleUpdateSessionTag(record.sessionId, { taskId: nextTaskId })
            }}
          >
            <option value="">{t('session.noTaskTag')}</option>
            {missingTaskOption && (
              <option value={record.taskId!}>{record.taskId}</option>
            )}
            {taskList.map(task => (
              <option key={task.id} value={task.id}>{task.id} {task.title}</option>
            ))}
          </select>

          <select
            className={css.miniSelect}
            aria-label={t('session.changeProject')}
            value={record.projectId ?? ''}
            onChange={(e) => {
              // Explicitly send `projectId: null` to clear the tag (V2 mandatory regression #1).
              const nextProjectId = e.target.value === '' ? null : e.target.value
              void handleUpdateSessionTag(record.sessionId, { projectId: nextProjectId })
            }}
          >
            <option value="">{t('session.noProjectTag')}</option>
            {requirement.projects.map(p => (
              <option key={p.projectId} value={p.projectId}>{p.nameSnapshot}</option>
            ))}
          </select>

          <button
            type="button"
            className={cx(base.btn, base.btnSm, base.btnGhost)}
            onClick={() => void handleUnbindSession(record.sessionId)}
          >
            {t('session.unbind')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={css.cockpitRoot}>
      {/* Command Header */}
      <header className={css.commandHeader}>
        <div className={css.headerRow}>
          <div className={css.titleGroup}>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              onClick={onBackToKanban}
            >
              ← {t('req.backToKanban')}
            </button>
            <h2 className={css.reqTitle} title={requirement.title}>{requirement.title}</h2>
            <select
              className={css.prioritySelect}
              aria-label={t('req.priority')}
              disabled={savingHeader}
              value={requirement.priority ?? ''}
              onChange={e => void handlePriorityChange(e.target.value)}
            >
              <option value="">{t('req.priority')}: {t('common.none')}</option>
              {PRIORITY_LEVELS.map(level => (
                <option key={level} value={level}>{t(PRIORITY_LABEL_KEY[level])}</option>
              ))}
            </select>
            {requirement.priority !== undefined && (
              <span className={cx(base.badge, priorityBadgeClass(requirement.priority))}>
                {t(PRIORITY_LABEL_KEY[requirement.priority])}
              </span>
            )}
          </div>

          <div className={css.inlineGroup}>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              onClick={() => onSwitchView('topology')}
            >
              {t('view.topology')}
            </button>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              onClick={() => onSwitchView('plan')}
            >
              {t('view.plan')}
            </button>
          </div>
        </div>

        {/* Editable description summary */}
        {editingDesc ? (
          <div className={css.descEditor}>
            <textarea
              className={base.textarea}
              rows={2}
              value={descDraft}
              placeholder={t('req.descriptionPlaceholder')}
              onChange={e => setDescDraft(e.target.value)}
            />
            <div className={css.inlineGroup}>
              <button
                type="button"
                className={cx(base.btn, base.btnSm, base.btnPrimary)}
                disabled={savingHeader}
                onClick={() => void handleSaveDescription()}
              >
                {t('common.save')}
              </button>
              <button
                type="button"
                className={cx(base.btn, base.btnSm)}
                disabled={savingHeader}
                onClick={() => setEditingDesc(false)}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <div className={css.descDisplay}>
            <span className={cx(css.descText, (requirement.description ?? '').trim() === '' && css.descPlaceholder)}>
              {(requirement.description ?? '').trim() !== '' ? requirement.description : t('req.descriptionPlaceholder')}
            </span>
            <button
              type="button"
              className={cx(base.btn, base.btnSm, base.btnGhost)}
              onClick={() => {
                setDescDraft(requirement.description ?? '')
                setEditingDesc(true)
              }}
            >
              {t('common.edit')}
            </button>
          </div>
        )}

        {/* 6-state status switcher & directory path */}
        <div className={css.headerRow}>
          <div className={css.statusStrip} role="group" aria-label={t('req.status')}>
            {REQUIREMENT_STATUSES.map((status) => {
              const active = requirement.status === status
              return (
                <button
                  key={status}
                  type="button"
                  disabled={savingHeader}
                  aria-pressed={active}
                  className={cx(
                    css.statusBtn,
                    active && css.statusBtnActive,
                    active && status === 'in_progress' && css.statusBtnActiveProgress,
                    active && status === 'completed' && css.statusBtnActiveDone,
                    active && status === 'canceled' && css.statusBtnActiveCanceled,
                  )}
                  onClick={() => void handleStatusChange(status)}
                >
                  {t(REQUIREMENT_STATUS_KEY[status])}
                </button>
              )
            })}
          </div>

          <div className={css.pathBar}>
            <span className={css.pathText} title={requirement.dirPath}>{requirement.dirPath}</span>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              onClick={() => {
                void copyToClipboard(requirement.dirPath)
                flashCopied('req-dir')
              }}
            >
              {copiedKey === 'req-dir' ? t('common.copied') : t('common.copy')}
            </button>
          </div>
        </div>

        {/* Quick Actions Row */}
        <div className={css.headerRow}>
          <div className={css.inlineGroup}>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              disabled={checkingHealth}
              onClick={() => void handleInspectHealth()}
            >
              {checkingHealth ? t('common.loading') : t('req.inspectHealth')}
            </button>

            {requirement.worktreeMode.enabled ? (
              <>
                <span className={cx(base.badge, base.badgeBrand)}>
                  {t('worktree.modeTag')}: {requirement.worktreeMode.defaultBranch ?? '-'}
                </span>
                <button
                  type="button"
                  className={cx(base.btn, base.btnSm, base.btnDanger)}
                  disabled={!gitWorktreeAvailable}
                  title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
                  onClick={() => onOpenWorktreeModal('clean')}
                >
                  {t('worktree.clean')}
                </button>
              </>
            ) : (
              <button
                type="button"
                className={cx(base.btn, base.btnSm)}
                disabled={!gitWorktreeAvailable || requirement.projects.length === 0}
                title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
                onClick={() => onOpenWorktreeModal('enable')}
              >
                {t('worktree.enable')}
              </button>
            )}

            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              disabled={archiving || reqVisibleSessions.length === 0}
              onClick={() => void handleArchiveSessions()}
            >
              {t('session.archiveAll')}
            </button>

            <label className={css.checkInlineLabel}>
              <Checkbox checked={archiveStopActive} onChange={setArchiveStopActive} />
              <span>{t('session.archiveForce')}</span>
            </label>

            {latestUndoBatch !== undefined && (
              <button
                type="button"
                className={cx(base.btn, base.btnSm)}
                disabled={archiving}
                onClick={() => void handleUndoArchive()}
              >
                {t('session.undoArchive')}
              </button>
            )}
          </div>

          <button
            type="button"
            className={cx(base.btn, base.btnSm, base.btnDanger)}
            onClick={() => setConfirmDeleteReq(true)}
          >
            {t('req.delete')}
          </button>
        </div>

        {/* Health & Collision Banners */}
        {reqCollisions.map(col => (
          <div key={col.repoPath} className={cx(base.banner, base.bannerError)}>
            <span>
              {t('attention.repoCollisionDetail', {
                name: col.projectName,
                count: col.requirementIds.length,
              })}
            </span>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              disabled={!gitWorktreeAvailable}
              title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
              onClick={() => onOpenWorktreeModal('enable')}
            >
              {t('attention.enableWorktreeQuick')}
            </button>
          </div>
        ))}

        {health?.workspaceExists === false && (
          <div className={cx(base.banner, base.bannerWarn)}>
            <span>{t('req.workspaceMissing')}</span>
            <button
              type="button"
              className={cx(base.btn, base.btnSm, base.btnPrimary)}
              disabled={rebuildingWorkspace}
              onClick={() => void handleRebuildWorkspace()}
            >
              {rebuildingWorkspace ? t('common.loading') : t('req.rebuildWorkspace')}
            </button>
          </div>
        )}

        {health?.dirExists === false && (
          <div className={cx(base.banner, base.bannerError)}>
            <span>{t('req.dirMissing')}</span>
          </div>
        )}
      </header>

      {/* Main Scrollable Body */}
      <div className={css.bodyScroll}>
        {/* Attached Sub-Projects Strip */}
        <section className={css.section}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>
              <span>{t('req.selectProjects')}</span>
              <span className={base.badge}>{requirement.projects.length}</span>
            </h3>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              onClick={() => setManagingProjects(prev => !prev)}
            >
              {managingProjects ? t('common.close') : `+ ${t('req.manageProjects')}`}
            </button>
          </div>

          {managingProjects && (
            <div className={css.manageList}>
              {panel.projects.map((p) => {
                const attached = requirement.projects.some(ref => ref.projectId === p.id)
                return (
                  <label key={p.id} className={base.checkRow}>
                    <Checkbox
                      checked={attached}
                      onChange={() => void handleToggleProjectInReq(p.id, attached)}
                    />
                    <span className={css.projectName}>{p.name}</span>
                    <span className={css.projectPath} style={{ marginLeft: 'auto' }}>{p.path}</span>
                  </label>
                )
              })}
            </div>
          )}

          {requirement.projects.length > 0 && (
            <div className={css.projectGrid}>
              {requirement.projects.map((proj) => {
                const missing = unavailablePathSet.has(proj.mountedPath)
                return (
                  <div key={proj.projectId} className={cx(css.projectCard, missing && css.projectCardWarn)}>
                    <div className={css.projectTop}>
                      <span className={css.projectName}>{proj.nameSnapshot}</span>
                      <div className={css.inlineGroup}>
                        {proj.worktree !== undefined && (
                          <span className={cx(base.badge, base.badgeBrand)}>{t('worktree.modeTag')}</span>
                        )}
                        {missing && (
                          <span className={cx(base.badge, base.badgeWarn)}>{t('req.pathMissing')}</span>
                        )}
                      </div>
                    </div>
                    <div className={css.projectPath} title={proj.mountedPath}>
                      {proj.worktree !== undefined
                        ? `${proj.worktree.branch} · ${proj.mountedPath}`
                        : proj.mountedPath}
                    </div>
                    <div className={css.projectFooter}>
                      <span className={css.hintText}>
                        {proj.worktree !== undefined ? proj.worktree.baseBranch : t('req.mountedMainRepo')}
                      </span>
                      <button
                        type="button"
                        className={cx(base.btn, base.btnSm)}
                        onClick={() => void handleCreateSession(proj.projectId)}
                      >
                        + {t('req.openProjectSession')}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* Task DAG Operation Section */}
        <section className={css.section}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>
              <span>{t('task.sectionTitle')}</span>
              {taskSummary !== undefined && taskSummary.total > 0 && (
                <span className={base.badge}>
                  {t('req.tasksProgress', { done: taskSummary.done, total: taskSummary.total })}
                </span>
              )}
              {taskSummary !== undefined && taskSummary.ready > 0 && (
                <span className={cx(base.badge, base.badgeSuccess)}>
                  {t('task.readyBadge')} {taskSummary.ready}
                </span>
              )}
            </h3>

            <div className={css.inlineGroup}>
              <div className={css.segmented} role="group">
                <button
                  type="button"
                  className={cx(css.segBtn, taskGroupMode === 'status' && css.segBtnActive)}
                  onClick={() => setTaskGroupMode('status')}
                >
                  {t('task.groupByStatus')}
                </button>
                <button
                  type="button"
                  className={cx(css.segBtn, taskGroupMode === 'project' && css.segBtnActive)}
                  onClick={() => setTaskGroupMode('project')}
                >
                  {t('task.groupByProject')}
                </button>
              </div>

              <button
                type="button"
                className={cx(base.btn, base.btnSm, selectedReadyTasks.length > 0 && base.btnPrimary)}
                disabled={selectedReadyTasks.length === 0}
                onClick={() => onOpenFanOut(selectedReadyTasks)}
              >
                {t('task.fanOutButton', { count: selectedReadyTasks.length })}
              </button>

              <button
                type="button"
                className={cx(base.btn, base.btnSm, base.btnPrimary)}
                onClick={() => onOpenTaskEdit()}
              >
                + {t('task.new')}
              </button>
            </div>
          </div>

          {loadingTasks && tasks === undefined ? (
            <div className={base.emptyState}>{t('common.loading')}</div>
          ) : taskList.length === 0 ? (
            <div className={base.emptyState}>
              <p className={base.emptyDesc}>{t('task.empty')}</p>
              <button
                type="button"
                className={cx(base.btn, base.btnSm, base.btnPrimary)}
                onClick={() => onOpenTaskEdit()}
              >
                + {t('task.new')}
              </button>
            </div>
          ) : (
            groupedTasks.map(group => (
              <div key={group.key} className={css.taskGroup}>
                <div className={css.taskGroupHeader}>
                  <span>{group.label}</span>
                  <span className={base.badge}>{group.items.length}</span>
                </div>

                {group.items.map((task) => {
                  const isBusy = busyTaskIds.has(task.id)
                  const isSelected = selectedTaskIds.has(task.id)
                  const handoffExpanded = expandedHandoffs.has(task.id)
                  const handoffFormOpen = handoffFormTaskId === task.id
                  const projLabel = task.projectId !== undefined
                    ? (projectNameById.get(task.projectId) ?? task.projectId)
                    : t('task.noProject')

                  return (
                    <article
                      key={task.id}
                      className={cx(
                        css.taskCard,
                        task.ready && css.taskCardReady,
                        task.status === 'blocked' && css.taskCardBlocked,
                      )}
                    >
                      <div className={css.taskCardTop}>
                        <div className={css.taskCardLeft}>
                          {task.ready && (
                            <Checkbox
                              checked={isSelected}
                              disabled={isBusy}
                              ariaLabel={t('task.selectForFanOut')}
                              onChange={(checked) => {
                                setSelectedTaskIds((prev) => {
                                  const next = new Set(prev)
                                  if (checked) next.add(task.id)
                                  else next.delete(task.id)
                                  return next
                                })
                              }}
                            />
                          )}
                          <span className={css.taskId}>{task.id}</span>
                          <span className={css.taskTitle}>{task.title}</span>
                          <span className={cx(base.badge, taskStatusBadgeClass(task.status))}>
                            {t(TASK_STATUS_KEY[task.status])}
                          </span>
                          {task.ready && (
                            <span className={cx(base.badge, base.badgeSuccess)}>
                              {t('task.readyBadge')}
                            </span>
                          )}
                          {task.priority !== undefined && (
                            <span className={cx(base.badge, priorityBadgeClass(task.priority))}>
                              {t(PRIORITY_LABEL_KEY[task.priority])}
                            </span>
                          )}
                          <span className={base.badge}>{projLabel}</span>
                        </div>
                      </div>

                      {task.description !== undefined && task.description.trim() !== '' && (
                        <p className={css.taskDesc}>{task.description}</p>
                      )}

                      {(task.unresolvedBlockers.length > 0 || task.writeScopeWarnings.length > 0) && (
                        <div className={css.taskWarnRow}>
                          {task.unresolvedBlockers.length > 0 && (
                            <span className={cx(base.badge, base.badgeMuted)}>
                              {t('task.unresolvedBlockers', { ids: task.unresolvedBlockers.join(', ') })}
                            </span>
                          )}
                          {task.writeScopeWarnings.map((warn, idx) => (
                            <span key={`${warn.taskId}-${idx}`} className={cx(base.badge, base.badgeWarn)}>
                              {t('task.writeScopeWarn', { taskId: warn.taskId, scope: warn.scope })}
                            </span>
                          ))}
                        </div>
                      )}

                      {task.acceptanceCriteria.length > 0 && (
                        <div className={css.criteriaList}>
                          <span className={css.criteriaTitle}>{t('task.acceptanceCriteria')}</span>
                          {task.acceptanceCriteria.map((criterion, idx) => (
                            <label key={idx} className={css.criterionRow}>
                              <Checkbox
                                checked={criterion.done}
                                disabled={isBusy}
                                onChange={checked => void handleToggleCriterion(task, idx, checked)}
                              />
                              <span className={cx(criterion.done && css.criterionDone)}>{criterion.text}</span>
                            </label>
                          ))}
                        </div>
                      )}

                      {task.handoff !== undefined && (
                        <div>
                          <button
                            type="button"
                            className={cx(base.btn, base.btnSm, base.btnGhost)}
                            onClick={() => {
                              setExpandedHandoffs((prev) => {
                                const next = new Set(prev)
                                if (next.has(task.id)) next.delete(task.id)
                                else next.add(task.id)
                                return next
                              })
                            }}
                          >
                            {handoffExpanded ? '▾' : '▸'} {t('task.handoffTitle')}
                          </button>
                          {handoffExpanded && (
                            <div className={css.handoffBox}>
                              <div className={css.handoffField}>
                                <span className={css.handoffLabel}>{t('task.handoffSummary')}</span>
                                <span className={css.handoffValue}>{task.handoff.summary}</span>
                              </div>
                              {task.handoff.verification !== undefined && task.handoff.verification !== '' && (
                                <div className={css.handoffField}>
                                  <span className={css.handoffLabel}>{t('task.handoffVerification')}</span>
                                  <span className={css.handoffValue}>{task.handoff.verification}</span>
                                </div>
                              )}
                              {task.handoff.artifacts !== undefined && task.handoff.artifacts.length > 0 && (
                                <div className={css.handoffField}>
                                  <span className={css.handoffLabel}>{t('task.handoffArtifacts')}</span>
                                  <div className={css.inlineGroup}>
                                    {task.handoff.artifacts.map((art, idx) => (
                                      <span key={idx} className={base.badge}>{art}</span>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {handoffFormOpen && (
                        <div className={css.handoffForm}>
                          <div className={css.inlineGroup}>
                            <span className={css.handoffLabel}>{t('task.handoffTitle')}</span>
                            <select
                              className={css.miniSelect}
                              value={handoffStatus}
                              onChange={e => setHandoffStatus(e.target.value as HandoffStatus)}
                            >
                              <option value="done">{t('task.status.done')}</option>
                              <option value="in_review">{t('task.status.in_review')}</option>
                              <option value="blocked">{t('task.status.blocked')}</option>
                            </select>
                          </div>
                          <textarea
                            className={base.textarea}
                            rows={2}
                            value={handoffSummary}
                            placeholder={t('task.handoffSummary')}
                            onChange={e => setHandoffSummary(e.target.value)}
                          />
                          <input
                            type="text"
                            className={base.input}
                            value={handoffVerification}
                            placeholder={`${t('task.handoffVerification')} (${t('common.optional')})`}
                            onChange={e => setHandoffVerification(e.target.value)}
                          />
                          <input
                            type="text"
                            className={base.input}
                            value={handoffArtifactsText}
                            placeholder={`${t('task.handoffArtifacts')} (${t('common.optional')})`}
                            onChange={e => setHandoffArtifactsText(e.target.value)}
                          />
                          <div className={css.inlineGroup}>
                            <button
                              type="button"
                              className={cx(base.btn, base.btnSm, base.btnPrimary)}
                              disabled={submittingHandoff || handoffSummary.trim() === ''}
                              onClick={() => void handleSubmitHandoff(task)}
                            >
                              {t('task.handoffSubmit')}
                            </button>
                            <button
                              type="button"
                              className={cx(base.btn, base.btnSm)}
                              disabled={submittingHandoff}
                              onClick={() => setHandoffFormTaskId(null)}
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                        </div>
                      )}

                      <div className={css.taskActions}>
                        <div className={css.inlineGroup}>
                          <button
                            type="button"
                            className={cx(base.btn, base.btnSm)}
                            disabled={isBusy}
                            onClick={() => void handleOpenTaskFocusSession(task)}
                          >
                            {t('task.openFocusSession')}
                          </button>
                          <button
                            type="button"
                            className={cx(base.btn, base.btnSm, task.ready && promptDispatchAvailable && base.btnPrimary)}
                            disabled={isBusy || !promptDispatchAvailable}
                            title={promptDispatchAvailable ? undefined : t('errors.prompt-dispatch-unavailable')}
                            onClick={() => void handleDispatchSingleTask(task)}
                          >
                            {t('task.dispatchWithPrompt')}
                          </button>
                          <button
                            type="button"
                            className={cx(base.btn, base.btnSm)}
                            disabled={isBusy}
                            onClick={() => handleOpenHandoffForm(task)}
                          >
                            {t('task.handoffSubmit')}
                          </button>
                        </div>

                        <div className={css.inlineGroup}>
                          <button
                            type="button"
                            className={cx(base.btn, base.btnSm, base.btnGhost)}
                            disabled={isBusy}
                            onClick={() => onOpenTaskEdit(task)}
                          >
                            {t('common.edit')}
                          </button>
                          {confirmDeleteTaskId === task.id ? (
                            <>
                              <button
                                type="button"
                                className={cx(base.btn, base.btnSm, base.btnDanger)}
                                disabled={isBusy}
                                onClick={() => void handleDeleteTask(task.id)}
                              >
                                {t('common.confirm')}
                              </button>
                              <button
                                type="button"
                                className={cx(base.btn, base.btnSm, base.btnGhost)}
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteTaskId(null)}
                              >
                                {t('common.cancel')}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className={cx(base.btn, base.btnSm, base.btnGhost, base.btnDanger)}
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteTaskId(task.id)}
                            >
                              {t('common.delete')}
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            ))
          )}
        </section>

        {/* Cross-repo Delivery Readiness Matrix */}
        <section className={css.section}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{t('delivery.title')}</h3>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              disabled={refreshingDelivery}
              onClick={() => void handleRefreshDelivery()}
            >
              {refreshingDelivery ? t('common.loading') : t('delivery.refresh')}
            </button>
          </div>

          {delivery === undefined ? (
            <div className={base.emptyState}>
              <p className={base.emptyDesc}>{t('delivery.notChecked')}</p>
              <button
                type="button"
                className={cx(base.btn, base.btnSm)}
                disabled={refreshingDelivery}
                onClick={() => void handleRefreshDelivery()}
              >
                {t('delivery.refresh')}
              </button>
            </div>
          ) : (
            <>
              {!delivery.gitWorktreeAvailable && (
                <div className={cx(base.banner, base.bannerInfo)}>
                  <span>{t('delivery.worktreeDegraded')}</span>
                </div>
              )}

              {delivery.projects.length > 0 && (
                <div className={css.tableWrap}>
                  <table className={css.matrixTable}>
                    <thead>
                      <tr>
                        <th>{t('delivery.projectCol')}</th>
                        <th>{t('delivery.mountCol')}</th>
                        <th>{t('delivery.gitCol')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {delivery.projects.map((proj) => {
                        const uncommitted = proj.uncommittedCount ?? 0
                        const ahead = proj.aheadCount ?? 0
                        const hasGitAlert = proj.conflicted === true
                          || proj.inProgressOp !== undefined
                          || uncommitted > 0
                          || ahead > 0

                        return (
                          <tr key={proj.projectId}>
                            <td>
                              <div className={css.inlineGroup}>
                                <span className={css.projectName}>{proj.name}</span>
                                {!proj.dirAvailable && (
                                  <span className={cx(base.badge, base.badgeError)}>
                                    {t('delivery.dirUnavailable')}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>
                              <div className={css.mountCell}>
                                <div className={css.inlineGroup}>
                                  <span className={cx(base.badge, proj.isWorktree && base.badgeBrand)}>
                                    {proj.isWorktree ? t('worktree.modeTag') : t('req.mountedMainRepo')}
                                  </span>
                                  {proj.branch !== undefined && (
                                    <span className={base.badge}>{proj.branch}</span>
                                  )}
                                </div>
                                <span className={css.projectPath} title={proj.mountedPath}>
                                  {proj.mountedPath}
                                </span>
                              </div>
                            </td>
                            <td>
                              {!proj.dirAvailable ? (
                                <span className={cx(base.badge, base.badgeError)}>
                                  {t('delivery.dirUnavailable')}
                                </span>
                              ) : proj.isGitRepo === false ? (
                                <span className={cx(base.badge, base.badgeMuted)}>
                                  {t('worktree.nonGitSkip')}
                                </span>
                              ) : !delivery.gitWorktreeAvailable ? (
                                <span className={css.hintText}>{t('common.noData')}</span>
                              ) : (
                                <div className={css.inlineGroup}>
                                  {proj.conflicted === true && (
                                    <span className={cx(base.badge, base.badgeError)}>
                                      {t('worktree.conflicted')}
                                    </span>
                                  )}
                                  {proj.inProgressOp !== undefined && (
                                    <span className={cx(base.badge, base.badgeWarn)}>
                                      {t('worktree.inProgress', { op: proj.inProgressOp })}
                                    </span>
                                  )}
                                  {uncommitted > 0 && (
                                    <span className={cx(base.badge, base.badgeWarn)}>
                                      {t('worktree.uncommitted', { count: uncommitted })}
                                    </span>
                                  )}
                                  {ahead > 0 && (
                                    <span className={cx(base.badge, base.badgeBrand)}>
                                      {t('worktree.ahead', { count: ahead })}
                                    </span>
                                  )}
                                  {!hasGitAlert && (
                                    <span className={cx(base.badge, base.badgeSuccess)}>
                                      {t('worktree.cleanOk')}
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Session workspaceChanges summaries */}
              <div className={css.section}>
                <div className={css.sectionHeader}>
                  <span className={css.hintText}>{t('delivery.sessionChangesTitle')}</span>
                </div>
                {delivery.sessionChanges.length === 0 ? (
                  <span className={css.hintText}>{t('delivery.noChanges')}</span>
                ) : (
                  delivery.sessionChanges.map((sc) => {
                    const expanded = expandedChangeSessions.has(sc.sessionId)
                    return (
                      <div key={`${sc.sessionId}-${sc.seq}`} className={css.sessionChangeCard}>
                        <div className={css.sessionChangeHeader}>
                          <button
                            type="button"
                            className={css.sessionChangeTitleBtn}
                            onClick={() => onOpenSession(sc.sessionId)}
                          >
                            {sc.sessionTitle}
                          </button>
                          <div className={css.inlineGroup}>
                            <span className={base.badge}>
                              {t('delivery.filesChanged', { count: sc.totalFiles })}
                            </span>
                            <span className={base.badge}>
                              {t('delivery.linesDelta', { added: sc.added, deleted: sc.deleted })}
                            </span>
                            {sc.files.length > 0 && (
                              <button
                                type="button"
                                className={cx(base.btn, base.btnSm, base.btnGhost)}
                                onClick={() => {
                                  setExpandedChangeSessions((prev) => {
                                    const next = new Set(prev)
                                    if (next.has(sc.sessionId)) next.delete(sc.sessionId)
                                    else next.add(sc.sessionId)
                                    return next
                                  })
                                }}
                              >
                                {expanded ? t('common.collapse') : t('common.expand')}
                              </button>
                            )}
                          </div>
                        </div>
                        {expanded && (
                          <div className={css.changeFileList}>
                            {sc.files.map((file) => (
                              <div key={file.path} className={css.changeFileRow}>
                                <span className={css.changeFilePath} title={file.path}>
                                  {file.display}
                                </span>
                                <span className={css.deltaAdd}>+{file.added}</span>
                                <span className={css.deltaDel}>-{file.deleted}</span>
                                <button
                                  type="button"
                                  className={cx(base.btn, base.btnSm, base.btnGhost)}
                                  onClick={() =>
                                    onOpenFileInSessionSidebar(
                                      sc.sessionId,
                                      resolveChangeAbsolutePath(sc.cwd, file.path),
                                    )
                                  }
                                >
                                  {t('delivery.openInSidebar')}
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            </>
          )}
        </section>

        {/* Session Lineage Section (blank === true strictly filtered) */}
        <section className={css.section}>
          <div className={css.sessionColumns}>
            <div className={css.sessionPanel}>
              <div className={css.sectionHeader}>
                <h3 className={css.sectionTitle}>
                  <span>{t('session.coordinatorSectionTitle')}</span>
                  <span className={base.badge}>{coordinatorTree.length}</span>
                </h3>
                <button
                  type="button"
                  className={cx(base.btn, base.btnSm, base.btnPrimary)}
                  onClick={() => void handleCreateSession()}
                >
                  + {t('session.newCoordinator')}
                </button>
              </div>
              {coordinatorTree.length === 0 ? (
                <span className={css.hintText}>{t('session.coordinatorEmpty')}</span>
              ) : (
                <div className={css.sessionList}>
                  {coordinatorTree.map(item => renderSessionRow(item))}
                </div>
              )}
            </div>

            <div className={css.sessionPanel}>
              <div className={css.sectionHeader}>
                <h3 className={css.sectionTitle}>
                  <span>{t('session.sectionTitle')}</span>
                  <span className={base.badge}>{subSessionTree.length}</span>
                </h3>
                <button
                  type="button"
                  className={cx(base.btn, base.btnSm)}
                  onClick={onOpenBindSession}
                >
                  + {t('session.bind')}
                </button>
              </div>
              {subSessionTree.length === 0 ? (
                <span className={css.hintText}>{t('session.empty')}</span>
              ) : (
                <div className={css.sessionList}>
                  {subSessionTree.map(item => renderSessionRow(item))}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Shared Artifacts Section */}
        <section className={css.section}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{t('artifacts.title')}</h3>
            <div className={css.inlineGroup}>
              <button
                type="button"
                className={cx(base.btn, base.btnSm)}
                onClick={() => setShowNewArtifact(prev => !prev)}
              >
                + {t('artifacts.newDoc')}
              </button>
              <button
                type="button"
                className={cx(base.btn, base.btnSm)}
                disabled={loadingArtifacts}
                onClick={() => void loadArtifacts(requirement.id)}
              >
                {t('common.refresh')}
              </button>
            </div>
          </div>

          {showNewArtifact && (
            <div className={css.inlineGroup}>
              <input
                type="text"
                className={base.input}
                style={{ flex: 1 }}
                value={newArtifactName}
                placeholder={t('artifacts.newDocPlaceholder')}
                onChange={e => setNewArtifactName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') void handleCreateArtifact()
                }}
              />
              <button
                type="button"
                className={cx(base.btn, base.btnPrimary)}
                disabled={newArtifactName.trim() === ''}
                onClick={() => void handleCreateArtifact()}
              >
                {t('common.create')}
              </button>
            </div>
          )}

          {loadingArtifacts && artifacts.length === 0 ? (
            <span className={css.hintText}>{t('common.loading')}</span>
          ) : artifacts.length === 0 ? (
            <span className={css.hintText}>{t('artifacts.empty')}</span>
          ) : (
            <div className={css.artifactList}>
              <ArtifactTreeRows
                entries={artifacts}
                depth={0}
                copiedKey={copiedKey}
                canOpenInSidebar={preferredSidebarSessionId !== undefined}
                onPreview={rel => void handleOpenPreview(rel)}
                onOpenInSidebar={handleOpenArtifactInSidebar}
                onCopyPath={(abs, key) => {
                  void copyToClipboard(abs)
                  flashCopied(key)
                }}
                onCopyMention={(abs, key) => {
                  void copyToClipboard(`@${abs}`)
                  flashCopied(key)
                }}
                t={t}
              />
            </div>
          )}
        </section>
      </div>

      {/* Read-only Artifact Preview Drawer (pure React/CSS) */}
      {previewDoc !== null && (
        <div className={css.drawerBackdrop} onClick={() => setPreviewDoc(null)}>
          <div
            className={css.drawerPanel}
            role="dialog"
            aria-modal="true"
            aria-label={previewDoc.relativePath}
            onClick={e => e.stopPropagation()}
          >
            <div className={css.drawerHeader}>
              <div className={css.titleGroup}>
                <h3 className={css.drawerTitle} title={previewDoc.relativePath}>
                  {previewDoc.relativePath}
                </h3>
                <span className={base.badge}>{t('artifacts.previewTitle')}</span>
              </div>
              <div className={css.inlineGroup}>
                <button
                  type="button"
                  className={cx(base.btn, base.btnSm)}
                  onClick={() => {
                    void copyToClipboard(previewDoc.content)
                    flashCopied('preview-content')
                  }}
                >
                  {copiedKey === 'preview-content' ? t('common.copied') : t('common.copy')}
                </button>
                {preferredSidebarSessionId !== undefined && (
                  <button
                    type="button"
                    className={cx(base.btn, base.btnSm)}
                    onClick={() => {
                      const abs = previewDoc.absolutePath
                      setPreviewDoc(null)
                      handleOpenArtifactInSidebar(abs)
                    }}
                  >
                    {t('artifacts.openInSidebar')}
                  </button>
                )}
                <button
                  type="button"
                  className={cx(base.btn, base.btnSm, base.btnGhost)}
                  aria-label={t('common.close')}
                  onClick={() => setPreviewDoc(null)}
                >
                  ✕
                </button>
              </div>
            </div>

            <div className={css.drawerBody}>
              {previewDoc.truncated && (
                <div className={cx(base.banner, base.bannerWarn)}>
                  <span>{t('artifacts.truncated')}</span>
                </div>
              )}
              {previewDoc.relativePath.toLowerCase().endsWith('.md') ? (
                <LightweightMarkdown content={previewDoc.content} />
              ) : (
                <pre className={css.codePre}>
                  <code>{previewDoc.content}</code>
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Confirm Delete Requirement Dialog */}
      {confirmDeleteReq && (
        <div className={css.confirmBackdrop} onClick={() => !deletingReq && setConfirmDeleteReq(false)}>
          <div
            className={css.confirmDialog}
            role="dialog"
            aria-modal="true"
            aria-label={t('req.delete')}
            onClick={e => e.stopPropagation()}
          >
            <h3 className={css.confirmTitle}>{t('req.delete')}</h3>
            <p className={css.confirmDesc}>
              {t('req.deleteConfirm', { title: requirement.title })}
            </p>
            <div className={css.confirmFooter}>
              <button
                type="button"
                className={base.btn}
                disabled={deletingReq}
                onClick={() => setConfirmDeleteReq(false)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className={cx(base.btn, base.btnDanger)}
                disabled={deletingReq}
                onClick={() => void handleConfirmDeleteRequirement()}
              >
                {deletingReq ? t('common.loading') : t('common.delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

interface ArtifactTreeRowsProps {
  entries: readonly ArtifactEntry[]
  depth: number
  copiedKey: string | null
  canOpenInSidebar: boolean
  onPreview: (relativePath: string) => void
  onOpenInSidebar: (absolutePath: string) => void
  onCopyPath: (absolutePath: string, key: string) => void
  onCopyMention: (absolutePath: string, key: string) => void
  t: TranslateFn
}

function ArtifactTreeRows({
  entries,
  depth,
  copiedKey,
  canOpenInSidebar,
  onPreview,
  onOpenInSidebar,
  onCopyPath,
  onCopyMention,
  t,
}: ArtifactTreeRowsProps) {
  return (
    <>
      {entries.map((entry) => {
        if (entry.isDirectory) {
          return (
            <div key={entry.relativePath}>
              <div
                className={css.artifactRow}
                style={depth > 0 ? { marginLeft: depth * 16 } : undefined}
              >
                <span className={css.hintText}>📁 {entry.name}/</span>
              </div>
              {entry.children !== undefined && entry.children.length > 0 && (
                <ArtifactTreeRows
                  entries={entry.children}
                  depth={depth + 1}
                  copiedKey={copiedKey}
                  canOpenInSidebar={canOpenInSidebar}
                  onPreview={onPreview}
                  onOpenInSidebar={onOpenInSidebar}
                  onCopyPath={onCopyPath}
                  onCopyMention={onCopyMention}
                  t={t}
                />
              )}
            </div>
          )
        }

        const pathKey = `path:${entry.relativePath}`
        const mentionKey = `mention:${entry.relativePath}`
        return (
          <div
            key={entry.relativePath}
            className={css.artifactRow}
            style={depth > 0 ? { marginLeft: depth * 16 } : undefined}
          >
            <button
              type="button"
              className={css.artifactNameBtn}
              onClick={() => onPreview(entry.relativePath)}
            >
              <span>📄 {entry.name}</span>
              {entry.managed === true && <span className={base.badge}>{t('artifacts.managed')}</span>}
            </button>

            <div className={css.inlineGroup}>
              <button
                type="button"
                className={cx(base.btn, base.btnSm, base.btnGhost)}
                onClick={() => onCopyPath(entry.absolutePath, pathKey)}
              >
                {copiedKey === pathKey ? t('common.copied') : t('artifacts.copyPath')}
              </button>
              <button
                type="button"
                className={cx(base.btn, base.btnSm, base.btnGhost)}
                onClick={() => onCopyMention(entry.absolutePath, mentionKey)}
              >
                {copiedKey === mentionKey ? t('common.copied') : t('artifacts.copyMention')}
              </button>
              <button
                type="button"
                className={cx(base.btn, base.btnSm, base.btnGhost)}
                disabled={!canOpenInSidebar}
                title={canOpenInSidebar ? undefined : t('artifacts.openInSidebarDisabled')}
                onClick={() => onOpenInSidebar(entry.absolutePath)}
              >
                {t('artifacts.openInSidebar')}
              </button>
            </div>
          </div>
        )
      })}
    </>
  )
}
