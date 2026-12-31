import { useMemo, useState, type MouseEvent, type WheelEvent } from 'react'
import { FenceCodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PlanDiagramEntry } from '../types.ts'
import {
  parseMermaidFlowchart,
  parseMermaidGantt,
  type FlowchartNode,
  type ParsedFlowchart,
  type ParsedGantt,
} from '../utils/mermaid.ts'
import type { TranslateFn } from './locales.ts'
import css from './styles.module.css'

export interface PlanDiagramProps {
  diagrams: readonly PlanDiagramEntry[]
  canOpenInSidebar: boolean
  onOpenSourcePreview: (relativePath: string) => void
  onOpenSourceInSidebar: (absolutePath: string) => void
  t: TranslateFn
}

function FlowchartSvg({ parsed }: { parsed: ParsedFlowchart }) {
  const layout = useMemo(() => {
    const isHorizontal = parsed.direction === 'LR' || parsed.direction === 'RL'
    const isReversed = parsed.direction === 'RL' || parsed.direction === 'BT'

    // Compute topological layer for each node via BFS / longest-path relaxation (capped to avoid cycle hang).
    const inDegree = new Map<string, number>()
    const outgoing = new Map<string, string[]>()
    for (const node of parsed.nodes) {
      inDegree.set(node.id, 0)
      outgoing.set(node.id, [])
    }
    for (const edge of parsed.edges) {
      outgoing.get(edge.from)?.push(edge.to)
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1)
    }

    const layerOf = new Map<string, number>()
    const roots = parsed.nodes.filter(n => (inDegree.get(n.id) ?? 0) === 0)
    const queue = roots.length > 0 ? roots.map(n => n.id) : parsed.nodes.slice(0, 1).map(n => n.id)
    for (const id of queue) layerOf.set(id, 0)

    let guard = 0
    const maxSteps = parsed.nodes.length * Math.max(1, parsed.edges.length) + 16
    while (queue.length > 0 && guard++ < maxSteps) {
      const cur = queue.shift()!
      const curLayer = layerOf.get(cur) ?? 0
      for (const nxt of outgoing.get(cur) ?? []) {
        const prevLayer = layerOf.get(nxt)
        if (prevLayer === undefined || (prevLayer < curLayer + 1 && curLayer + 1 <= parsed.nodes.length)) {
          layerOf.set(nxt, curLayer + 1)
          queue.push(nxt)
        }
      }
    }
    for (const node of parsed.nodes) {
      if (!layerOf.has(node.id)) layerOf.set(node.id, 0)
    }

    const maxLayer = Math.max(0, ...layerOf.values())
    if (isReversed) {
      for (const [id, l] of layerOf.entries()) {
        layerOf.set(id, maxLayer - l)
      }
    }

    const layers = new Map<number, FlowchartNode[]>()
    for (const node of parsed.nodes) {
      const l = layerOf.get(node.id) ?? 0
      const list = layers.get(l) ?? []
      list.push(node)
      layers.set(l, list)
    }

    const nodeW = 160
    const nodeH = 48
    const gapMain = 76
    const gapCross = 28
    const pad = 44

    const pos = new Map<string, { x: number; y: number; w: number; h: number; node: FlowchartNode }>()
    let maxX = 0
    let maxY = 0

    for (let l = 0; l <= maxLayer; l++) {
      const group = layers.get(l) ?? []
      group.forEach((node, idx) => {
        const x = isHorizontal ? pad + l * (nodeW + gapMain) : pad + idx * (nodeW + gapCross)
        const y = isHorizontal ? pad + idx * (nodeH + gapCross) : pad + l * (nodeH + gapMain)
        pos.set(node.id, { x, y, w: nodeW, h: nodeH, node })
        if (x + nodeW > maxX) maxX = x + nodeW
        if (y + nodeH > maxY) maxY = y + nodeH
      })
    }

    const subgraphBoxes = parsed.subgraphs.map((sg) => {
      const boxes = sg.nodeIds.map(id => pos.get(id)).filter((b): b is NonNullable<typeof b> => b !== undefined)
      if (boxes.length === 0) return null
      const minX = Math.min(...boxes.map(b => b.x)) - 14
      const minY = Math.min(...boxes.map(b => b.y)) - 28
      const right = Math.max(...boxes.map(b => b.x + b.w)) + 14
      const bottom = Math.max(...boxes.map(b => b.y + b.h)) + 14
      return { id: sg.id, title: sg.title, x: minX, y: minY, w: right - minX, h: bottom - minY }
    }).filter((b): b is NonNullable<typeof b> => b !== null)

    return {
      pos,
      subgraphBoxes,
      isHorizontal,
      width: Math.max(480, maxX + pad),
      height: Math.max(280, maxY + pad),
    }
  }, [parsed])

  return (
    <svg width={layout.width} height={layout.height} style={{ display: 'block' }}>
      <defs>
        <marker id="wh-mmd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-label-secondary, #6e7781)" />
        </marker>
      </defs>

      {/* Subgraph containers */}
      {layout.subgraphBoxes.map(sg => (
        <g key={sg.id}>
          <rect
            x={sg.x}
            y={sg.y}
            width={sg.w}
            height={sg.h}
            rx={10}
            fill="var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.06))"
            stroke="var(--dsw-alias-border-l3, rgba(128,128,128,0.3))"
            strokeDasharray="4 3"
          />
          <text
            x={sg.x + 10}
            y={sg.y + 17}
            fontSize={11}
            fontWeight={600}
            fill="var(--dsw-alias-label-secondary, #6e7781)"
          >
            {sg.title}
          </text>
        </g>
      ))}

      {/* Edges */}
      {parsed.edges.map((edge, idx) => {
        const from = layout.pos.get(edge.from)
        const to = layout.pos.get(edge.to)
        if (from === undefined || to === undefined) return null

        let x1: number
        let y1: number
        let x2: number
        let y2: number
        if (layout.isHorizontal) {
          x1 = from.x + (to.x >= from.x ? from.w : 0)
          y1 = from.y + from.h / 2
          x2 = to.x + (to.x >= from.x ? 0 : to.w)
          y2 = to.y + to.h / 2
        } else {
          x1 = from.x + from.w / 2
          y1 = from.y + (to.y >= from.y ? from.h : 0)
          x2 = to.x + to.w / 2
          y2 = to.y + (to.y >= from.y ? 0 : to.h)
        }
        const midX = (x1 + x2) / 2
        const midY = (y1 + y2) / 2
        const d = layout.isHorizontal
          ? `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`

        return (
          <g key={`${edge.from}-${edge.to}-${idx}`}>
            <path
              d={d}
              fill="none"
              stroke="var(--dsw-alias-label-secondary, #6e7781)"
              strokeWidth={edge.style === 'thick' ? 2.4 : 1.4}
              strokeDasharray={edge.style === 'dashed' ? '5 4' : undefined}
              markerEnd="url(#wh-mmd-arrow)"
            />
            {edge.label !== undefined && (
              <g transform={`translate(${midX}, ${midY})`}>
                <rect
                  x={-Math.min(72, edge.label.length * 4 + 8)}
                  y={-10}
                  width={Math.min(144, edge.label.length * 8 + 16)}
                  height={20}
                  rx={4}
                  fill="var(--dsw-alias-bg-layer-2, #ffffff)"
                  stroke="var(--dsw-alias-border-l3, rgba(128,128,128,0.25))"
                />
                <text
                  x={0}
                  y={3.5}
                  textAnchor="middle"
                  fontSize={10.5}
                  fill="var(--dsw-alias-label-secondary, #57606a)"
                >
                  {edge.label.length > 18 ? `${edge.label.slice(0, 17)}…` : edge.label}
                </text>
              </g>
            )}
          </g>
        )
      })}

      {/* Nodes */}
      {[...layout.pos.values()].map(({ x, y, w, h, node }) => {
        const label = node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label
        const fill = 'var(--dsw-alias-bg-layer-2, #ffffff)'
        const stroke = 'var(--dsw-alias-state-business-primary, #2563eb)'
        return (
          <g key={node.id} transform={`translate(${x}, ${y})`}>
            {node.shape === 'diamond' ? (
              <polygon
                points={`${w / 2},0 ${w},${h / 2} ${w / 2},${h} 0,${h / 2}`}
                fill={fill}
                stroke={stroke}
                strokeWidth={1.4}
              />
            ) : node.shape === 'circle' ? (
              <ellipse cx={w / 2} cy={h / 2} rx={w / 2} ry={h / 2} fill={fill} stroke={stroke} strokeWidth={1.4} />
            ) : (
              <rect
                width={w}
                height={h}
                rx={node.shape === 'stadium' ? h / 2 : node.shape === 'round' ? 12 : 6}
                fill={fill}
                stroke={stroke}
                strokeWidth={1.4}
              />
            )}
            <text
              x={w / 2}
              y={h / 2 + 4}
              textAnchor="middle"
              fontSize={12}
              fontWeight={500}
              fill="var(--dsw-alias-label-primary, #1f2328)"
            >
              {label}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

function GanttSvg({ parsed }: { parsed: ParsedGantt }) {
  const leftColW = 190
  const rowH = 34
  const headerH = 54
  const totalDays = Math.max(1, parsed.maxDay - parsed.minDay)
  const dayW = Math.max(26, Math.min(54, Math.floor(640 / totalDays)))
  const chartW = totalDays * dayW
  const width = leftColW + chartW + 48
  const height = headerH + parsed.tasks.length * rowH + 36

  const ticks: Array<{ day: number; label: string; x: number }> = []
  const step = Math.max(1, Math.ceil(totalDays / 10))
  for (let d = parsed.minDay; d <= parsed.maxDay; d += step) {
    const dt = new Date(d * 86_400_000)
    const label = `${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
    ticks.push({ day: d, label, x: leftColW + (d - parsed.minDay) * dayW })
  }

  return (
    <svg width={width} height={height} style={{ display: 'block' }}>
      {parsed.title !== undefined && (
        <text x={16} y={22} fontSize={13.5} fontWeight={600} fill="var(--dsw-alias-label-primary, #1f2328)">
          {parsed.title}
        </text>
      )}

      {/* Grid lines and date ticks */}
      {ticks.map(tick => (
        <g key={tick.day}>
          <line
            x1={tick.x}
            y1={headerH - 8}
            x2={tick.x}
            y2={height - 16}
            stroke="var(--dsw-alias-border-l2, rgba(128,128,128,0.18))"
          />
          <text
            x={tick.x}
            y={headerH - 14}
            textAnchor="middle"
            fontSize={10.5}
            fill="var(--dsw-alias-label-secondary, #6e7781)"
          >
            {tick.label}
          </text>
        </g>
      ))}

      {/* Tasks */}
      {parsed.tasks.map((task, idx) => {
        const y = headerH + idx * rowH
        const barX = leftColW + (task.startDay - parsed.minDay) * dayW
        const barW = Math.max(14, (task.endDay - task.startDay) * dayW)
        const isCrit = task.tags.includes('crit')
        const isDone = task.tags.includes('done')
        const isActive = task.tags.includes('active')
        const fill = isCrit
          ? 'var(--dsw-alias-state-error-primary, #dc2626)'
          : isDone
            ? 'var(--dsw-alias-state-success-primary, #16a34a)'
            : isActive
              ? 'var(--dsw-alias-state-business-primary, #2563eb)'
              : 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 65%, var(--dsw-alias-bg-layer-2, #ffffff))'

        return (
          <g key={`${task.id}-${idx}`}>
            {idx % 2 === 1 && (
              <rect
                x={8}
                y={y}
                width={width - 16}
                height={rowH}
                fill="var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.04))"
              />
            )}
            <text x={14} y={y + 14} fontSize={10} fill="var(--dsw-alias-label-secondary, #6e7781)">
              {task.section}
            </text>
            <text x={14} y={y + 27} fontSize={12} fontWeight={500} fill="var(--dsw-alias-label-primary, #1f2328)">
              {task.label.length > 22 ? `${task.label.slice(0, 21)}…` : task.label}
            </text>
            {task.milestone ? (
              <g transform={`translate(${barX}, ${y + rowH / 2})`}>
                <polygon points="0,-8 8,0 0,8 -8,0" fill={fill} />
                <title>{`${task.label} (${task.startDateStr})`}</title>
              </g>
            ) : (
              <g>
                <rect x={barX} y={y + 7} width={barW} height={20} rx={5} fill={fill} opacity={0.88} />
                <text
                  x={barX + barW + 6}
                  y={y + 21}
                  fontSize={10.5}
                  fill="var(--dsw-alias-label-secondary, #6e7781)"
                >
                  {task.startDateStr} → {task.endDateStr}
                </text>
                <title>{`${task.label}: ${task.startDateStr} → ${task.endDateStr}`}</title>
              </g>
            )}
          </g>
        )
      })}
    </svg>
  )
}

export function PlanDiagram({
  diagrams,
  canOpenInSidebar,
  onOpenSourcePreview,
  onOpenSourceInSidebar,
  t,
}: PlanDiagramProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState<{ startX: number; startY: number; origX: number; origY: number } | null>(null)
  const [showSource, setShowSource] = useState(false)

  const activeDiagram = useMemo(() => {
    if (diagrams.length === 0) return undefined
    return diagrams.find(d => d.id === selectedId) ?? diagrams[0]
  }, [diagrams, selectedId])

  const parsed = useMemo(() => {
    if (activeDiagram === undefined) return undefined
    return activeDiagram.kind === 'flowchart'
      ? parseMermaidFlowchart(activeDiagram.source)
      : parseMermaidGantt(activeDiagram.source)
  }, [activeDiagram])

  if (activeDiagram === undefined || parsed === undefined) {
    return (
      <div className={css.emptyState}>
        <h3 className={css.emptyStateTitle}>{t('diagram.emptyTitle')}</h3>
        <p className={css.emptyStateDesc}>{t('diagram.emptyDesc')}</p>
      </div>
    )
  }

  const forceSource = showSource || parsed.fallbackReason !== undefined

  const handleWheel = (e: WheelEvent<HTMLDivElement>): void => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    const delta = e.deltaY > 0 ? -0.1 : 0.1
    setZoom(prev => Math.max(0.4, Math.min(2.5, Number((prev + delta).toFixed(2)))))
  }

  const handleMouseDown = (e: MouseEvent<HTMLDivElement>): void => {
    setDragging({ startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y })
  }

  const handleMouseMove = (e: MouseEvent<HTMLDivElement>): void => {
    if (dragging === null) return
    setPan({
      x: dragging.origX + (e.clientX - dragging.startX),
      y: dragging.origY + (e.clientY - dragging.startY),
    })
  }

  const handleMouseUp = (): void => {
    setDragging(null)
  }

  return (
    <div className={css.canvasWrap}>
      <div className={css.canvasToolbar}>
        <div className={css.tabBar}>
          {diagrams.map(d => (
            <button
              key={d.id}
              type="button"
              className={`${css.tabPill} ${d.id === activeDiagram.id ? css.tabPillActive : ''}`}
              onClick={() => {
                setSelectedId(d.id)
                setZoom(1)
                setPan({ x: 0, y: 0 })
              }}
            >
              {d.title} · {d.kind === 'flowchart' ? t('diagram.kindFlowchart') : t('diagram.kindGantt')}
            </button>
          ))}
        </div>

        <div className={css.inlineRow}>
          {!forceSource && (
            <>
              <button
                type="button"
                className={`${css.btn} ${css.btnSm}`}
                onClick={() => setZoom(z => Math.max(0.4, Number((z - 0.15).toFixed(2))))}
              >
                {t('diagram.zoomOut')}
              </button>
              <span className={css.fieldHint}>{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                className={`${css.btn} ${css.btnSm}`}
                onClick={() => setZoom(z => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
              >
                {t('diagram.zoomIn')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnSm}`}
                onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }) }}
              >
                {t('diagram.zoomReset')}
              </button>
            </>
          )}
          <button
            type="button"
            className={`${css.btn} ${css.btnSm}`}
            onClick={() => setShowSource(s => !s)}
          >
            {forceSource ? t('diagram.toggleGraphic') : t('diagram.toggleSource')}
          </button>
          <button
            type="button"
            className={`${css.btn} ${css.btnSm}`}
            onClick={() => onOpenSourcePreview(activeDiagram.relativePath)}
          >
            {t('artifacts.previewTitle')}
          </button>
          <button
            type="button"
            className={`${css.btn} ${css.btnSm}`}
            disabled={!canOpenInSidebar}
            title={canOpenInSidebar ? undefined : t('artifacts.openInSidebarDisabled')}
            onClick={() => onOpenSourceInSidebar(activeDiagram.absolutePath)}
          >
            {t('artifacts.openInSidebar')}
          </button>
        </div>
      </div>

      {forceSource ? (
        <div className={css.sourcePane}>
          {parsed.fallbackReason !== undefined && (
            <div className={`${css.banner} ${css.bannerWarn}`}>
              <span>{t('diagram.fallbackNotice')} {parsed.fallbackReason}</span>
            </div>
          )}
          <FenceCodeBlock
            lang="mermaid"
            code={activeDiagram.source}
            streaming={false}
            labels={{ copyLabel: t('common.copy'), copiedLabel: t('common.copied') }}
          />
        </div>
      ) : (
        <div
          className={css.svgViewport}
          style={{ cursor: dragging !== null ? 'grabbing' : 'grab' }}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
              display: 'inline-block',
              padding: 12,
            }}
          >
            {parsed.kind === 'flowchart' ? <FlowchartSvg parsed={parsed} /> : <GanttSvg parsed={parsed} />}
          </div>
        </div>
      )}
    </div>
  )
}
