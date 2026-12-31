import { useCallback, useEffect, useMemo, useState } from 'react'
import { FenceCodeBlock, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ArtifactEntry,
  HostDirectoryItem,
  HubStateSnapshot,
  ManagedSessionRecord,
  PlanDiagramEntry,
  ProductPanel,
  RegisteredProject,
  Requirement,
  WorktreeInspectItem,
} from '../types.ts'
import { hubApi } from './api.ts'
import { Checkbox } from './Checkbox.tsx'
import { formatMessage, type LocaleKey, type TranslateFn } from './locales.ts'
import { PlanDiagram } from './PlanDiagram.tsx'
import { TopologyGraph } from './TopologyGraph.tsx'
import { WorktreeModal } from './WorktreeModal.tsx'
import css from './styles.module.css'

export interface WorkbenchPageInjectedProps {
  openSession: (sessionId: string) => void
  openFileInSessionSidebar: (sessionId: string, absolutePath: string) => void
  pickDirectory?: () => Promise<string | null>
  stayOnWorkbenchBriefly?: (durationMs?: number) => void
  t?: (key: string, params?: Record<string, string | number>) => string
}

type ViewMode = 'list' | 'topology' | 'diagram'

interface SessionTreeNode {
  record: ManagedSessionRecord
  depth: number
}

function browserSanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'req' : cleaned
}

function browserSlugBranch(title: string): string {
  const ascii = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `feat/${ascii || browserSanitizeSegment(title).slice(0, 28) || 'work'}`
}

function formatToday(): string {
  const d = new Date()
  const y = String(d.getFullYear())
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function pathTail(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = norm.lastIndexOf('/')
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

function buildIndentedSessionTree(records: readonly ManagedSessionRecord[]): SessionTreeNode[] {
  const byId = new Map(records.map(r => [r.sessionId, r]))
  const childrenMap = new Map<string, ManagedSessionRecord[]>()
  const roots: ManagedSessionRecord[] = []

  for (const r of records) {
    if (r.parentSessionId !== undefined && byId.has(r.parentSessionId)) {
      const list = childrenMap.get(r.parentSessionId) ?? []
      list.push(r)
      childrenMap.set(r.parentSessionId, list)
    } else {
      roots.push(r)
    }
  }

  const flat: SessionTreeNode[] = []
  const visited = new Set<string>()
  const walk = (node: ManagedSessionRecord, depth: number): void => {
    if (visited.has(node.sessionId)) return
    visited.add(node.sessionId)
    flat.push({ record: node, depth })
    for (const child of childrenMap.get(node.sessionId) ?? []) {
      walk(child, depth + 1)
    }
  }
  for (const root of roots) walk(root, 0)
  for (const r of records) {
    if (!visited.has(r.sessionId)) walk(r, 0)
  }
  return flat
}

async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    await navigator.clipboard.writeText(text)
  }
}

