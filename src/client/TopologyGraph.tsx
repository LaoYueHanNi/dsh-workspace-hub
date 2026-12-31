import { useMemo, useState } from 'react'
import type { ManagedSessionRecord, Requirement, SessionRuntimeInfo } from '../types.ts'
import type { TranslateFn } from './locales.ts'
import css from './styles.module.css'

export interface TopologyGraphProps {
  requirement: Requirement
  sessions: readonly ManagedSessionRecord[]
  sessionRuntime: Readonly<Record<string, SessionRuntimeInfo>>
  unavailablePaths: ReadonlySet<string>
  onOpenSession: (sessionId: string) => void
  t: TranslateFn
}

interface PositionedNode {
  id: string
  kind: 'requirement' | 'project' | 'session'
  x: number
  y: number
  w: number
  h: number
  title: string
  subtitle: string
  badge?: string
  warn?: boolean
  archived?: boolean
  projectId?: string
  sessionId?: string
}

interface GraphEdge {
  id: string
  fromId: string
  toId: string
  dashed?: boolean
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

export function TopologyGraph({
  requirement,
  sessions,
  sessionRuntime,
  unavailablePaths,
  onOpenSession,
  t,
}: TopologyGraphProps) {
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [filterProjectId, setFilterProjectId] = useState<string | null>(null)

  const layout = useMemo(() => {
    const visibleSessions = filterProjectId === null
      ? sessions
      : sessions.filter(s => s.projectId === filterProjectId)

    const colX = { req: 20, project: 224, session: 446 }
    const nodeW = { req: 168, project: 184, session: 214 }
    const nodeH = 56
    const gapY = 16
    const topY = 52

    const nodes: PositionedNode[] = []
    const edges: GraphEdge[] = []

    const projectNodes: PositionedNode[] = requirement.projects.map((p, idx) => ({
      id: `proj:${p.projectId}`,
      kind: 'project',
      x: colX.project,
      y: topY + idx * (nodeH + gapY),
      w: nodeW.project,
      h: nodeH,
      title: p.nameSnapshot,
      subtitle: p.worktree ? `branch: ${p.worktree.branch}` : t('req.mountedMainRepo'),
      ...(p.worktree ? { badge: 'worktree' } : {}),
      warn: unavailablePaths.has(p.mountedPath),
      projectId: p.projectId,
    }))

    const sessionNodes: PositionedNode[] = visibleSessions.map((s, idx) => {
      const rt = sessionRuntime[s.sessionId]
      const roleLabel = s.role === 'coordinator'
        ? t('session.roleCoordinator')
        : s.role === 'project-focus'
          ? t('session.roleFocus')
          : s.role === 'derived'
            ? t('session.roleDerived')
            : t('session.roleDiscussion')
      return {
        id: `sess:${s.sessionId}`,
        kind: 'session',
        x: colX.session,
        y: topY + idx * (nodeH + gapY),
        w: nodeW.session,
        h: nodeH,
        title: rt?.title ?? s.sessionId,
        subtitle: roleLabel,
        ...(rt?.archived ? { badge: t('session.stateArchived'), archived: true } : rt?.active ? { badge: t('session.stateActive') } : {}),
        ...(s.projectId !== undefined ? { projectId: s.projectId } : {}),
        sessionId: s.sessionId,
      }
    })

    const maxRows = Math.max(1, projectNodes.length, sessionNodes.length)
    const contentHeight = topY + maxRows * (nodeH + gapY) + 32
    const reqY = Math.max(topY, Math.round((contentHeight - nodeH) / 2) - 8)

    const reqNode: PositionedNode = {
      id: `req:${requirement.id}`,
      kind: 'requirement',
      x: colX.req,
      y: reqY,
      w: nodeW.req,
      h: nodeH + 8,
      title: requirement.title,
      subtitle: requirement.worktreeMode.enabled
        ? `${t('worktree.modeTag')}: ${requirement.worktreeMode.defaultBranch ?? ''}`
        : requirement.status === 'active' ? t('req.statusActive') : t('req.statusCompleted'),
    }

    nodes.push(reqNode, ...projectNodes, ...sessionNodes)

    for (const pNode of projectNodes) {
      edges.push({ id: `${reqNode.id}->${pNode.id}`, fromId: reqNode.id, toId: pNode.id })
    }

    const sessionIdSet = new Set(visibleSessions.map(s => s.sessionId))
    for (const s of visibleSessions) {
      const sNodeId = `sess:${s.sessionId}`
      if (s.projectId !== undefined && requirement.projects.some(p => p.projectId === s.projectId)) {
        edges.push({ id: `proj:${s.projectId}->${sNodeId}`, fromId: `proj:${s.projectId}`, toId: sNodeId })
      } else {
        edges.push({ id: `${reqNode.id}->${sNodeId}`, fromId: reqNode.id, toId: sNodeId })
      }

      if (s.parentSessionId !== undefined && sessionIdSet.has(s.parentSessionId)) {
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
      width: colX.session + nodeW.session + 62,
      height: Math.max(340, contentHeight),
      colX,
    }
  }, [requirement, sessions, sessionRuntime, unavailablePaths, filterProjectId, t])

  // Compute highlighted upstream + downstream connected subgraph for hover state.
  const highlighted = useMemo(() => {
    if (hoveredNodeId === null) return null
    const nodeIds = new Set<string>([hoveredNodeId])
    const edgeIds = new Set<string>()

    const walk = (start: string, direction: 'up' | 'down'): void => {
      const queue = [start]
      const visited = new Set<string>([start])
      while (queue.length > 0) {
        const cur = queue.shift()!
        for (const edge of layout.edges) {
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
  }, [hoveredNodeId, layout.edges])

  const filteredProject = filterProjectId !== null
    ? requirement.projects.find(p => p.projectId === filterProjectId)
    : undefined

  return (
    <div className={css.canvasWrap}>
      <div className={css.canvasToolbar}>
        <div className={css.inlineRow}>
          <span className={css.cardHeading}>{t('topology.title')}</span>
          {filteredProject !== undefined && (
            <>
              <span className={`${css.badge} ${css.badgeBrand}`}>
                {t('topology.filterActive', { name: filteredProject.nameSnapshot })}
              </span>
              <button
                type="button"
                className={`${css.btn} ${css.btnSm}`}
                onClick={() => setFilterProjectId(null)}
              >
                {t('topology.clearFilter')}
              </button>
            </>
          )}
        </div>
        <span className={css.fieldHint}>{t('topology.hint')}</span>
      </div>

      <div className={css.svgViewport}>
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
        >
          <defs>
            <marker id="wh-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-border-l4, #8b949e)" />
            </marker>
            <marker id="wh-arrow-hl" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-state-business-primary, #2563eb)" />
            </marker>
          </defs>

          {/* Column headers */}
          <text x={layout.colX.req} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
            {t('topology.colReq')}
          </text>
          <text x={layout.colX.project} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
            {t('topology.colProjects')} ({requirement.projects.length})
          </text>
          <text x={layout.colX.session} y={28} fontSize={11} fontWeight={600} fill="var(--dsw-alias-label-secondary, #6e7781)">
            {t('topology.colSessions')} ({sessions.length})
          </text>

          {/* Edges */}
          {layout.edges.map((edge) => {
            const from = layout.nodeById.get(edge.fromId)
            const to = layout.nodeById.get(edge.toId)
            if (from === undefined || to === undefined) return null
            const isActive = highlighted === null || highlighted.edgeIds.has(edge.id)
            const strokeColor = highlighted !== null && highlighted.edgeIds.has(edge.id)
              ? 'var(--dsw-alias-state-business-primary, #2563eb)'
              : 'var(--dsw-alias-border-l4, #8b949e)'

            let d: string
            if (edge.dashed) {
              // Parent -> child session lineage curved arc on the right margin.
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
                strokeWidth={highlighted !== null && highlighted.edgeIds.has(edge.id) ? 2 : 1.4}
                strokeDasharray={edge.dashed ? '5 4' : undefined}
                opacity={isActive ? 0.92 : 0.18}
                markerEnd={highlighted !== null && highlighted.edgeIds.has(edge.id) ? 'url(#wh-arrow-hl)' : 'url(#wh-arrow)'}
              />
            )
          })}

          {/* Nodes */}
          {layout.nodes.map((node) => {
            const isDimmed = highlighted !== null && !highlighted.nodeIds.has(node.id)
            const isSelectedFilter = node.kind === 'project' && node.projectId === filterProjectId
            const stroke = node.warn
              ? 'var(--dsw-alias-state-warn-primary, #d97706)'
              : isSelectedFilter || (highlighted !== null && highlighted.nodeIds.has(node.id))
                ? 'var(--dsw-alias-state-business-primary, #2563eb)'
                : node.kind === 'requirement'
                  ? 'var(--dsw-alias-state-business-primary, #2563eb)'
                  : 'var(--dsw-alias-border-l3, rgba(128,128,128,0.35))'
            const fill = node.kind === 'requirement'
              ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 10%, var(--dsw-alias-bg-layer-2, #ffffff))'
              : 'var(--dsw-alias-bg-layer-2, #ffffff)'

            return (
              <g
                key={node.id}
                transform={`translate(${node.x}, ${node.y})`}
                opacity={isDimmed ? 0.25 : node.archived ? 0.7 : 1}
                style={{ cursor: node.kind !== 'requirement' ? 'pointer' : 'default' }}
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
                <rect
                  width={node.w}
                  height={node.h}
                  rx={8}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={isSelectedFilter || node.kind === 'requirement' ? 1.8 : 1.2}
                />
                <text
                  x={12}
                  y={23}
                  fontSize={12.5}
                  fontWeight={600}
                  fill="var(--dsw-alias-label-primary, #1f2328)"
                >
                  {truncateText(node.title, 20)}
                </text>
                <text
                  x={12}
                  y={42}
                  fontSize={11}
                  fill="var(--dsw-alias-label-secondary, #6e7781)"
                >
                  {truncateText(node.subtitle, 24)}
                </text>
                {node.badge !== undefined && (
                  <g transform={`translate(${node.w - 64}, 10)`}>
                    <rect
                      width={54}
                      height={18}
                      rx={9}
                      fill="var(--dsw-alias-bg-module-platform, rgba(128,128,128,0.14))"
                    />
                    <text
                      x={27}
                      y={12.5}
                      textAnchor="middle"
                      fontSize={10}
                      fill="var(--dsw-alias-label-secondary, #57606a)"
                    >
                      {truncateText(node.badge, 8)}
                    </text>
                  </g>
                )}
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}
