import { useEffect, useMemo, useState } from 'react'
import { pathCompareKey } from '../../shared/naming.ts'
import { filterVisibleSessions } from '../../shared/session-tree.ts'
import type {
  ManagedSessionRecord,
  RepoCollisionWarning,
  RequirementStatus,
  WorkTaskView,
} from '../../shared/types.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import type { LocaleKey, TranslateFn } from '../locales.ts'
import type { SessionLiveStatusKind } from '../store/hub-store.ts'
import graphCss from '../styles/graphs.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { TopologyViewProps } from '../view-contracts.ts'

type TopologyMode = 'requirement' | 'panel'

interface ReqTopoNode {
  id: string
  kind: 'requirement' | 'project' | 'task' | 'session'
  x: number
  y: number
  w: number
  h: number
  title: string
  subtitle: string
  badge?: string
  strokeColor?: string
  dotColor?: string
  warn?: boolean
  archived?: boolean
  tooltip?: string
  projectId?: string
  sessionId?: string
}

interface TopoEdge {
  id: string
  fromId: string
  toId: string
  dashed?: boolean
  danger?: boolean
  safe?: boolean
  tooltip?: string
}

interface PanelTopoNode {
  id: string
  kind: 'requirement' | 'project'
  x: number
  y: number
  w: number
  h: number
  title: string
  subtitle: string
  badge?: string
  danger?: boolean
  tooltip?: string
  requirementId?: string
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

function sessionStatusColor(status: SessionLiveStatusKind): string {
  switch (status) {
    case 'attention':
      return 'var(--dsw-alias-state-warn-primary, #d97706)'
    case 'failed':
      return 'var(--dsw-alias-state-error-primary, #dc2626)'
    case 'running':
      return 'var(--dsw-alias-state-business-primary, #2563eb)'
    case 'unread':
      return 'var(--dsw-alias-state-success-primary, #16a34a)'
    case 'idle':
      return 'var(--dsw-alias-label-tertiary, #8c959f)'
  }
}

function taskStatusColor(task: WorkTaskView): string {
  if (task.status === 'pending' && task.ready) return '#0891b2'
  switch (task.status) {
    case 'pending':
      return 'var(--dsw-alias-label-tertiary, #8c959f)'
    case 'in_progress':
      return 'var(--dsw-alias-state-business-primary, #2563eb)'
    case 'in_review':
      return '#7c3aed'
    case 'blocked':
      return 'var(--dsw-alias-state-error-primary, #dc2626)'
    case 'done':
      return 'var(--dsw-alias-state-success-primary, #16a34a)'
    case 'canceled':
      return 'var(--dsw-alias-border-l4, #9ca3af)'
  }
}

function reqStatusLabel(status: RequirementStatus, t: TranslateFn): string {
  const key = `req.status.${status}` as LocaleKey
  return t(key)
}

function sessionRoleLabel(role: ManagedSessionRecord['role'], t: TranslateFn): string {
  const key = `session.role.${role}` as LocaleKey
  return t(key)
}

function taskStatusLabel(task: WorkTaskView, t: TranslateFn): string {
  if (task.status === 'pending' && task.ready) return t('task.readyBadge')
  const key = `task.status.${task.status}` as LocaleKey
  return t(key)
}

function computeConnectedSubgraph(
  hoveredNodeId: string | null,
  edges: readonly TopoEdge[],
): { nodeIds: Set<string>; edgeIds: Set<string> } | null {
  if (hoveredNodeId === null) return null
  const nodeIds = new Set<string>([hoveredNodeId])
  const edgeIds = new Set<string>()

  const walk = (start: string, direction: 'up' | 'down'): void => {
    const queue = [start]
    const visited = new Set<string>([start])
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const edge of edges) {
        const match = direction === 'down' ? edge.fromId === cur : edge.toId === cur
        if (!match) continue
        edgeIds.add(edge.id)
        const next = direction === 'down' ? edge.toId : edge.fromId
        nodeIds.add(next)
        if (!visited.has(next)) {
          visited.add(next)
          queue.push(next)
        }
      }
    }
  }

  walk(hoveredNodeId, 'up')
  walk(hoveredNodeId, 'down')
  return { nodeIds, edgeIds }
}

/**
 * Dual-mode interactive SVG Topology view:
 * - Requirement 4-layer topology (Requirement -> Projects -> Tasks -> Visible Sessions)
 * - Panel cross-requirement shared-repository overview with collision highlighting
 */