export function WorkbenchPage(props: WorkbenchPageInjectedProps) {
  const t: TranslateFn = useCallback(
    (key: LocaleKey, params?: Record<string, string | number>) => {
      const raw = props.t?.(key, params) ?? key
      return formatMessage(raw, params)
    },
    [props.t],
  )

  const [state, setState] = useState<HubStateSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState<{ kind: 'info' | 'warn' | 'error'; text: string } | null>(null)
  const [selectedPanelId, setSelectedPanelId] = useState<string | null>(null)
  const [selectedReqId, setSelectedReqId] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<ViewMode>('list')
  const [searchQuery, setSearchQuery] = useState('')
  const [activeOpen, setActiveOpen] = useState(true)
  const [completedOpen, setCompletedOpen] = useState(false)

  // Artifacts & diagrams for the selected requirement
  const [artifacts, setArtifacts] = useState<ArtifactEntry[]>([])
  const [diagrams, setDiagrams] = useState<PlanDiagramEntry[]>([])
  const [newArtifactName, setNewArtifactName] = useState('')
  const [showNewArtifact, setShowNewArtifact] = useState(false)
  const [previewDoc, setPreviewDoc] = useState<{
    relativePath: string
    absolutePath: string
    content: string
    truncated: boolean
  } | null>(null)

  // Inline project management & archive options
  const [managingProjects, setManagingProjects] = useState(false)
  const [archiveStopActive, setArchiveStopActive] = useState(false)
  const [copiedFlag, setCopiedFlag] = useState<string | null>(null)

  // Modals
  const [panelModal, setPanelModal] = useState<{ mode: 'create' | 'edit'; panel?: ProductPanel } | null>(null)
  const [reqModalOpen, setReqModalOpen] = useState(false)
  const [bindModalOpen, setBindModalOpen] = useState(false)
  const [worktreeModal, setWorktreeModal] = useState<'enable' | 'clean' | null>(null)

  const flashCopied = (key: string): void => {
    setCopiedFlag(key)
    setTimeout(() => {
      setCopiedFlag(cur => (cur === key ? null : cur))
    }, 1500)
  }

  const refreshState = useCallback(async (preferredPanelId?: string, preferredReqId?: string) => {
    try {
      const next = await hubApi.getState()
      setState(next)
      setSelectedPanelId((prev) => {
        const candidate = preferredPanelId ?? prev
        if (candidate !== null && next.panels.some(p => p.id === candidate)) return candidate
        return next.panels[0]?.id ?? null
      })
      setSelectedReqId((prev) => {
        const candidate = preferredReqId ?? prev
        if (candidate !== null && next.requirements.some(r => r.id === candidate)) return candidate
        const targetPanel = preferredPanelId ?? (prev !== null
          ? next.requirements.find(r => r.id === prev)?.panelId
          : undefined) ?? next.panels[0]?.id
        const panelReqs = next.requirements.filter(r => r.panelId === targetPanel)
        return panelReqs.find(r => r.status === 'active')?.id ?? panelReqs[0]?.id ?? null
      })
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshState()
  }, [refreshState])

  const selectedPanel = useMemo(
    () => state?.panels.find(p => p.id === selectedPanelId) ?? state?.panels[0],
    [state, selectedPanelId],
  )

  const panelRequirements = useMemo(() => {
    if (state === null || selectedPanel === undefined) return []
    const q = searchQuery.trim().toLowerCase()
    return state.requirements
      .filter(r => r.panelId === selectedPanel.id)
      .filter(r => q === '' || r.title.toLowerCase().includes(q) || (r.description ?? '').toLowerCase().includes(q))
  }, [state, selectedPanel, searchQuery])

  const activeReqs = useMemo(() => panelRequirements.filter(r => r.status === 'active'), [panelRequirements])
  const completedReqs = useMemo(() => panelRequirements.filter(r => r.status === 'completed'), [panelRequirements])

  const selectedReq = useMemo(() => {
    if (state === null || selectedPanel === undefined) return undefined
    const direct = state.requirements.find(r => r.id === selectedReqId && r.panelId === selectedPanel.id)
    if (direct !== undefined) return direct
    const allForPanel = state.requirements.filter(r => r.panelId === selectedPanel.id)
    return allForPanel.find(r => r.status === 'active') ?? allForPanel[0]
  }, [state, selectedPanel, selectedReqId])

  const discussionSessions = useMemo(() => {
    if (state === null || selectedPanel === undefined) return []
    return Object.values(state.sessions)
      .filter(s => s.scope === 'panel-discussion' && s.panelId === selectedPanel.id)
      .filter(s => state.sessionRuntime[s.sessionId]?.blank !== true)
      .sort((a, b) => b.boundAt - a.boundAt)
  }, [state, selectedPanel])

  const reqSessions = useMemo(() => {
    if (state === null || selectedReq === undefined) return []
    return Object.values(state.sessions)
      .filter(s => s.scope === 'requirement' && s.requirementId === selectedReq.id)
      .filter(s => state.sessionRuntime[s.sessionId]?.blank !== true)
      .sort((a, b) => a.boundAt - b.boundAt)
  }, [state, selectedReq])

  const coordinatorSessions = useMemo(
    () => reqSessions.filter(s => s.role === 'coordinator'),
    [reqSessions],
  )
  const subSessions = useMemo(
    () => reqSessions.filter(s => s.role !== 'coordinator'),
    [reqSessions],
  )
  const coordinatorSessionTree = useMemo(
    () => buildIndentedSessionTree(coordinatorSessions),
    [coordinatorSessions],
  )
  const sessionTree = useMemo(() => buildIndentedSessionTree(subSessions), [subSessions])

  const latestUndoBatch = useMemo(() => {
    if (state === null || selectedReq === undefined) return undefined
    return state.archiveBatches.find(b => b.requirementId === selectedReq.id && b.revertedAt === undefined)
  }, [state, selectedReq])

  const refreshArtifacts = useCallback(async (reqId: string) => {
    try {
      const res = await hubApi.listArtifacts(reqId)
      setArtifacts(res.artifacts)
      setDiagrams(res.diagrams)
    } catch {
      setArtifacts([])
      setDiagrams([])
    }
  }, [])

  useEffect(() => {
    if (selectedReq === undefined) {
      setArtifacts([])
      setDiagrams([])
      return
    }
    void refreshArtifacts(selectedReq.id)
  }, [selectedReq, refreshArtifacts])

  const reqHealth = selectedReq !== undefined ? state?.requirementHealth[selectedReq.id] : undefined
  const unavailableSet = useMemo(() => new Set(reqHealth?.unavailablePaths ?? []), [reqHealth])

  // Choose preferred session for "Open in session sidebar" (coordinator > newest existing session).
  const preferredSidebarSessionId = useMemo(() => {
    if (state === null) return undefined
    const existing = reqSessions.filter(s => state.sessionRuntime[s.sessionId]?.existsInHost !== false)
    const coord = existing.find(s => s.role === 'coordinator')
    return (coord ?? existing[0])?.sessionId
  }, [state, reqSessions])

  const markdownLabels = useMemo(() => ({
    code: { copyLabel: t('common.copy'), copiedLabel: t('common.copied') },
    footnotes: t('common.footnotes'),
  }), [t])

  const handleOpenPreview = async (relativePath: string): Promise<void> => {
    if (selectedReq === undefined) return
    try {
      const doc = await hubApi.readArtifact(selectedReq.id, relativePath)
      setPreviewDoc(doc)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleOpenInSidebar = (absolutePath: string): void => {
    if (preferredSidebarSessionId === undefined) return
    props.openFileInSessionSidebar(preferredSidebarSessionId, absolutePath)
  }

  const handleNewDiscussion = async (): Promise<void> => {
    if (selectedPanel === undefined) return
    try {
      const res = await hubApi.createPanelDiscussionSession(selectedPanel.id)
      await refreshState(selectedPanel.id, selectedReq?.id)
      props.openSession(res.sessionId)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleNewRequirementSession = async (projectId?: string): Promise<void> => {
    if (selectedReq === undefined) return
    try {
      const res = await hubApi.createRequirementSession({
        requirementId: selectedReq.id,
        ...(projectId !== undefined ? { projectId } : {}),
      })
      await refreshState(selectedPanel?.id, selectedReq.id)
      props.openSession(res.sessionId)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleArchiveAll = async (): Promise<void> => {
    if (selectedReq === undefined) return
    props.stayOnWorkbenchBriefly?.(2000)
    try {
      const res = await hubApi.archiveRequirementSessions(selectedReq.id, archiveStopActive)
      props.stayOnWorkbenchBriefly?.(1200)
      const msg = t('session.archiveResult', { archived: res.archivedIds.length })
        + (res.skippedActive.length > 0 ? t('session.archiveSkipped', { skipped: res.skippedActive.length }) : '')
      setNotice({ kind: res.skippedActive.length > 0 ? 'warn' : 'info', text: msg })
      await refreshState(selectedPanel?.id, selectedReq.id)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleUndoArchive = async (): Promise<void> => {
    if (selectedReq === undefined || latestUndoBatch === undefined) return
    try {
      const res = await hubApi.unarchiveRequirementSessions(selectedReq.id, latestUndoBatch.id)
      setNotice({ kind: 'info', text: t('session.undoResult', { count: res.restoredIds.length }) })
      await refreshState(selectedPanel?.id, selectedReq.id)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleToggleStatus = async (nextStatus: 'active' | 'completed'): Promise<void> => {
    if (selectedReq === undefined) return
    try {
      await hubApi.updateRequirement({ requirementId: selectedReq.id, status: nextStatus })
      await refreshState(selectedPanel?.id, selectedReq.id)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleRebuildWorkspace = async (): Promise<void> => {
    if (selectedReq === undefined) return
    try {
      const res = await hubApi.rebuildRequirementWorkspace(selectedReq.id)
      if (res.warnings.length > 0) setNotice({ kind: 'warn', text: res.warnings.join(' ') })
      await refreshState(selectedPanel?.id, selectedReq.id)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleToggleProjectInReq = async (projectId: string, currentlyAttached: boolean): Promise<void> => {
    if (selectedReq === undefined) return
    try {
      const res = await hubApi.updateRequirement({
        requirementId: selectedReq.id,
        ...(currentlyAttached ? { removeProjectIds: [projectId] } : { addProjectIds: [projectId] }),
      })
      if (res.warnings.length > 0) setNotice({ kind: 'warn', text: res.warnings.join(' ') })
      await refreshState(selectedPanel?.id, selectedReq.id)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleCreateArtifact = async (): Promise<void> => {
    if (selectedReq === undefined || newArtifactName.trim() === '') return
    try {
      await hubApi.createArtifact(selectedReq.id, newArtifactName.trim())
      setNewArtifactName('')
      setShowNewArtifact(false)
      await refreshArtifacts(selectedReq.id)
    } catch (err: unknown) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  if (loading && state === null) {
    return <div className={css.emptyState}>{t('common.loading')}</div>
  }

  const gitWorktreeAvailable = state?.capabilities.gitWorktreeAvailable === true

  const renderSessionRow = (record: ManagedSessionRecord, depth: number, req: Requirement) => {
    const rt = state?.sessionRuntime[record.sessionId]
    const proj = req.projects.find(p => p.projectId === record.projectId)
    const cwdIsRequirementDir = rt?.cwd !== undefined
      && rt.cwd.replace(/\\/g, '/').toLowerCase() === req.dirPath.replace(/\\/g, '/').toLowerCase()
    const externalCwdBadge =
      rt?.cwd !== undefined && record.workspaceId !== undefined && record.workspaceId !== req.workspaceId
        && !cwdIsRequirementDir
        ? pathTail(rt.cwd)
        : undefined
    const roleText = record.role === 'coordinator'
      ? t('session.roleCoordinator')
      : record.role === 'project-focus'
        ? t('session.roleFocus')
        : record.role === 'derived'
          ? t('session.roleDerived')
          : t('session.roleDiscussion')
    return (
      <div
        key={record.sessionId}
        className={css.sessionRow}
        style={{ marginLeft: depth * 22 }}
      >
        <div
          className={css.sessionMain}
          onClick={() => props.openSession(record.sessionId)}
        >
          {depth > 0 && <span className={css.fieldHint}>↳</span>}
          <span className={css.sessionTitle}>{rt?.title ?? record.sessionId}</span>
          <span className={`${css.badge} ${record.role === 'coordinator' ? css.badgeBrand : ''}`}>
            {roleText}
          </span>
          {proj !== undefined && <span className={css.badge}>{proj.nameSnapshot}</span>}
          {externalCwdBadge !== undefined && (
            <span className={css.badge} title={rt?.cwd}>{externalCwdBadge}</span>
          )}
          {rt?.active && <span className={`${css.badge} ${css.badgeSuccess}`}>{t('session.stateActive')}</span>}
          {rt?.archived && <span className={css.badge}>{t('session.stateArchived')}</span>}
        </div>

        <div className={css.sessionActions}>
          <select
            className={css.select}
            style={{ width: 'auto', height: 24, fontSize: 11, padding: '0 6px' }}
            value={record.projectId ?? ''}
            aria-label={t('session.changeProject')}
            onChange={e => {
              const nextProjId = e.target.value || undefined
              void hubApi
                .bindSession({
                  action: 'bind',
                  requirementId: req.id,
                  sessionId: record.sessionId,
                  ...(nextProjId !== undefined ? { projectId: nextProjId } : {}),
                })
                .then(() => refreshState(selectedPanel?.id, req.id))
            }}
          >
            <option value="">{t('session.noProjectTag')}</option>
            {req.projects.map(p => (
              <option key={p.projectId} value={p.projectId}>{p.nameSnapshot}</option>
            ))}
          </select>
          <button
            type="button"
            className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
            onClick={() => {
              void hubApi
                .bindSession({ action: 'unbind', sessionId: record.sessionId })
                .then(() => refreshState(selectedPanel?.id, req.id))
            }}
          >
            {t('session.unbind')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={css.root}>
      {/* Left Navigation Pane */}
      <aside className={css.leftPane}>
        <div className={css.panelHeader}>
          <select
            className={css.panelSelect}
            value={selectedPanel?.id ?? ''}
            onChange={e => {
              const nextId = e.target.value
              setSelectedPanelId(nextId)
              const firstReq = state?.requirements.find(r => r.panelId === nextId && r.status === 'active')
                ?? state?.requirements.find(r => r.panelId === nextId)
              setSelectedReqId(firstReq?.id ?? null)
            }}
          >
            {(state?.panels ?? []).length === 0 ? (
              <option value="">{t('panel.selectPlaceholder')}</option>
            ) : (
              state!.panels.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))
            )}
          </select>
          <button
            type="button"
            className={`${css.btn} ${css.btnSm}`}
            title={t('panel.new')}
            onClick={() => setPanelModal({ mode: 'create' })}
          >
            +
          </button>
          {selectedPanel !== undefined && (
            <button
              type="button"
              className={`${css.btn} ${css.btnSm}`}
              title={t('panel.settings')}
              onClick={() => setPanelModal({ mode: 'edit', panel: selectedPanel })}
            >
              ⚙
            </button>
          )}
        </div>

        {selectedPanel !== undefined && (
          <div className={css.leftScroll}>
            {/* Panel Discussion Section */}
            <section className={css.sectionBlock}>
              <div className={css.sectionTitleRow}>
                <span>{t('discussion.title')}</span>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnSm}`}
                  onClick={() => void handleNewDiscussion()}
                >
                  + {t('discussion.new')}
                </button>
              </div>
              {discussionSessions.length === 0 ? (
                <span className={css.fieldHint}>{t('discussion.empty')}</span>
              ) : (
                discussionSessions.map((s) => {
                  const rt = state?.sessionRuntime[s.sessionId]
                  return (
                    <button
                      key={s.sessionId}
                      type="button"
                      className={css.discussionItem}
                      onClick={() => props.openSession(s.sessionId)}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {rt?.title ?? s.sessionId}
                      </span>
                      {rt?.archived && <span className={css.badge}>{t('session.stateArchived')}</span>}
                    </button>
                  )
                })
              )}
            </section>

            {/* Requirements List */}
            <section className={css.sectionBlock}>
              <div className={css.sectionTitleRow}>
                <span>{t('req.listTitle')}</span>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnSm} ${css.btnPrimary}`}
                  onClick={() => setReqModalOpen(true)}
                >
                  + {t('req.new')}
                </button>
              </div>
              <input
                className={css.searchInput}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder={t('req.searchPlaceholder')}
              />

              {/* Active group */}
              <button
                type="button"
                className={css.groupToggle}
                onClick={() => setActiveOpen(o => !o)}
              >
                <span>{activeOpen ? '▾' : '▸'}</span>
                <span>{t('req.groupActive')} ({activeReqs.length})</span>
              </button>
              {activeOpen && activeReqs.map(req => {
                const countSess = Object.values(state?.sessions ?? {}).filter(
                  s => s.scope === 'requirement' && s.requirementId === req.id
                    && state?.sessionRuntime[s.sessionId]?.blank !== true,
                ).length
                return (
                  <button
                    key={req.id}
                    type="button"
                    className={`${css.reqItem} ${selectedReq?.id === req.id ? css.reqItemActive : ''}`}
                    onClick={() => setSelectedReqId(req.id)}
                  >
                    <span className={css.reqItemTitle}>{req.title}</span>
                    <span className={css.reqItemMeta}>
                      <span>{t('req.projectsCount', { count: req.projects.length })}</span>
                      <span>·</span>
                      <span>{t('req.sessionsCount', { count: countSess })}</span>
                      {req.worktreeMode.enabled && <span className={`${css.badge} ${css.badgeBrand}`}>wt</span>}
                    </span>
                  </button>
                )
              })}

              {/* Completed group */}
              <button
                type="button"
                className={css.groupToggle}
                onClick={() => setCompletedOpen(o => !o)}
              >
                <span>{completedOpen ? '▾' : '▸'}</span>
                <span>{t('req.groupCompleted')} ({completedReqs.length})</span>
              </button>
              {completedOpen && completedReqs.map(req => {
                const countSess = Object.values(state?.sessions ?? {}).filter(
                  s => s.scope === 'requirement' && s.requirementId === req.id,
                ).length
                return (
                  <button
                    key={req.id}
                    type="button"
                    className={`${css.reqItem} ${selectedReq?.id === req.id ? css.reqItemActive : ''}`}
                    onClick={() => setSelectedReqId(req.id)}
                  >
                    <span className={css.reqItemTitle}>{req.title}</span>
                    <span className={css.reqItemMeta}>
                      <span>{t('req.projectsCount', { count: req.projects.length })}</span>
                      <span>·</span>
                      <span>{t('req.sessionsCount', { count: countSess })}</span>
                    </span>
                  </button>
                )
              })}
            </section>
          </div>
        )}
      </aside>

      {/* Right Main Area */}
      <main className={css.rightPane}>
        {selectedPanel === undefined ? (
          <div className={css.emptyState}>
            <h2 className={css.emptyStateTitle}>{t('panel.emptyTitle')}</h2>
            <p className={css.emptyStateDesc}>{t('panel.emptyDesc')}</p>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              onClick={() => setPanelModal({ mode: 'create' })}
            >
              + {t('panel.new')}
            </button>
          </div>
        ) : selectedReq === undefined ? (
          <div className={css.emptyState}>
            <p className={css.emptyStateDesc}>{t('req.emptySelect')}</p>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              onClick={() => setReqModalOpen(true)}
            >
              + {t('req.new')}
            </button>
          </div>
        ) : (
          <>
            {/* Requirement Header */}
            <header className={css.topBar}>
              <div className={css.topBarRow}>
                <div className={css.reqHeadline}>
                  <h2 className={css.reqTitleText}>{selectedReq.title}</h2>
                  <select
                    className={css.select}
                    style={{ width: 'auto', height: 26, fontSize: 12, padding: '0 8px' }}
                    value={selectedReq.status}
                    onChange={e => void handleToggleStatus(e.target.value as 'active' | 'completed')}
                  >
                    <option value="active">{t('req.statusActive')}</option>
                    <option value="completed">{t('req.statusCompleted')}</option>
                  </select>
                </div>

                <div className={css.segmented}>
                  {(['list', 'topology', 'diagram'] as const).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      className={`${css.segBtn} ${viewMode === mode ? css.segBtnActive : ''}`}
                      onClick={() => setViewMode(mode)}
                    >
                      {mode === 'list' ? t('view.list') : mode === 'topology' ? t('view.topology') : t('view.diagram')}
                    </button>
                  ))}
                </div>
              </div>

              <div className={css.pathBar}>
                <span className={css.pathText} title={selectedReq.dirPath}>{selectedReq.dirPath}</span>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnSm}`}
                  onClick={() => {
                    void copyToClipboard(selectedReq.dirPath)
                    flashCopied('req-dir')
                  }}
                >
                  {copiedFlag === 'req-dir' ? t('common.copied') : t('common.copy')}
                </button>
              </div>

              <div className={css.actionRow}>
                {selectedReq.worktreeMode.enabled ? (
                  <>
                    <span className={`${css.badge} ${css.badgeBrand}`}>
                      {t('worktree.modeTag')}: {selectedReq.worktreeMode.defaultBranch ?? '-'}
                    </span>
                    <button
                      type="button"
                      className={`${css.btn} ${css.btnSm} ${css.btnDanger}`}
                      disabled={!gitWorktreeAvailable}
                      title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
                      onClick={() => setWorktreeModal('clean')}
                    >
                      {t('worktree.clean')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={`${css.btn} ${css.btnSm}`}
                    disabled={!gitWorktreeAvailable || selectedReq.projects.length === 0}
                    title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
                    onClick={() => setWorktreeModal('enable')}
                  >
                    {t('worktree.enable')}
                  </button>
                )}

                <button
                  type="button"
                  className={`${css.btn} ${css.btnSm} ${css.btnPrimary}`}
                  onClick={() => void handleNewRequirementSession()}
                >
                  + {t('session.new')}
                </button>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnSm}`}
                  disabled={reqSessions.length === 0}
                  onClick={() => void handleArchiveAll()}
                >
                  {t('session.archiveAll')}
                </button>
                <label className={css.inlineRow} style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>
                  <Checkbox checked={archiveStopActive} onChange={setArchiveStopActive} />
                  <span>{t('session.archiveForce')}</span>
                </label>
                {latestUndoBatch !== undefined && (
                  <button
                    type="button"
                    className={`${css.btn} ${css.btnSm}`}
                    onClick={() => void handleUndoArchive()}
                  >
                    {t('session.undoArchive')}
                  </button>
                )}
              </div>

              {notice !== null && (
                <div
                  className={`${css.banner} ${
                    notice.kind === 'error' ? css.bannerError : notice.kind === 'warn' ? css.bannerWarn : css.bannerInfo
                  }`}
                >
                  <span>{notice.text}</span>
                  <button
                    type="button"
                    className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
                    onClick={() => setNotice(null)}
                  >
                    ✕
                  </button>
                </div>
              )}

              {reqHealth?.workspaceExists === false && (
                <div className={`${css.banner} ${css.bannerWarn}`}>
                  <span>{t('req.workspaceMissing')}</span>
                  <button
                    type="button"
                    className={`${css.btn} ${css.btnSm} ${css.btnPrimary}`}
                    onClick={() => void handleRebuildWorkspace()}
                  >
                    {t('req.rebuildWorkspace')}
                  </button>
                </div>
              )}
            </header>

            {/* View Body */}
            {viewMode === 'topology' ? (
              <TopologyGraph
                requirement={selectedReq}
                sessions={reqSessions}
                sessionRuntime={state?.sessionRuntime ?? {}}
                unavailablePaths={unavailableSet}
                onOpenSession={props.openSession}
                t={t}
              />
            ) : viewMode === 'diagram' ? (
              <PlanDiagram
                diagrams={diagrams}
                canOpenInSidebar={preferredSidebarSessionId !== undefined}
                onOpenSourcePreview={rel => void handleOpenPreview(rel)}
                onOpenSourceInSidebar={handleOpenInSidebar}
                t={t}
              />
            ) : (
              <div className={css.contentScroll}>
                {/* Attached Sub-Projects */}
                <section className={css.cardSection}>
                  <div className={css.cardHeader}>
                    <h3 className={css.cardHeading}>
                      {t('req.selectProjects')} ({selectedReq.projects.length})
                    </h3>
                    <button
                      type="button"
                      className={`${css.btn} ${css.btnSm}`}
                      onClick={() => setManagingProjects(m => !m)}
                    >
                      {managingProjects ? t('common.close') : `+ ${t('req.manageProjects')}`}
                    </button>
                  </div>

                  {managingProjects && (
                    <div className={css.sessionList}>
                      {selectedPanel.projects.map((p) => {
                        const attached = selectedReq.projects.some(ref => ref.projectId === p.id)
                        return (
                          <label key={p.id} className={css.checkRow}>
                            <Checkbox
                              checked={attached}
                              onChange={() => void handleToggleProjectInReq(p.id, attached)}
                            />
                            <span style={{ fontWeight: 500 }}>{p.name}</span>
                            <span className={css.projectSub} style={{ marginLeft: 'auto' }}>{p.path}</span>
                          </label>
                        )
                      })}
                    </div>
                  )}

                  <div className={css.projectGrid}>
                    {selectedReq.projects.map((p) => {
                      const missing = unavailableSet.has(p.mountedPath)
                      return (
                        <div key={p.projectId} className={`${css.projectCard} ${missing ? css.projectCardWarn : ''}`}>
                          <div className={css.projectCardTop}>
                            <span className={css.projectName}>{p.nameSnapshot}</span>
                            <div className={css.inlineRow}>
                              {p.worktree !== undefined && (
                                <span className={`${css.badge} ${css.badgeBrand}`}>worktree</span>
                              )}
                              {missing && (
                                <span className={`${css.badge} ${css.badgeWarn}`}>{t('req.pathMissing')}</span>
                              )}
                            </div>
                          </div>
                          <div className={css.projectSub} title={p.mountedPath}>
                            {p.worktree ? `${p.worktree.branch} · ${p.mountedPath}` : p.mountedPath}
                          </div>
                          <div className={css.projectFooter}>
                            <span className={css.fieldHint}>
                              {p.worktree ? p.worktree.baseBranch : t('req.mountedMainRepo')}
                            </span>
                            <button
                              type="button"
                              className={`${css.btn} ${css.btnSm}`}
                              onClick={() => void handleNewRequirementSession(p.projectId)}
                            >
                              + {t('req.openProjectSession')}
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </section>

                {/* Requirement Coordinator Sessions */}
                <section className={css.cardSection}>
                  <div className={css.cardHeader}>
                    <h3 className={css.cardHeading}>
                      {t('session.coordinatorSectionTitle')} ({coordinatorSessionTree.length})
                    </h3>
                  </div>

                  {coordinatorSessionTree.length === 0 ? (
                    <span className={css.fieldHint}>{t('session.coordinatorEmpty')}</span>
                  ) : (
                    <div className={css.sessionList}>
                      {coordinatorSessionTree.map(({ record, depth }) => renderSessionRow(record, depth, selectedReq))}
                    </div>
                  )}
                </section>

                {/* Linked Sub-Sessions Tree */}
                <section className={css.cardSection}>
                  <div className={css.cardHeader}>
                    <h3 className={css.cardHeading}>
                      {t('session.sectionTitle')} ({sessionTree.length})
                    </h3>
                    <button
                      type="button"
                      className={`${css.btn} ${css.btnSm}`}
                      onClick={() => setBindModalOpen(true)}
                    >
                      + {t('session.bind')}
                    </button>
                  </div>

                  {sessionTree.length === 0 ? (
                    <span className={css.fieldHint}>{t('session.empty')}</span>
                  ) : (
                    <div className={css.sessionList}>
                      {sessionTree.map(({ record, depth }) => renderSessionRow(record, depth, selectedReq))}
                    </div>
                  )}
                </section>

                {/* Shared Artifacts */}
                <section className={css.cardSection}>
                  <div className={css.cardHeader}>
                    <h3 className={css.cardHeading}>{t('artifacts.title')}</h3>
                    <div className={css.inlineRow}>
                      <button
                        type="button"
                        className={`${css.btn} ${css.btnSm}`}
                        onClick={() => setShowNewArtifact(s => !s)}
                      >
                        + {t('artifacts.newDoc')}
                      </button>
                      <button
                        type="button"
                        className={`${css.btn} ${css.btnSm}`}
                        onClick={() => void refreshArtifacts(selectedReq.id)}
                      >
                        {t('common.refresh')}
                      </button>
                    </div>
                  </div>

                  {showNewArtifact && (
                    <div className={css.inlineRow}>
                      <input
                        className={css.input}
                        value={newArtifactName}
                        onChange={e => setNewArtifactName(e.target.value)}
                        placeholder={t('artifacts.newDocPlaceholder')}
                        onKeyDown={e => {
                          if (e.key === 'Enter') void handleCreateArtifact()
                        }}
                      />
                      <button
                        type="button"
                        className={`${css.btn} ${css.btnPrimary}`}
                        onClick={() => void handleCreateArtifact()}
                      >
                        {t('common.create')}
                      </button>
                    </div>
                  )}

                  {artifacts.length === 0 ? (
                    <span className={css.fieldHint}>{t('artifacts.empty')}</span>
                  ) : (
                    <div className={css.artifactList}>
                      <ArtifactRows
                        entries={artifacts}
                        depth={0}
                        copiedFlag={copiedFlag}
                        canOpenInSidebar={preferredSidebarSessionId !== undefined}
                        onPreview={rel => void handleOpenPreview(rel)}
                        onOpenInSidebar={handleOpenInSidebar}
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
            )}
          </>
        )}
      </main>

      {/* Modals & Drawers */}
      {panelModal !== null && (
        <PanelSettingsModal
          mode={panelModal.mode}
          panel={panelModal.panel}
          reqCount={panelModal.panel !== undefined
            ? (state?.requirements.filter(r => r.panelId === panelModal.panel!.id).length ?? 0)
            : 0}
          sessCount={panelModal.panel !== undefined
            ? Object.values(state?.sessions ?? {}).filter(s => s.panelId === panelModal.panel!.id).length
            : 0}
          pickDirectory={props.pickDirectory}
          onClose={() => setPanelModal(null)}
          onSaved={async (panelId) => {
            setPanelModal(null)
            await refreshState(panelId)
          }}
          onDeleted={async () => {
            setPanelModal(null)
            setSelectedPanelId(null)
            setSelectedReqId(null)
            await refreshState()
          }}
          t={t}
        />
      )}

      {reqModalOpen && selectedPanel !== undefined && (
        <CreateRequirementModal
          panel={selectedPanel}
          gitWorktreeAvailable={gitWorktreeAvailable}
          pickDirectory={props.pickDirectory}
          onClose={() => setReqModalOpen(false)}
          onCreated={async (reqId, warnings) => {
            setReqModalOpen(false)
            if (warnings.length > 0) setNotice({ kind: 'warn', text: warnings.join(' ') })
            await refreshState(selectedPanel.id, reqId)
          }}
          t={t}
        />
      )}

      {bindModalOpen && selectedReq !== undefined && state !== null && (
        <BindSessionModal
          requirement={selectedReq}
          unboundSessions={state.unboundSessions}
          onClose={() => setBindModalOpen(false)}
          onBound={async () => {
            setBindModalOpen(false)
            await refreshState(selectedPanel?.id, selectedReq.id)
          }}
          t={t}
        />
      )}

      {worktreeModal !== null && selectedReq !== undefined && (
        <WorktreeModal
          mode={worktreeModal}
          requirement={selectedReq}
          defaultBranchSuggestion={browserSlugBranch(selectedReq.title)}
          windowsSandboxRestricted={state?.capabilities.windowsSandboxRestricted === true}
          onClose={() => setWorktreeModal(null)}
          onCompleted={async (warnings) => {
            if (warnings.length > 0) setNotice({ kind: 'warn', text: warnings.join(' ') })
            await refreshState(selectedPanel?.id, selectedReq.id)
          }}
          t={t}
        />
      )}

      {previewDoc !== null && (
        <div className={css.drawerBackdrop} onClick={() => setPreviewDoc(null)}>
          <div className={css.drawerPanel} onClick={e => e.stopPropagation()}>
            <div className={css.modalHeader}>
              <div className={css.inlineRow} style={{ minWidth: 0 }}>
                <h3 className={css.modalTitle} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {previewDoc.relativePath}
                </h3>
                <span className={css.badge}>{t('artifacts.previewTitle')}</span>
              </div>
              <div className={css.inlineRow}>
                {preferredSidebarSessionId !== undefined && (
                  <button
                    type="button"
                    className={`${css.btn} ${css.btnSm}`}
                    onClick={() => {
                      const abs = previewDoc.absolutePath
                      setPreviewDoc(null)
                      handleOpenInSidebar(abs)
                    }}
                  >
                    {t('artifacts.openInSidebar')}
                  </button>
                )}
                <button
                  type="button"
                  className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
                  onClick={() => setPreviewDoc(null)}
                >
                  ✕
                </button>
              </div>
            </div>
            <div className={css.drawerBody}>
              {previewDoc.truncated && (
                <div className={`${css.banner} ${css.bannerWarn}`} style={{ marginBottom: 12 }}>
                  <span>{t('artifacts.truncated')}</span>
                </div>
              )}
              {previewDoc.relativePath.toLowerCase().endsWith('.md') ? (
                <MarkdownText text={previewDoc.content} labels={markdownLabels} />
              ) : (
                <FenceCodeBlock
                  lang={previewDoc.relativePath.toLowerCase().endsWith('.mmd') ? 'mermaid' : 'text'}
                  code={previewDoc.content}
                  streaming={false}
                  labels={{ copyLabel: t('common.copy'), copiedLabel: t('common.copied') }}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function ArtifactRows({
  entries,
  depth,
  copiedFlag,
  canOpenInSidebar,
  onPreview,
  onOpenInSidebar,
  onCopyPath,
  onCopyMention,
  t,
}: {
  entries: readonly ArtifactEntry[]
  depth: number
  copiedFlag: string | null
  canOpenInSidebar: boolean
  onPreview: (relativePath: string) => void
  onOpenInSidebar: (absolutePath: string) => void
  onCopyPath: (absolutePath: string, key: string) => void
  onCopyMention: (absolutePath: string, key: string) => void
  t: TranslateFn
}) {
  return (
    <>
      {entries.map((entry) => {
        if (entry.isDirectory) {
          return (
            <div key={entry.relativePath}>
              <div className={css.artifactRow} style={{ marginLeft: depth * 16 }}>
                <span className={css.fieldHint}>📁 {entry.name}/</span>
              </div>
              {entry.children !== undefined && entry.children.length > 0 && (
                <ArtifactRows
                  entries={entry.children}
                  depth={depth + 1}
                  copiedFlag={copiedFlag}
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
          <div key={entry.relativePath} className={css.artifactRow} style={{ marginLeft: depth * 16 }}>
            <button
              type="button"
              className={css.artifactNameBtn}
              onClick={() => onPreview(entry.relativePath)}
            >
              <span>📄 {entry.name}</span>
              {entry.managed === true && <span className={css.badge}>{t('artifacts.managed')}</span>}
            </button>
            <div className={css.sessionActions}>
              <button
                type="button"
                className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
                onClick={() => onCopyPath(entry.absolutePath, pathKey)}
              >
                {copiedFlag === pathKey ? t('common.copied') : t('artifacts.copyPath')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
                onClick={() => onCopyMention(entry.absolutePath, mentionKey)}
              >
                {copiedFlag === mentionKey ? t('common.copied') : t('artifacts.copyMention')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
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

function PanelSettingsModal({
  mode,
  panel,
  reqCount,
  sessCount,
  pickDirectory,
  onClose,
  onSaved,
  onDeleted,
  t,
}: {
  mode: 'create' | 'edit'
  panel?: ProductPanel | undefined
  reqCount: number
  sessCount: number
  pickDirectory?: (() => Promise<string | null>) | undefined
  onClose: () => void
  onSaved: (panelId: string) => Promise<void>
  onDeleted: () => Promise<void>
  t: TranslateFn
}) {
  const [name, setName] = useState(panel?.name ?? '')
  const [panelRoot, setPanelRoot] = useState(panel?.panelRoot ?? '')
  const [namingRule, setNamingRule] = useState(panel?.namingRule ?? '')
  const [projects, setProjects] = useState<Array<Omit<RegisteredProject, 'id'> & { id?: string }>>(
    () => (panel?.projects ?? []).map(p => ({ ...p })),
  )
  const [hostDirs, setHostDirs] = useState<HostDirectoryItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const handleLoadHostDirs = async (): Promise<void> => {
    try {
      const dirs = await hubApi.listHostDirectories()
      setHostDirs(dirs)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      const cleanedProjects = projects
        .filter(p => p.path.trim() !== '')
        .map(p => ({
          ...(p.id !== undefined ? { id: p.id } : {}),
          name: p.name.trim() || pathTail(p.path),
          path: p.path.trim(),
          ...(p.tags !== undefined && p.tags.length > 0 ? { tags: p.tags } : {}),
          ...(p.note !== undefined && p.note.trim() !== '' ? { note: p.note.trim() } : {}),
        }))
      if (mode === 'create') {
        const res = await hubApi.createPanel({ name, panelRoot, projects: cleanedProjects, namingRule })
        await onSaved(res.panel.id)
      } else if (panel !== undefined) {
        const res = await hubApi.updatePanel({
          panelId: panel.id,
          name,
          panelRoot,
          projects: cleanedProjects,
          namingRule,
        })
        await onSaved(res.panel.id)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (panel === undefined) return
    const ok = typeof window !== 'undefined'
      ? window.confirm(t('panel.deleteConfirm', { name: panel.name, reqCount, sessCount }))
      : true
    if (!ok) return
    setSaving(true)
    try {
      await hubApi.deletePanel(panel.id)
      await onDeleted()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={css.modalBackdrop} onClick={onClose}>
      <div className={css.modalDialog} onClick={e => e.stopPropagation()}>
        <div className={css.modalHeader}>
          <h3 className={css.modalTitle}>{mode === 'create' ? t('panel.new') : t('panel.settings')}</h3>
          <button type="button" className={`${css.btn} ${css.btnSm} ${css.btnGhost}`} onClick={onClose}>✕</button>
        </div>

        <div className={css.modalBody}>
          {error !== null && <div className={`${css.banner} ${css.bannerError}`}>{error}</div>}

          <div className={css.field}>
            <label className={css.fieldLabel}>{t('panel.name')}</label>
            <input
              className={css.input}
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={t('panel.namePlaceholder')}
            />
          </div>

          <div className={css.field}>
            <label className={css.fieldLabel}>{t('panel.root')}</label>
            <div className={css.inlineRow}>
              <input
                className={css.input}
                value={panelRoot}
                onChange={e => setPanelRoot(e.target.value)}
                placeholder={t('panel.rootPlaceholder')}
              />
              {pickDirectory !== undefined && (
                <button
                  type="button"
                  className={css.btn}
                  onClick={() => {
                    void pickDirectory().then(picked => {
                      if (picked) setPanelRoot(picked)
                    })
                  }}
                >
                  {t('common.browse')}
                </button>
              )}
            </div>
          </div>

          <div className={css.field}>
            <div className={css.cardHeader}>
              <label className={css.fieldLabel}>{t('panel.projects')}</label>
              <div className={css.inlineRow}>
                <button type="button" className={`${css.btn} ${css.btnSm}`} onClick={() => void handleLoadHostDirs()}>
                  {t('panel.importFromWorkspaces')}
                </button>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnSm}`}
                  onClick={() => setProjects(prev => [...prev, { name: '', path: '' }])}
                >
                  + {t('panel.addProject')}
                </button>
              </div>
            </div>

            {hostDirs !== null && (
              <div className={css.projectCard}>
                {hostDirs.map(dir => {
                  const exists = projects.some(p => p.path === dir.path)
                  return (
                    <label key={dir.workspaceId} className={css.checkRow}>
                      <Checkbox
                        checked={exists}
                        onChange={(next) => {
                          if (next) {
                            setProjects(prev => [...prev, { name: dir.title || pathTail(dir.path), path: dir.path }])
                          } else {
                            setProjects(prev => prev.filter(p => p.path !== dir.path))
                          }
                        }}
                      />
                      <span style={{ fontWeight: 500 }}>{dir.title || pathTail(dir.path)}</span>
                      <span className={css.projectSub} style={{ marginLeft: 'auto' }}>{dir.path}</span>
                    </label>
                  )
                })}
              </div>
            )}

            {projects.length === 0 ? (
              <span className={css.fieldHint}>{t('panel.projectsEmpty')}</span>
            ) : (
              projects.map((proj, idx) => (
                <div key={proj.id ?? idx} className={css.projectCard}>
                  <div className={css.inlineRow}>
                    <input
                      className={css.input}
                      style={{ flex: 1 }}
                      value={proj.name}
                      placeholder={t('panel.projectName')}
                      onChange={e => setProjects(prev => prev.map((it, i) => (i === idx ? { ...it, name: e.target.value } : it)))}
                    />
                    <input
                      className={css.input}
                      style={{ flex: 2 }}
                      value={proj.path}
                      placeholder={t('panel.projectPath')}
                      onChange={e => setProjects(prev => prev.map((it, i) => (i === idx ? { ...it, path: e.target.value } : it)))}
                    />
                    {pickDirectory !== undefined && (
                      <button
                        type="button"
                        className={`${css.btn} ${css.btnSm}`}
                        onClick={() => {
                          void pickDirectory().then(picked => {
                            if (picked) {
                              setProjects(prev => prev.map((it, i) => (i === idx
                                ? { ...it, path: picked, name: it.name || pathTail(picked) }
                                : it)))
                            }
                          })
                        }}
                      >
                        …
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
                      onClick={() => setProjects(prev => prev.filter((_, i) => i !== idx))}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className={css.field}>
            <label className={css.fieldLabel}>{t('panel.namingRule')}</label>
            <textarea
              className={css.textarea}
              value={namingRule}
              onChange={e => setNamingRule(e.target.value)}
              placeholder={t('panel.namingRulePlaceholder')}
            />
            <span className={css.fieldHint}>{t('panel.namingRuleHint')}</span>
          </div>
        </div>

        <div className={css.modalFooter}>
          {mode === 'edit' && panel !== undefined && (
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              onClick={() => void handleDelete()}
              disabled={saving}
            >
              {t('panel.deleteButton')}
            </button>
          )}
          <div className={css.modalFooterRight}>
            <button type="button" className={css.btn} onClick={onClose} disabled={saving}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              onClick={() => void handleSave()}
              disabled={saving || name.trim() === '' || panelRoot.trim() === ''}
            >
              {mode === 'create' ? t('common.create') : t('common.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function CreateRequirementModal({
  panel,
  gitWorktreeAvailable,
  pickDirectory,
  onClose,
  onCreated,
  t,
}: {
  panel: ProductPanel
  gitWorktreeAvailable: boolean
  pickDirectory?: (() => Promise<string | null>) | undefined
  onClose: () => void
  onCreated: (reqId: string, warnings: string[]) => Promise<void>
  t: TranslateFn
}) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [dirMode, setDirMode] = useState<'auto' | 'custom' | 'existing'>('auto')
  const [dirName, setDirName] = useState('')
  const [existingDirPath, setExistingDirPath] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [enableWorktree, setEnableWorktree] = useState(false)
  const [branchName, setBranchName] = useState('')
  const [wtPreview, setWtPreview] = useState<WorktreeInspectItem[]>([])
  const [baseBranches, setBaseBranches] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const autoPreviewPath = useMemo(() => {
    const seg = `${formatToday()}-${browserSanitizeSegment(title || 'requirement')}`
    return `${panel.panelRoot.replace(/\/+$/, '')}/${seg}`
  }, [panel.panelRoot, title])

  const effectiveBranch = branchName.trim() || browserSlugBranch(title || 'requirement')

  useEffect(() => {
    if (!enableWorktree || !gitWorktreeAvailable || selectedIds.length === 0) {
      setWtPreview([])
      return
    }
    let cancelled = false
    void hubApi
      .inspectWorktrees({
        mode: 'enable',
        panelId: panel.id,
        projectIds: selectedIds,
        branchName: effectiveBranch,
      })
      .then((res) => {
        if (cancelled) return
        setWtPreview(res)
        setBaseBranches(prev => {
          const next = { ...prev }
          for (const item of res) {
            if (item.isGitRepo && next[item.projectId] === undefined) {
              next[item.projectId] = item.currentBranch ?? item.branches[0] ?? 'main'
            }
          }
          return next
        })
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [enableWorktree, gitWorktreeAvailable, panel.id, selectedIds, effectiveBranch])

  const handleSubmit = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      const res = await hubApi.createRequirement({
        panelId: panel.id,
        title,
        ...(description.trim() !== '' ? { description: description.trim() } : {}),
        dirMode,
        ...(dirMode === 'custom' ? { dirName } : {}),
        ...(dirMode === 'existing' ? { existingDirPath } : {}),
        projectIds: selectedIds,
        ...(enableWorktree && gitWorktreeAvailable
          ? { enableWorktree: true, branchName: effectiveBranch, baseBranches }
          : {}),
      })
      await onCreated(res.requirement.id, res.warnings)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={css.modalBackdrop} onClick={onClose}>
      <div className={css.modalDialog} onClick={e => e.stopPropagation()}>
        <div className={css.modalHeader}>
          <h3 className={css.modalTitle}>{t('req.new')}</h3>
          <button type="button" className={`${css.btn} ${css.btnSm} ${css.btnGhost}`} onClick={onClose}>✕</button>
        </div>

        <div className={css.modalBody}>
          {error !== null && <div className={`${css.banner} ${css.bannerError}`}>{error}</div>}

          <div className={css.field}>
            <label className={css.fieldLabel}>{t('req.title')}</label>
            <input
              className={css.input}
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder={t('req.titlePlaceholder')}
            />
          </div>

          <div className={css.field}>
            <label className={css.fieldLabel}>{t('req.description')}</label>
            <textarea
              className={css.textarea}
              style={{ minHeight: 54 }}
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder={t('req.descriptionPlaceholder')}
            />
          </div>

          <div className={css.field}>
            <label className={css.fieldLabel}>{t('req.dirMode')}</label>
            <div className={css.segmented}>
              {(['auto', 'custom', 'existing'] as const).map(m => (
                <button
                  key={m}
                  type="button"
                  className={`${css.segBtn} ${dirMode === m ? css.segBtnActive : ''}`}
                  onClick={() => setDirMode(m)}
                >
                  {m === 'auto' ? t('req.dirModeAuto') : m === 'custom' ? t('req.dirModeCustom') : t('req.dirModeExisting')}
                </button>
              ))}
            </div>
            {dirMode === 'auto' && (
              <span className={css.projectSub}>{t('req.dirPreview')}: {autoPreviewPath}</span>
            )}
            {dirMode === 'custom' && (
              <input
                className={css.input}
                value={dirName}
                onChange={e => setDirName(e.target.value)}
                placeholder={t('req.dirNamePlaceholder')}
              />
            )}
            {dirMode === 'existing' && (
              <div className={css.inlineRow}>
                <input
                  className={css.input}
                  value={existingDirPath}
                  onChange={e => setExistingDirPath(e.target.value)}
                  placeholder={t('req.existingDirPlaceholder')}
                />
                {pickDirectory !== undefined && (
                  <button
                    type="button"
                    className={css.btn}
                    onClick={() => {
                      void pickDirectory().then(picked => {
                        if (picked) setExistingDirPath(picked)
                      })
                    }}
                  >
                    {t('common.browse')}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className={css.field}>
            <label className={css.fieldLabel}>{t('req.selectProjects')}</label>
            {panel.projects.length === 0 ? (
              <span className={css.fieldHint}>{t('panel.projectsEmpty')}</span>
            ) : (
              panel.projects.map(p => {
                const checked = selectedIds.includes(p.id)
                return (
                  <label key={p.id} className={css.checkRow}>
                    <Checkbox
                      checked={checked}
                      onChange={(next) => setSelectedIds(prev => (next ? [...prev, p.id] : prev.filter(id => id !== p.id)))}
                    />
                    <span style={{ fontWeight: 500 }}>{p.name}</span>
                    <span className={css.projectSub} style={{ marginLeft: 'auto' }}>{p.path}</span>
                  </label>
                )
              })
            )}
          </div>

          <div className={css.field}>
            <label
              className={css.checkRow}
              title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
              style={!gitWorktreeAvailable ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
            >
              <Checkbox
                disabled={!gitWorktreeAvailable}
                checked={enableWorktree}
                onChange={setEnableWorktree}
              />
              <span>{t('worktree.enable')}</span>
              {!gitWorktreeAvailable && <span className={css.fieldHint}>({t('worktree.unavailableTip')})</span>}
            </label>

            {enableWorktree && gitWorktreeAvailable && (
              <div className={css.projectCard}>
                <div className={css.field}>
                  <label className={css.fieldLabel}>{t('worktree.branchLabel')}</label>
                  <input
                    className={css.input}
                    value={branchName}
                    onChange={e => setBranchName(e.target.value)}
                    placeholder={effectiveBranch}
                  />
                </div>
                {wtPreview.map(item => (
                  <div key={item.projectId} className={css.inlineRow} style={{ justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 12 }}>{item.name}</span>
                    {item.isGitRepo ? (
                      <select
                        className={css.select}
                        style={{ width: 'auto', fontSize: 12 }}
                        value={baseBranches[item.projectId] ?? item.currentBranch ?? 'main'}
                        onChange={e => setBaseBranches(prev => ({ ...prev, [item.projectId]: e.target.value }))}
                      >
                        {(item.branches.length > 0 ? item.branches : [item.currentBranch ?? 'main']).map(b => (
                          <option key={b} value={b}>{b}</option>
                        ))}
                      </select>
                    ) : (
                      <span className={css.fieldHint}>{t('worktree.nonGitSkip')}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className={css.modalFooter}>
          <div className={css.modalFooterRight}>
            <button type="button" className={css.btn} onClick={onClose} disabled={saving}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              onClick={() => void handleSubmit()}
              disabled={saving || title.trim() === '' || (dirMode === 'existing' && existingDirPath.trim() === '')}
            >
              {t('common.create')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function BindSessionModal({
  requirement,
  unboundSessions,
  onClose,
  onBound,
  t,
}: {
  requirement: Requirement
  unboundSessions: HubStateSnapshot['unboundSessions']
  onClose: () => void
  onBound: () => Promise<void>
  t: TranslateFn
}) {
  const [query, setQuery] = useState('')
  const [projectId, setProjectId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q === '') return unboundSessions
    return unboundSessions.filter(
      s => s.title.toLowerCase().includes(q)
        || s.sessionId.toLowerCase().includes(q)
        || (s.cwd ?? '').toLowerCase().includes(q),
    )
  }, [unboundSessions, query])

  const handleBind = async (sessionId: string): Promise<void> => {
    setBusyId(sessionId)
    setError(null)
    try {
      await hubApi.bindSession({
        action: 'bind',
        requirementId: requirement.id,
        sessionId,
        ...(projectId !== '' ? { projectId } : {}),
      })
      await onBound()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className={css.modalBackdrop} onClick={onClose}>
      <div className={css.modalDialog} onClick={e => e.stopPropagation()}>
        <div className={css.modalHeader}>
          <h3 className={css.modalTitle}>{t('session.bindTitle')}</h3>
          <button type="button" className={`${css.btn} ${css.btnSm} ${css.btnGhost}`} onClick={onClose}>✕</button>
        </div>

        <div className={css.modalBody}>
          {error !== null && <div className={`${css.banner} ${css.bannerError}`}>{error}</div>}

          <div className={css.inlineRow}>
            <input
              className={css.input}
              style={{ flex: 2 }}
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={t('session.bindSearchPlaceholder')}
            />
            <select
              className={css.select}
              style={{ flex: 1 }}
              value={projectId}
              onChange={e => setProjectId(e.target.value)}
            >
              <option value="">{t('session.noProjectTag')}</option>
              {requirement.projects.map(p => (
                <option key={p.projectId} value={p.projectId}>{p.nameSnapshot}</option>
              ))}
            </select>
          </div>

          {filtered.length === 0 ? (
            <span className={css.fieldHint}>{t('session.bindEmpty')}</span>
          ) : (
            <div className={css.sessionList}>
              {filtered.map(s => (
                <div key={s.sessionId} className={css.sessionRow}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className={css.sessionTitle}>{s.title}</div>
                    {s.cwd !== undefined && <div className={css.projectSub}>{s.cwd}</div>}
                  </div>
                  <button
                    type="button"
                    className={`${css.btn} ${css.btnSm} ${css.btnPrimary}`}
                    disabled={busyId !== null}
                    onClick={() => void handleBind(s.sessionId)}
                  >
                    {t('common.confirm')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
