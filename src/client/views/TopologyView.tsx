import { useMemo, useState } from 'react'
import { formatPathCompact, pathCompareKey } from '../../shared/naming.ts'
import type {
  RepoCollisionWarning,
  RequirementStatus,
} from '../../shared/types.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import type { LocaleKey, TranslateFn } from '../locales.ts'
import graphCss from '../styles/graphs.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { TopologyViewProps } from '../view-contracts.ts'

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
  repoKey?: string
}

function estimateTextPx(text: string, fontSize: number): number {
  let width = 0
  for (const ch of text) {
    width += ch.charCodeAt(0) > 127 ? fontSize * 1.02 : fontSize * 0.6
  }
  return width
}

function truncateByPx(text: string, maxPx: number, fontSize: number): string {
  if (estimateTextPx(text, fontSize) <= maxPx) return text
  let acc = estimateTextPx('…', fontSize)
  let out = ''
  for (const ch of text) {
    const cw = ch.charCodeAt(0) > 127 ? fontSize * 1.02 : fontSize * 0.6
    if (acc + cw > maxPx) break
    out += ch
    acc += cw
  }
  return `${out}…`
}

function reqStatusLabel(status: RequirementStatus, t: TranslateFn): string {
  const key = `req.status.${status}` as LocaleKey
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
 * Panel-level shared repository occupancy map (D4-A):
 * visualizes which requirements directly mount or Worktree-isolate each panel repository,
 * highlighting direct main-repo conflicts in red and Worktree isolation in green dashed edges.
 */
export function TopologyView({
  state,
  panel,
  t,
  onSelectRequirement,
}: TopologyViewProps) {
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [filterRepoKey, setFilterRepoKey] = useState<string | null>(null)
  const [includeTerminalReqs, setIncludeTerminalReqs] = useState(false)

  const snapshot = state.snapshot

  const panelLayout = useMemo(() => {
    if (snapshot === null) return null

    const allPanelReqs = snapshot.requirements.filter((r) => {
      if (r.panelId !== panel.id) return false
      if (includeTerminalReqs) return true
      return r.status !== 'completed' && r.status !== 'canceled'
    })

    const panelReqs = filterRepoKey === null
      ? allPanelReqs
      : allPanelReqs.filter(req =>
          req.projects.some(proj => pathCompareKey(proj.repoPath) === filterRepoKey),
        )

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
    for (const req of allPanelReqs) {
      for (const proj of req.projects) {
        const key = pathCompareKey(proj.repoPath)
        if (key === '') continue
        if (!repoMap.has(key)) {
          repoMap.set(key, { key, id: proj.projectId, name: proj.nameSnapshot, repoPath: proj.repoPath })
        }
      }
    }

    const repos = filterRepoKey === null
      ? [...repoMap.values()]
      : [...repoMap.values()].filter(repo => repo.key === filterRepoKey)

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
        subtitle: formatPathCompact(repo.repoPath, 28),
        ...(isColliding ? { badge: t('kanban.collisionBadge'), danger: true } : {}),
        tooltip: isColliding
          ? `${repo.name}\n${repo.repoPath}\n${t('topology.sharedRepoWarn')}`
          : `${repo.name}\n${repo.repoPath}`,
        repoKey: repo.key,
      }
    })

    const edges: TopoEdge[] = []
    for (const req of panelReqs) {
      for (const proj of req.projects) {
        const key = pathCompareKey(proj.repoPath)
        const targetId = `prepo:${key}`
        if (!repos.some(r => r.key === key)) continue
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
    const filteredRepoName = filterRepoKey !== null ? repoMap.get(filterRepoKey)?.name : undefined

    return {
      nodes,
      edges,
      nodeById,
      colX,
      reqCount: reqNodes.length,
      repoCount: repoNodes.length,
      filteredRepoName,
      width: colX.repo + nodeW.repo + 56,
      height: Math.max(340, contentHeight),
    }
  }, [snapshot, panel, includeTerminalReqs, filterRepoKey, t])

  const highlighted = useMemo(
    () => computeConnectedSubgraph(hoveredNodeId, panelLayout?.edges ?? []),
    [hoveredNodeId, panelLayout?.edges],
  )

  return (
    <div className={graphCss.canvasWrap}>
      <div className={graphCss.canvasToolbar}>
        <div className={graphCss.toolbarGroup}>
          <span className={graphCss.heading}>{t('topology.title')}</span>

          <label className={graphCss.toggleLabel}>
            <Checkbox checked={includeTerminalReqs} onChange={setIncludeTerminalReqs} />
            <span>{t('common.all')}</span>
          </label>

          {panelLayout?.filteredRepoName !== undefined && (
            <>
              <span className={`${baseCss.badge} ${baseCss.badgeBrand}`}>
                {t('topology.filterActive', { name: panelLayout.filteredRepoName })}
              </span>
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnSm}`}
                onClick={() => setFilterRepoKey(null)}
              >
                {t('topology.clearFilter')}
              </button>
            </>
          )}
        </div>

        <span className={graphCss.hintText}>{t('topology.hint')}</span>
      </div>

      {panelLayout === null || (panelLayout.reqCount === 0 && panelLayout.repoCount === 0) ? (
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
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-label-secondary, #8b949e)" />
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
                    : 'var(--dsw-alias-label-secondary, #8b949e)'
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
              const isSelectedFilter = node.kind === 'project' && node.repoKey === filterRepoKey
              const stroke = isDanger
                ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                : isSelectedFilter || isHighlightedNode
                  ? 'var(--dsw-alias-state-business-primary, #2563eb)'
                  : 'var(--dsw-alias-border-l3, rgba(128,128,128,0.35))'
              const fill = isDanger
                ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 8%, var(--dsw-alias-bg-layer-2, #ffffff))'
                : 'var(--dsw-alias-bg-layer-2, #ffffff)'

              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  opacity={isDimmed ? 0.22 : 1}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() => setHoveredNodeId(null)}
                  onClick={() => {
                    if (node.kind === 'requirement' && node.requirementId !== undefined) {
                      onSelectRequirement(node.requirementId)
                    } else if (node.kind === 'project' && node.repoKey !== undefined) {
                      setFilterRepoKey(prev => (prev === node.repoKey ? null : node.repoKey!))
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
                    strokeWidth={isDanger || isSelectedFilter || isHighlightedNode ? 1.8 : 1.2}
                  />
                  <text
                    x={12}
                    y={23}
                    fontSize={12}
                    fontWeight={600}
                    fill="var(--dsw-alias-label-primary, #1f2328)"
                  >
                    {truncateByPx(node.title, node.badge !== undefined ? node.w - 86 : node.w - 24, 12)}
                  </text>
                  <text
                    x={12}
                    y={42}
                    fontSize={10.5}
                    fill="var(--dsw-alias-label-secondary, #6e7781)"
                  >
                    {truncateByPx(node.subtitle, node.w - 24, 10.5)}
                  </text>
                  {node.badge !== undefined && (
                    <g transform={`translate(${node.w - 68}, 10)`}>
                      <rect
                        width={58}
                        height={18}
                        rx={9}
                        fill={
                          isDanger
                            ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 16%, transparent)'
                            : 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,0.14))'
                        }
                      />
                      <text
                        x={29}
                        y={12.5}
                        textAnchor="middle"
                        fontSize={9.5}
                        fontWeight={600}
                        fill={
                          isDanger
                            ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                            : 'var(--dsw-alias-label-secondary, #57606a)'
                        }
                      >
                        {truncateByPx(node.badge, 50, 9.5)}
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