export function TopologyView({
  store,
  state,
  panel,
  requirement,
  t,
  onSelectRequirement,
  onOpenSession,
}: TopologyViewProps) {
  const [mode, setMode] = useState<TopologyMode>(requirement !== null ? 'requirement' : 'panel')
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [filterProjectId, setFilterProjectId] = useState<string | null>(null)
  const [includeTerminalReqs, setIncludeTerminalReqs] = useState(false)

  useEffect(() => {
    setMode(requirement !== null ? 'requirement' : 'panel')
    setFilterProjectId(null)
    setHoveredNodeId(null)
  }, [requirement?.id])

  useEffect(() => {
    if (requirement === null) return
    if (state.tasksByRequirement[requirement.id] === undefined) {
      void store.loadRequirementTasks(requirement.id)
    }
  }, [requirement?.id, state.tasksByRequirement, store])

  const effectiveMode: TopologyMode = requirement === null ? 'panel' : mode
  const snapshot = state.snapshot

  // ---- Mode A: Requirement 4-layer topology ----
  const reqLayout = useMemo(() => {
    if (requirement === null || snapshot === null) return null

    const sessionRuntime = snapshot.sessionRuntime
    const allReqSessions = filterVisibleSessions(
      Object.values(snapshot.sessions).filter(
        s => s.scope === 'requirement' && s.requirementId === requirement.id,
      ),
      sessionRuntime,
    )
    const allTasks: readonly WorkTaskView[] = state.tasksByRequirement[requirement.id] ?? []
    const unavailablePaths = new Set(state.healthByRequirement[requirement.id]?.unavailablePaths ?? [])

    const visibleTasks = filterProjectId === null
      ? allTasks
      : allTasks.filter(task => task.projectId === filterProjectId)
    const visibleTaskIds = new Set(visibleTasks.map(task => task.id))

    const visibleSessions = filterProjectId === null
      ? allReqSessions
      : allReqSessions.filter(
          s => s.projectId === filterProjectId || (s.taskId !== undefined && visibleTaskIds.has(s.taskId)),
        )

    const colX = { req: 20, project: 214, task: 432, session: 668 }
    const nodeW = { req: 162, project: 184, task: 202, session: 212 }
    const nodeH = 56
    const gapY = 14
    const topY = 52

    const projectNodes: ReqTopoNode[] = requirement.projects.map((p, idx) => {
      const pathBad = unavailablePaths.has(p.mountedPath)
      return {
        id: `proj:${p.projectId}`,
        kind: 'project',
        x: colX.project,
        y: topY + idx * (nodeH + gapY),
        w: nodeW.project,
        h: nodeH,
        title: p.nameSnapshot,
        subtitle: p.worktree !== undefined ? p.worktree.branch : t('req.mountedMainRepo'),
        ...(p.worktree !== undefined ? { badge: 'WT' } : {}),
        warn: pathBad,
        tooltip: `${p.nameSnapshot}\n${p.mountedPath}`,
        projectId: p.projectId,
      }
    })

    const taskNodes: ReqTopoNode[] = visibleTasks.map((task, idx) => {
      const hasScopeWarn = task.writeScopeWarnings.length > 0
      const scopeHint = hasScopeWarn
        ? task.writeScopeWarnings
            .map(w => t('task.writeScopeWarn', { taskId: w.taskId, scope: w.scope }))
            .join('\n')
        : undefined
      return {
        id: `task:${task.id}`,
        kind: 'task',
        x: colX.task,
        y: topY + idx * (nodeH + gapY),
        w: nodeW.task,
        h: nodeH,
        title: `${task.id} ${task.title}`,
        subtitle: taskStatusLabel(task, t),
        dotColor: taskStatusColor(task),
        warn: hasScopeWarn,
        ...(hasScopeWarn ? { badge: '!' } : {}),
        ...(scopeHint !== undefined ? { tooltip: `${task.id} ${task.title}\n${scopeHint}` } : { tooltip: `${task.id} ${task.title}` }),
        ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
      }
    })

    const sessionNodes: ReqTopoNode[] = visibleSessions.map((s, idx) => {
      const rt = sessionRuntime[s.sessionId]
      const liveStatus = store.getSessionLiveStatus(s.sessionId)
      const role = sessionRoleLabel(s.role, t)
      const title = rt?.title ?? s.sessionId
      const badge = rt?.archived === true
        ? t('session.stateArchived')
        : s.taskId !== undefined
          ? s.taskId
          : undefined
      return {
        id: `sess:${s.sessionId}`,
        kind: 'session',
        x: colX.session,
        y: topY + idx * (nodeH + gapY),
        w: nodeW.session,
        h: nodeH,
        title,
        subtitle: `${role} · ${t(`session.live.${liveStatus}` as LocaleKey)}`,
        ...(badge !== undefined ? { badge } : {}),
        dotColor: sessionStatusColor(liveStatus),
        archived: rt?.archived === true,
        tooltip: `${title} (${role})`,
        ...(s.projectId !== undefined ? { projectId: s.projectId } : {}),
        sessionId: s.sessionId,
      }
    })

    const maxRows = Math.max(1, projectNodes.length, taskNodes.length, sessionNodes.length)
    const contentHeight = topY + maxRows * (nodeH + gapY) + 32
    const reqY = Math.max(topY, Math.round((contentHeight - nodeH) / 2) - 8)

    const reqNode: ReqTopoNode = {
      id: `req:${requirement.id}`,
      kind: 'requirement',
      x: colX.req,
      y: reqY,
      w: nodeW.req,
      h: nodeH + 8,
      title: requirement.title,
      subtitle: requirement.worktreeMode.enabled
        ? `${t('worktree.modeTag')}`
        : reqStatusLabel(requirement.status, t),
      tooltip: `${requirement.title}\n${requirement.dirPath}`,
    }

    const nodes: ReqTopoNode[] = [reqNode, ...projectNodes, ...taskNodes, ...sessionNodes]
    const edges: TopoEdge[] = []
    const projectIdSet = new Set(requirement.projects.map(p => p.projectId))

    for (const pNode of projectNodes) {
      edges.push({ id: `${reqNode.id}->${pNode.id}`, fromId: reqNode.id, toId: pNode.id })
    }

    for (const task of visibleTasks) {
      const tNodeId = `task:${task.id}`
      if (task.projectId !== undefined && projectIdSet.has(task.projectId)) {
        edges.push({ id: `proj:${task.projectId}->${tNodeId}`, fromId: `proj:${task.projectId}`, toId: tNodeId })
      } else {
        edges.push({ id: `${reqNode.id}->${tNodeId}`, fromId: reqNode.id, toId: tNodeId })
      }
    }

    const visibleSessionIds = new Set(visibleSessions.map(s => s.sessionId))
    for (const s of visibleSessions) {
      const sNodeId = `sess:${s.sessionId}`
      if (s.taskId !== undefined && visibleTaskIds.has(s.taskId)) {
        edges.push({ id: `task:${s.taskId}->${sNodeId}`, fromId: `task:${s.taskId}`, toId: sNodeId })
      } else if (s.projectId !== undefined && projectIdSet.has(s.projectId)) {
        edges.push({ id: `proj:${s.projectId}->${sNodeId}`, fromId: `proj:${s.projectId}`, toId: sNodeId })
      } else {
        edges.push({ id: `${reqNode.id}->${sNodeId}`, fromId: reqNode.id, toId: sNodeId })
      }

      if (s.parentSessionId !== undefined && visibleSessionIds.has(s.parentSessionId)) {
        edges.push({
          id: `lineage:${s.parentSessionId}->${s.sessionId}`,
          fromId: `sess:${s.parentSessionId}`,
          toId: sNodeId,
          dashed: true,
        })
      }
    }

    const nodeById = new Map(nodes.map(n => [n.id, n]))
    return {
      nodes,
      edges,
      nodeById,
      colX,
      counts: {
        projects: requirement.projects.length,
        tasks: visibleTasks.length,
        sessions: visibleSessions.length,
      },
      width: colX.session + nodeW.session + 66,
      height: Math.max(340, contentHeight),
    }
  }, [requirement, snapshot, state.tasksByRequirement, state.healthByRequirement, state.dshStatuses, filterProjectId, store, t])

  // ---- Mode B: Panel cross-requirement shared-repo overview ----
  const panelLayout = useMemo(() => {
    if (snapshot === null) return null

    const panelReqs = snapshot.requirements.filter((r) => {
      if (r.panelId !== panel.id) return false
      if (includeTerminalReqs) return true
      return r.status !== 'completed' && r.status !== 'canceled'
    })

    const collisionByRepoKey = new Map<string, RepoCollisionWarning>()
    for (const collision of snapshot.repoCollisions) {
      collisionByRepoKey.set(pathCompareKey(collision.repoPath), collision)
    }

    interface PoolRepoItem {
      key: string
      id: string
      name: string
      repoPath: string
    }

    const repoMap = new Map<string, PoolRepoItem>()
    for (const proj of panel.projects) {
      const key = pathCompareKey(proj.path)
      if (key === '') continue
      if (!repoMap.has(key)) {
        repoMap.set(key, { key, id: proj.id, name: proj.name, repoPath: proj.path })
      }
    }
    for (const req of panelReqs) {
      for (const proj of req.projects) {
        const key = pathCompareKey(proj.repoPath)
        if (key === '') continue
        if (!repoMap.has(key)) {
          repoMap.set(key, { key, id: proj.projectId, name: proj.nameSnapshot, repoPath: proj.repoPath })
        }
      }
    }

    const repos = [...repoMap.values()]
    const colX = { req: 28, repo: 430 }
    const nodeW = { req: 230, repo: 240 }
    const nodeH = 56
    const gapY = 16
    const topY = 52

    const reqNodes: PanelTopoNode[] = panelReqs.map((req, idx) => ({
      id: `preq:${req.id}`,
      kind: 'requirement',
      x: colX.req,
      y: topY + idx * (nodeH + gapY),
      w: nodeW.req,
      h: nodeH,
      title: req.title,
      subtitle: `${reqStatusLabel(req.status, t)} · ${t('req.projectsCount', { count: req.projects.length })}`,
      ...(req.worktreeMode.enabled ? { badge: 'WT' } : {}),
      tooltip: `${req.title}\n${req.dirPath}`,
      requirementId: req.id,
    }))

    const repoNodes: PanelTopoNode[] = repos.map((repo, idx) => {
      const collision = collisionByRepoKey.get(repo.key)
      const isColliding = collision !== undefined
      return {
        id: `prepo:${repo.key}`,
        kind: 'project',
        x: colX.repo,
        y: topY + idx * (nodeH + gapY),
        w: nodeW.repo,
        h: nodeH,
        title: repo.name,
        subtitle: repo.repoPath,
        ...(isColliding ? { badge: t('kanban.collisionBadge'), danger: true } : {}),
        tooltip: isColliding
          ? `${repo.name}\n${repo.repoPath}\n${t('topology.sharedRepoWarn')}`
          : `${repo.name}\n${repo.repoPath}`,
      }
    })

    const edges: TopoEdge[] = []
    for (const req of panelReqs) {
      for (const proj of req.projects) {
        const key = pathCompareKey(proj.repoPath)
        const targetId = `prepo:${key}`
        if (!repoMap.has(key)) continue
        const isWorktree = proj.worktree !== undefined
        const collision = collisionByRepoKey.get(key)
        const isCollisionEdge = !isWorktree
          && collision !== undefined
          && collision.requirementIds.includes(req.id)

        edges.push({
          id: `preq:${req.id}->${targetId}`,
          fromId: `preq:${req.id}`,
          toId: targetId,
          dashed: isWorktree,
          safe: isWorktree,
          danger: isCollisionEdge,
          ...(isCollisionEdge ? { tooltip: t('topology.sharedRepoWarn') } : {}),
        })
      }
    }

    const nodes: PanelTopoNode[] = [...reqNodes, ...repoNodes]
    const nodeById = new Map(nodes.map(n => [n.id, n]))
    const maxRows = Math.max(1, reqNodes.length, repoNodes.length)
    const contentHeight = topY + maxRows * (nodeH + gapY) + 32

    return {
      nodes,
      edges,
      nodeById,
      colX,
      reqCount: reqNodes.length,
      repoCount: repoNodes.length,
      width: colX.repo + nodeW.repo + 40,
      height: Math.max(340, contentHeight),
    }
  }, [snapshot, panel, includeTerminalReqs, t])

  const activeEdges = effectiveMode === 'requirement'
    ? (reqLayout?.edges ?? [])
    : (panelLayout?.edges ?? [])

  const highlighted = useMemo(
    () => computeConnectedSubgraph(hoveredNodeId, activeEdges),
    [hoveredNodeId, activeEdges],
  )

  const filteredProject = requirement !== null && filterProjectId !== null
    ? requirement.projects.find(p => p.projectId === filterProjectId)
    : undefined

  return (
    <div className={graphCss.canvasWrap}>
      <div className={graphCss.canvasToolbar}>
        <div className={graphCss.toolbarGroup}>
          <span className={graphCss.heading}>{t('topology.title')}</span>
          <div className={graphCss.segmented} role="tablist" aria-label={t('topology.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === 'requirement'}
              disabled={requirement === null}
              className={`${graphCss.segBtn} ${effectiveMode === 'requirement' ? graphCss.segBtnActive : ''}`}
              onClick={() => {
                setMode('requirement')
                setHoveredNodeId(null)
              }}
            >
              {t('topology.modeRequirement')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === 'panel'}
              className={`${graphCss.segBtn} ${effectiveMode === 'panel' ? graphCss.segBtnActive : ''}`}
              onClick={() => {
                setMode('panel')
                setHoveredNodeId(null)
              }}
            >
              {t('topology.modePanel')}
            </button>
          </div>

          {effectiveMode === 'requirement' && filteredProject !== undefined && (
            <>
              <span className={`${baseCss.badge} ${baseCss.badgeBrand}`}>
                {t('topology.filterActive', { name: filteredProject.nameSnapshot })}
              </span>
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnSm}`}
                onClick={() => setFilterProjectId(null)}
              >
                {t('topology.clearFilter')}
              </button>
            </>
          )}

          {effectiveMode === 'panel' && (
            <label className={graphCss.toggleLabel}>
              <Checkbox checked={includeTerminalReqs} onChange={setIncludeTerminalReqs} />
              <span>{t('common.all')}</span>
            </label>
          )}
        </div>

        <span className={graphCss.hintText}>{t('topology.hint')}</span>
      </div>

      {effectiveMode === 'requirement' && reqLayout !== null ? (
        <div className={graphCss.svgViewport}>
          <svg
            width={reqLayout.width}
            height={reqLayout.height}
            viewBox={`0 0 ${reqLayout.width} ${reqLayout.height}`}
            style={{ display: 'block', minWidth: reqLayout.width, height: 'auto' }}
          >
            <defs>
              <marker id="wh-topo-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-border-l4, #8b949e)" />
              </marker>
              <marker id="wh-topo-arrow-hl" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-state-business-primary, #2563eb)" />
              </marker>
            </defs>

            {/* Column headers */}
            <text x={reqLayout.colX.req} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
              {t('topology.colReq')}
            </text>
            <text x={reqLayout.colX.project} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
              {t('topology.colProjects')} ({reqLayout.counts.projects})
            </text>
            <text x={reqLayout.colX.task} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
              {t('topology.colTasks')} ({reqLayout.counts.tasks})
            </text>
            <text x={reqLayout.colX.session} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
              {t('topology.colSessions')} ({reqLayout.counts.sessions})
            </text>

            {/* Edges */}
            {reqLayout.edges.map((edge) => {
              const from = reqLayout.nodeById.get(edge.fromId)
              const to = reqLayout.nodeById.get(edge.toId)
              if (from === undefined || to === undefined) return null

              const isHighlightedEdge = highlighted !== null && highlighted.edgeIds.has(edge.id)
              const isActive = highlighted === null || isHighlightedEdge
              const strokeColor = isHighlightedEdge
                ? 'var(--dsw-alias-state-business-primary, #2563eb)'
                : 'var(--dsw-alias-border-l4, #8b949e)'

              let d: string
              if (edge.dashed === true) {
                const xStart = from.x + from.w
                const yStart = from.y + from.h / 2
                const xEnd = to.x + to.w
                const yEnd = to.y + to.h / 2
                const arcX = Math.max(xStart, xEnd) + 46
                d = `M ${xStart} ${yStart} C ${arcX} ${yStart}, ${arcX} ${yEnd}, ${xEnd} ${yEnd}`
              } else {
                const x1 = from.x + from.w
                const y1 = from.y + from.h / 2
                const x2 = to.x
                const y2 = to.y + to.h / 2
                const midX = (x1 + x2) / 2
                d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
              }

              return (
                <path
                  key={edge.id}
                  d={d}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={isHighlightedEdge ? 2 : 1.35}
                  strokeDasharray={edge.dashed === true ? '5 4' : undefined}
                  opacity={isActive ? 0.92 : 0.16}
                  markerEnd={isHighlightedEdge ? 'url(#wh-topo-arrow-hl)' : 'url(#wh-topo-arrow)'}
                />
              )
            })}

            {/* Nodes */}
            {reqLayout.nodes.map((node) => {
              const isDimmed = highlighted !== null && !highlighted.nodeIds.has(node.id)
              const isSelectedFilter = node.kind === 'project' && node.projectId === filterProjectId
              const isHighlightedNode = highlighted !== null && highlighted.nodeIds.has(node.id)
              const stroke = node.warn === true
                ? 'var(--dsw-alias-state-warn-primary, #d97706)'
                : isSelectedFilter || isHighlightedNode || node.kind === 'requirement'
                  ? 'var(--dsw-alias-state-business-primary, #2563eb)'
                  : 'var(--dsw-alias-border-l3, rgba(128,128,128,0.35))'
              const fill = node.kind === 'requirement'
                ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 10%, var(--dsw-alias-bg-layer-2, #ffffff))'
                : node.warn === true
                  ? 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 8%, var(--dsw-alias-bg-layer-2, #ffffff))'
                  : 'var(--dsw-alias-bg-layer-2, #ffffff)'

              const hasDot = node.dotColor !== undefined
              const textX = hasDot ? 24 : 12
              const maxTitleChars = node.badge !== undefined ? 15 : 21

              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  opacity={isDimmed ? 0.22 : node.archived === true ? 0.68 : 1}
                  style={{ cursor: node.kind === 'project' || node.kind === 'session' ? 'pointer' : 'default' }}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() => setHoveredNodeId(null)}
                  onClick={() => {
                    if (node.kind === 'session' && node.sessionId !== undefined) {
                      onOpenSession(node.sessionId)
                    } else if (node.kind === 'project' && node.projectId !== undefined) {
                      setFilterProjectId(prev => (prev === node.projectId ? null : node.projectId!))
                    }
                  }}
                >
                  {node.tooltip !== undefined && <title>{node.tooltip}</title>}
                  <rect
                    width={node.w}
                    height={node.h}
                    rx={8}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={isSelectedFilter || node.kind === 'requirement' || node.warn === true ? 1.8 : 1.2}
                  />
                  {hasDot && (
                    <circle cx={13} cy={20} r={4} fill={node.dotColor} />
                  )}
                  <text
                    x={textX}
                    y={23}
                    fontSize={12}
                    fontWeight={600}
                    fill="var(--dsw-alias-label-primary, #1f2328)"
                  >
                    {truncateText(node.title, maxTitleChars)}
                  </text>
                  <text
                    x={12}
                    y={42}
                    fontSize={10.5}
                    fill="var(--dsw-alias-label-secondary, #6e7781)"
                  >
                    {truncateText(node.subtitle, 24)}
                  </text>
                  {node.badge !== undefined && (
                    <g transform={`translate(${node.w - 48}, 10)`}>
                      <rect
                        width={40}
                        height={18}
                        rx={9}
                        fill={
                          node.warn === true
                            ? 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 18%, transparent)'
                            : 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,0.14))'
                        }
                      />
                      <text
                        x={20}
                        y={12.5}
                        textAnchor="middle"
                        fontSize={10}
                        fontWeight={600}
                        fill={
                          node.warn === true
                            ? 'var(--dsw-alias-state-warn-primary, #d97706)'
                            : 'var(--dsw-alias-label-secondary, #57606a)'
                        }
                      >
                        {truncateText(node.badge, 6)}
                      </text>
                    </g>
                  )}
                </g>
              )
            })}
          </svg>
        </div>
      ) : panelLayout === null || (panelLayout.reqCount === 0 && panelLayout.repoCount === 0) ? (
        <div className={graphCss.emptyWrap}>
          <div className={baseCss.emptyState}>
            <p className={baseCss.emptyDesc}>{t('topology.panelEmpty')}</p>
          </div>
        </div>
      ) : (
        <div className={graphCss.svgViewport}>
          <svg
            width={panelLayout.width}
            height={panelLayout.height}
            viewBox={`0 0 ${panelLayout.width} ${panelLayout.height}`}
            style={{ display: 'block', minWidth: panelLayout.width, height: 'auto' }}
          >
            <defs>
              <marker id="wh-ptopo-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-border-l4, #8b949e)" />
              </marker>
              <marker id="wh-ptopo-arrow-safe" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-state-success-primary, #16a34a)" />
              </marker>
              <marker id="wh-ptopo-arrow-danger" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-state-error-primary, #dc2626)" />
              </marker>
            </defs>

            <text x={panelLayout.colX.req} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
              {t('req.listTitle')} ({panelLayout.reqCount})
            </text>
            <text x={panelLayout.colX.repo} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
              {t('panel.projects')} ({panelLayout.repoCount})
            </text>

            {panelLayout.edges.map((edge) => {
              const from = panelLayout.nodeById.get(edge.fromId)
              const to = panelLayout.nodeById.get(edge.toId)
              if (from === undefined || to === undefined) return null

              const isHighlightedEdge = highlighted !== null && highlighted.edgeIds.has(edge.id)
              const isActive = highlighted === null || isHighlightedEdge
              const strokeColor = edge.danger === true
                ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                : edge.safe === true
                  ? 'var(--dsw-alias-state-success-primary, #16a34a)'
                  : isHighlightedEdge
                    ? 'var(--dsw-alias-state-business-primary, #2563eb)'
                    : 'var(--dsw-alias-border-l4, #8b949e)'
              const markerEnd = edge.danger === true
                ? 'url(#wh-ptopo-arrow-danger)'
                : edge.safe === true
                  ? 'url(#wh-ptopo-arrow-safe)'
                  : 'url(#wh-ptopo-arrow)'

              const x1 = from.x + from.w
              const y1 = from.y + from.h / 2
              const x2 = to.x
              const y2 = to.y + to.h / 2
              const midX = (x1 + x2) / 2
              const d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`

              return (
                <g key={edge.id}>
                  {edge.tooltip !== undefined && <title>{edge.tooltip}</title>}
                  <path
                    d={d}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={edge.danger === true || isHighlightedEdge ? 2.2 : 1.4}
                    strokeDasharray={edge.dashed === true ? '5 4' : undefined}
                    opacity={isActive ? 0.94 : 0.16}
                    markerEnd={markerEnd}
                  />
                </g>
              )
            })}

            {panelLayout.nodes.map((node) => {
              const isDimmed = highlighted !== null && !highlighted.nodeIds.has(node.id)
              const isHighlightedNode = highlighted !== null && highlighted.nodeIds.has(node.id)
              const isDanger = node.danger === true
              const stroke = isDanger
                ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                : isHighlightedNode
                  ? 'var(--dsw-alias-state-business-primary, #2563eb)'
                  : 'var(--dsw-alias-border-l3, rgba(128,128,128,0.35))'
              const fill = isDanger
                ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 9%, var(--dsw-alias-bg-layer-2, #ffffff))'
                : 'var(--dsw-alias-bg-layer-2, #ffffff)'

              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  opacity={isDimmed ? 0.22 : 1}
                  style={{ cursor: node.kind === 'requirement' ? 'pointer' : 'default' }}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() => setHoveredNodeId(null)}
                  onClick={() => {
                    if (node.kind === 'requirement' && node.requirementId !== undefined) {
                      onSelectRequirement(node.requirementId)
                    }
                  }}
                >
                  {node.tooltip !== undefined && <title>{node.tooltip}</title>}
                  <rect
                    width={node.w}
                    height={node.h}
                    rx={8}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={isDanger || isHighlightedNode ? 1.8 : 1.2}
                  />
                  <text
                    x={12}
                    y={23}
                    fontSize={12.5}
                    fontWeight={600}
                    fill="var(--dsw-alias-label-primary, #1f2328)"
                  >
                    {truncateText(node.title, node.badge !== undefined ? 17 : 26)}
                  </text>
                  <text
                    x={12}
                    y={42}
                    fontSize={10.5}
                    fill={isDanger ? 'var(--dsw-alias-state-error-primary, #dc2626)' : 'var(--dsw-alias-label-secondary, #6e7781)'}
                  >
                    {truncateText(node.subtitle, 30)}
                  </text>
                  {node.badge !== undefined && (
                    <g transform={`translate(${node.w - 72}, 10)`}>
                      <rect
                        width={62}
                        height={18}
                        rx={9}
                        fill={
                          isDanger
                            ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 14%, transparent)'
                            : 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 14%, transparent)'
                        }
                      />
                      <text
                        x={31}
                        y={12.5}
                        textAnchor="middle"
                        fontSize={10}
                        fontWeight={600}
                        fill={
                          isDanger
                            ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                            : 'var(--dsw-alias-state-success-primary, #16a34a)'
                        }
                      >
                        {truncateText(node.badge, 9)}
                      </text>
                    </g>
                  )}
                </g>
              )
            })}
          </svg>
        </div>
      )}
    </div>
  )
}
