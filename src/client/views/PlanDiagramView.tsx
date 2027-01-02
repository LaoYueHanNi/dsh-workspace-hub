import { useEffect, useMemo, useState, type MouseEvent, type WheelEvent } from 'react'
import { FenceCodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { computeTopologicalLayers } from '../../shared/dag.ts'
import {
  parseMermaidFlowchart,
  parseMermaidGantt,
  type FlowchartNode,
  type ParsedFlowchart,
  type ParsedGantt,
} from '../../shared/mermaid.ts'
import type { PlanDiagramEntry, Requirement, WorkTaskView } from '../../shared/types.ts'
import { hubApi } from '../api.ts'
import { formatHubError } from '../format-feedback.ts'
import type { LocaleKey, TranslateFn } from '../locales.ts'
import type { HubClientStore, SessionLiveStatusKind } from '../store/hub-store.ts'
import graphCss from '../styles/graphs.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { PlanDiagramViewProps } from '../view-contracts.ts'

type PlanMode = 'live-dag' | 'mermaid'

interface TaskVisualStyle {
  stroke: string
  fill: string
  badgeBg: string
  badgeFg: string
  label: string
}

function getTaskVisualStyle(task: WorkTaskView, t: TranslateFn): TaskVisualStyle {
  if (task.status !== 'done' && task.status !== 'canceled' && task.blockedReason !== undefined && task.blockedReason.trim() !== '') {
    return {
      stroke: 'var(--dsw-alias-state-error-primary, #dc2626)',
      fill: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 9%, var(--dsw-alias-bg-layer-2, #ffffff))',
      badgeBg: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 14%, transparent)',
      badgeFg: 'var(--dsw-alias-state-error-primary, #dc2626)',
      label: t('task.stuckBadge'),
    }
  }
  if (task.status === 'pending' && task.ready) {
    return {
      stroke: '#0891b2',
      fill: 'color-mix(in srgb, #0891b2 8%, var(--dsw-alias-bg-layer-2, #ffffff))',
      badgeBg: 'color-mix(in srgb, #0891b2 14%, transparent)',
      badgeFg: '#0891b2',
      label: t('task.readyBadge'),
    }
  }
  switch (task.status) {
    case 'pending':
      return {
        stroke: 'var(--dsw-alias-label-secondary, #8b949e)',
        fill: 'var(--dsw-alias-bg-layer-2, #ffffff)',
        badgeBg: 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,0.16))',
        badgeFg: 'var(--dsw-alias-label-secondary, #6e7781)',
        label: t('task.status.pending'),
      }
    case 'in_progress':
      return {
        stroke: 'var(--dsw-alias-state-business-primary, #2563eb)',
        fill: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 9%, var(--dsw-alias-bg-layer-2, #ffffff))',
        badgeBg: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 14%, transparent)',
        badgeFg: 'var(--dsw-alias-state-business-primary, #2563eb)',
        label: t('task.status.in_progress'),
      }
    case 'done':
      return {
        stroke: 'var(--dsw-alias-state-success-primary, #16a34a)',
        fill: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 9%, var(--dsw-alias-bg-layer-2, #ffffff))',
        badgeBg: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 14%, transparent)',
        badgeFg: 'var(--dsw-alias-state-success-primary, #16a34a)',
        label: t('task.status.done'),
      }
    case 'canceled':
      return {
        stroke: 'var(--dsw-alias-label-secondary, #9ca3af)',
        fill: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.08))',
        badgeBg: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.14))',
        badgeFg: 'var(--dsw-alias-label-secondary, #8c959f)',
        label: t('task.status.canceled'),
      }
  }
}

function liveStatusColor(status: SessionLiveStatusKind): string {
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

interface LiveTaskDagSvgProps {
  tasks: readonly WorkTaskView[]
  requirement: Requirement
  store: HubClientStore
  t: TranslateFn
  onOpenTaskEdit: (task: WorkTaskView) => void
  onOpenSession: (sessionId: string) => void
}

function LiveTaskDagSvg({
  tasks,
  requirement,
  store,
  t,
  onOpenTaskEdit,
  onOpenSession,
}: LiveTaskDagSvgProps) {
  const [hoveredId, setHoveredId] = useState<string | null>(null)

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of requirement.projects) {
      map.set(p.projectId, p.nameSnapshot)
    }
    return map
  }, [requirement.projects])

  const layout = useMemo(() => {
    const layers = computeTopologicalLayers(tasks)
    const nodeW = 224
    const nodeH = 74
    const gapX = 76
    const gapY = 20
    const padX = 28
    const padY = 28

    const pos = new Map<string, { x: number; y: number; w: number; h: number; task: WorkTaskView }>()
    let maxRows = 1
    for (const layer of layers) {
      if (layer.length > maxRows) maxRows = layer.length
    }

    const totalH = padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY
    layers.forEach((layer, colIdx) => {
      const colH = layer.length * nodeH + Math.max(0, layer.length - 1) * gapY
      const startY = Math.max(padY, Math.round((totalH - colH) / 2))
      layer.forEach((task, rowIdx) => {
        pos.set(task.id, {
          x: padX + colIdx * (nodeW + gapX),
          y: startY + rowIdx * (nodeH + gapY),
          w: nodeW,
          h: nodeH,
          task,
        })
      })
    })

    const edges: Array<{ id: string; from: string; to: string }> = []
    for (const task of tasks) {
      for (const blockerId of task.blockedBy) {
        if (!pos.has(blockerId)) continue
        edges.push({ id: `${blockerId}->${task.id}`, from: blockerId, to: task.id })
      }
    }

    const width = Math.max(520, padX * 2 + Math.max(1, layers.length) * nodeW + Math.max(0, layers.length - 1) * gapX)
    const height = Math.max(280, totalH)

    return { pos, edges, width, height }
  }, [tasks])

  const highlighted = useMemo(() => {
    if (hoveredId === null) return null
    const nodeIds = new Set<string>([hoveredId])
    const edgeIds = new Set<string>()
    const walk = (start: string, dir: 'up' | 'down'): void => {
      const queue = [start]
      const visited = new Set<string>([start])
      while (queue.length > 0) {
        const cur = queue.shift()!
        for (const edge of layout.edges) {
          const hit = dir === 'down' ? edge.from === cur : edge.to === cur
          if (!hit) continue
          edgeIds.add(edge.id)
          const nxt = dir === 'down' ? edge.to : edge.from
          nodeIds.add(nxt)
          if (!visited.has(nxt)) {
            visited.add(nxt)
            queue.push(nxt)
          }
        }
      }
    }
    walk(hoveredId, 'up')
    walk(hoveredId, 'down')
    return { nodeIds, edgeIds }
  }, [hoveredId, layout.edges])

  return (
    <svg width={layout.width} height={layout.height} style={{ display: 'block' }}>
      <defs>
        <marker id="wh-dag-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-label-secondary, #8b949e)" />
        </marker>
        <marker id="wh-dag-arrow-hl" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--dsw-alias-state-business-primary, #2563eb)" />
        </marker>
      </defs>

      {/* Dependency edges */}
      {layout.edges.map((edge) => {
        const from = layout.pos.get(edge.from)
        const to = layout.pos.get(edge.to)
        if (from === undefined || to === undefined) return null

        const isHl = highlighted !== null && highlighted.edgeIds.has(edge.id)
        const isActive = highlighted === null || isHl
        const x1 = from.x + from.w
        const y1 = from.y + from.h / 2
        const x2 = to.x
        const y2 = to.y + to.h / 2
        const midX = (x1 + x2) / 2
        const d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`

        return (
          <path
            key={edge.id}
            d={d}
            fill="none"
            stroke={isHl ? 'var(--dsw-alias-state-business-primary, #2563eb)' : 'var(--dsw-alias-label-secondary, #8b949e)'}
            strokeWidth={isHl ? 2.1 : 1.5}
            opacity={isActive ? 0.92 : 0.2}
            markerEnd={isHl ? 'url(#wh-dag-arrow-hl)' : 'url(#wh-dag-arrow)'}
          />
        )
      })}

      {/* Task nodes */}
      {[...layout.pos.values()].map(({ x, y, w, h, task }) => {
        const style = getTaskVisualStyle(task, t)
        const isDimmed = highlighted !== null && !highlighted.nodeIds.has(task.id)
        const projectLabel = task.projectId !== undefined
          ? (projectNameById.get(task.projectId) ?? task.projectId)
          : t('task.noProject')
        const hasSession = task.ownerSessionId !== undefined
        const sessionStatus = hasSession ? store.getSessionLiveStatus(task.ownerSessionId!) : undefined
        const hasWarn = task.writeScopeWarnings.length > 0

        return (
          <g
            key={task.id}
            transform={`translate(${x}, ${y})`}
            opacity={isDimmed ? 0.24 : task.status === 'canceled' ? 0.65 : 1}
            style={{ cursor: 'pointer' }}
            onMouseEnter={() => setHoveredId(task.id)}
            onMouseLeave={() => setHoveredId(null)}
            onClick={(e) => {
              e.stopPropagation()
              onOpenTaskEdit(task)
            }}
          >
            <title>{`${task.id} ${task.title} (${style.label})`}</title>
            <rect
              width={w}
              height={h}
              rx={9}
              fill={style.fill}
              stroke={hasWarn ? 'var(--dsw-alias-state-warn-primary, #d97706)' : style.stroke}
              strokeWidth={1.6}
            />

            {/* Header: ID + status badge */}
            <text
              x={12}
              y={20}
              fontSize={11}
              fontWeight={700}
              fontFamily="var(--ds-font-family-code, ui-monospace, monospace)"
              fill={style.badgeFg}
            >
              {task.id}
            </text>

            <g transform={`translate(${w - 68}, 8)`}>
              <rect width={58} height={17} rx={8.5} fill={style.badgeBg} />
              <text
                x={29}
                y={12}
                textAnchor="middle"
                fontSize={9.5}
                fontWeight={600}
                fill={style.badgeFg}
              >
                {truncateByPx(style.label, 50, 9.5)}
              </text>
            </g>

            {/* Title */}
            <text
              x={12}
              y={41}
              fontSize={12.5}
              fontWeight={600}
              fill="var(--dsw-alias-label-primary, #1f2328)"
            >
              {truncateByPx(task.title, w - 24, 12.5)}
            </text>

            {/* Footer: project subtitle + optional quick session jump */}
            <text
              x={12}
              y={60}
              fontSize={10.5}
              fill="var(--dsw-alias-label-secondary, #6e7781)"
            >
              {truncateByPx(projectLabel, hasSession ? w - 94 : w - 24, 10.5)}
            </text>

            {hasSession && sessionStatus !== undefined && (
              <g
                transform={`translate(${w - 78}, 47)`}
                style={{ cursor: 'pointer' }}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenSession(task.ownerSessionId!)
                }}
              >
                <title>{t('attention.jumpToSession')}</title>
                <rect
                  width={68}
                  height={18}
                  rx={9}
                  fill="var(--dsw-alias-bg-module-platform, rgba(128,128,128,0.14))"
                  stroke="var(--dsw-alias-border-l3, rgba(128,128,128,0.28))"
                  strokeWidth={0.8}
                />
                <circle cx={10} cy={9} r={3.5} fill={liveStatusColor(sessionStatus)} />
                <text
                  x={18}
                  y={12.5}
                  fontSize={9.5}
                  fontWeight={500}
                  fill="var(--dsw-alias-label-primary, #1f2328)"
                >
                  {truncateByPx(t(`session.live.${sessionStatus}` as LocaleKey), 44, 9.5)}
                </text>
              </g>
            )}
          </g>
        )
      })}
    </svg>
  )
}

function splitMermaidLabelLines(raw: string): string[] {
  const parts = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
  return parts.length > 0 ? parts.slice(0, 4) : [raw]
}

function FlowchartSvg({ parsed }: { parsed: ParsedFlowchart }) {
  const layout = useMemo(() => {
    const isHorizontal = parsed.direction === 'LR' || parsed.direction === 'RL'
    const isReversed = parsed.direction === 'RL' || parsed.direction === 'BT'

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

    // Dynamically size nodes to fit multi-line labels (`<br/>`) cleanly without clipping.
    const linesByNode = new Map<string, string[]>()
    let nodeW = 176
    let nodeH = 48
    for (const node of parsed.nodes) {
      const lines = splitMermaidLabelLines(node.label)
      linesByNode.set(node.id, lines)
      const longestPx = Math.max(...lines.map(l => estimateTextPx(truncateByPx(l, 260, 12), 12)))
      nodeW = Math.max(nodeW, Math.min(296, Math.ceil(longestPx + 32)))
      nodeH = Math.max(nodeH, 24 + lines.length * 18)
    }
    const gapMain = 76
    const gapCross = 28
    const pad = 44

    const pos = new Map<string, { x: number; y: number; w: number; h: number; node: FlowchartNode; lines: string[] }>()
    let maxX = 0
    let maxY = 0

    for (let l = 0; l <= maxLayer; l++) {
      const group = layers.get(l) ?? []
      group.forEach((node, idx) => {
        const x = isHorizontal ? pad + l * (nodeW + gapMain) : pad + idx * (nodeW + gapCross)
        const y = isHorizontal ? pad + idx * (nodeH + gapCross) : pad + l * (nodeH + gapMain)
        const lines = linesByNode.get(node.id) ?? [node.label]
        pos.set(node.id, { x, y, w: nodeW, h: nodeH, node, lines })
        if (x + nodeW > maxX) maxX = x + nodeW
        if (y + nodeH > maxY) maxY = y + nodeH
      })
    }

    const subgraphBoxes = parsed.subgraphs
      .map((sg) => {
        const boxes = sg.nodeIds.map(id => pos.get(id)).filter((b): b is NonNullable<typeof b> => b !== undefined)
        if (boxes.length === 0) return null
        const minX = Math.min(...boxes.map(b => b.x)) - 14
        const minY = Math.min(...boxes.map(b => b.y)) - 28
        const right = Math.max(...boxes.map(b => b.x + b.w)) + 14
        const bottom = Math.max(...boxes.map(b => b.y + b.h)) + 14
        return { id: sg.id, title: sg.title, x: minX, y: minY, w: right - minX, h: bottom - minY }
      })
      .filter((b): b is NonNullable<typeof b> => b !== null)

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
                {(() => {
                  const lbl = truncateByPx(edge.label, 140, 10.5)
                  const boxW = Math.min(156, Math.ceil(estimateTextPx(lbl, 10.5) + 16))
                  return (
                    <>
                      <rect
                        x={-boxW / 2}
                        y={-10}
                        width={boxW}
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
                        {lbl}
                      </text>
                    </>
                  )
                })()}
              </g>
            )}
          </g>
        )
      })}

      {[...layout.pos.values()].map(({ x, y, w, h, node, lines }) => {
        const fill = 'var(--dsw-alias-bg-layer-2, #ffffff)'
        const stroke = 'var(--dsw-alias-state-business-primary, #2563eb)'
        const lineHeight = 16
        const firstLineY = h / 2 - ((lines.length - 1) * lineHeight) / 2 + 4
        return (
          <g key={node.id} transform={`translate(${x}, ${y})`}>
            <title>{lines.join('\n')}</title>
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
              y={firstLineY}
              textAnchor="middle"
              fontSize={12}
              fontWeight={500}
              fill="var(--dsw-alias-label-primary, #1f2328)"
            >
              {lines.map((line, idx) => (
                <tspan
                  key={idx}
                  x={w / 2}
                  dy={idx === 0 ? 0 : lineHeight}
                  fontWeight={idx === 0 && lines.length > 1 ? 600 : 500}
                  fontSize={idx === 0 ? 12 : 11}
                >
                  {truncateByPx(line, w - 24, idx === 0 ? 12 : 11)}
                </tspan>
              ))}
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
  const width = leftColW + chartW + 160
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
              {truncateByPx(task.label, leftColW - 24, 12)}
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

/**
 * Dual-mode Plan Diagram view:
 * - Live Task DAG (default): topological layered SVG with interactive node edit & session jump
 * - Static Mermaid documents: native SVG flowchart/gantt renderer with graceful source fallback
 */
export function PlanDiagramView({
  store,
  state,
  requirement,
  t,
  onOpenSession,
  onOpenTaskEdit,
  onNotify,
}: PlanDiagramViewProps) {
  const [mode, setMode] = useState<PlanMode>('live-dag')
  const [diagrams, setDiagrams] = useState<PlanDiagramEntry[]>([])
  const [loadingDiagrams, setLoadingDiagrams] = useState(false)
  const [selectedDiagramId, setSelectedDiagramId] = useState<string | null>(null)
  const [showSource, setShowSource] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState<{ startX: number; startY: number; origX: number; origY: number } | null>(null)

  useEffect(() => {
    if (state.tasksByRequirement[requirement.id] === undefined) {
      void store.loadRequirementTasks(requirement.id)
    }
  }, [requirement.id, state.tasksByRequirement, store])

  useEffect(() => {
    if (mode !== 'mermaid') return
    let cancelled = false
    setLoadingDiagrams(true)
    void hubApi
      .listArtifacts(requirement.id)
      .then((res) => {
        if (cancelled) return
        setDiagrams(res.diagrams)
        setSelectedDiagramId((prev) =>
          prev !== null && res.diagrams.some(d => d.id === prev) ? prev : (res.diagrams[0]?.id ?? null),
        )
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const formatted = formatHubError(err, t)
          onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDiagrams(false)
      })
    return () => {
      cancelled = true
    }
  }, [mode, requirement.id, onNotify, t])

  const tasks: readonly WorkTaskView[] = state.tasksByRequirement[requirement.id] ?? []

  const activeDiagram = useMemo(() => {
    if (diagrams.length === 0) return undefined
    return diagrams.find(d => d.id === selectedDiagramId) ?? diagrams[0]
  }, [diagrams, selectedDiagramId])

  const parsedMermaid = useMemo(() => {
    if (activeDiagram === undefined) return undefined
    return activeDiagram.kind === 'flowchart'
      ? parseMermaidFlowchart(activeDiagram.source)
      : parseMermaidGantt(activeDiagram.source)
  }, [activeDiagram])

  const resetViewport = (): void => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }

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

  const forceSource = mode === 'mermaid' && (showSource || parsedMermaid?.fallbackReason !== undefined)
  const showZoomControls = (mode === 'live-dag' && tasks.length > 0)
    || (mode === 'mermaid' && activeDiagram !== undefined && !forceSource)

  return (
    <div className={graphCss.canvasWrap}>
      <div className={graphCss.canvasToolbar}>
        <div className={graphCss.toolbarGroup}>
          <span className={graphCss.heading}>{t('plan.title')}</span>
          <div className={graphCss.segmented} role="tablist" aria-label={t('plan.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'live-dag'}
              className={`${graphCss.segBtn} ${mode === 'live-dag' ? graphCss.segBtnActive : ''}`}
              onClick={() => {
                setMode('live-dag')
                resetViewport()
              }}
            >
              {t('plan.modeLiveDag')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'mermaid'}
              className={`${graphCss.segBtn} ${mode === 'mermaid' ? graphCss.segBtnActive : ''}`}
              onClick={() => {
                setMode('mermaid')
                resetViewport()
              }}
            >
              {t('plan.modeMermaid')}
            </button>
          </div>
        </div>

        <div className={graphCss.toolbarGroup}>
          {showZoomControls && (
            <>
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnSm}`}
                onClick={() => setZoom(z => Math.max(0.4, Number((z - 0.15).toFixed(2))))}
              >
                {t('plan.zoomOut')}
              </button>
              <span className={graphCss.hintText}>{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnSm}`}
                onClick={() => setZoom(z => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
              >
                {t('plan.zoomIn')}
              </button>
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnSm}`}
                onClick={resetViewport}
              >
                {t('plan.zoomReset')}
              </button>
            </>
          )}
          {mode === 'mermaid' && activeDiagram !== undefined && (
            <button
              type="button"
              className={`${baseCss.btn} ${baseCss.btnSm}`}
              onClick={() => setShowSource(prev => !prev)}
            >
              {forceSource ? t('plan.toggleGraphic') : t('plan.toggleSource')}
            </button>
          )}
        </div>
      </div>

      {mode === 'live-dag' && (
        <div className={graphCss.subToolbar}>
          <span className={graphCss.hintText}>{t('plan.clickNodeHint')}</span>
          <div className={graphCss.legendRow}>
            <span className={graphCss.legendItem}>
              <span className={graphCss.legendDot} style={{ background: '#0891b2' }} />
              {t('task.readyBadge')}
            </span>
            <span className={graphCss.legendItem}>
              <span className={graphCss.legendDot} style={{ background: 'var(--dsw-alias-state-business-primary, #2563eb)' }} />
              {t('task.status.in_progress')}
            </span>
            <span className={graphCss.legendItem}>
              <span className={graphCss.legendDot} style={{ background: 'var(--dsw-alias-label-secondary, #8b949e)' }} />
              {t('task.status.pending')}
            </span>
            <span className={graphCss.legendItem}>
              <span className={graphCss.legendDot} style={{ background: 'var(--dsw-alias-state-error-primary, #dc2626)' }} />
              {t('task.stuckBadge')}
            </span>
            <span className={graphCss.legendItem}>
              <span className={graphCss.legendDot} style={{ background: 'var(--dsw-alias-state-success-primary, #16a34a)' }} />
              {t('task.status.done')}
            </span>
          </div>
        </div>
      )}

      {mode === 'mermaid' && diagrams.length > 0 && (
        <div className={graphCss.subToolbar}>
          <div className={graphCss.tabBar}>
            {diagrams.map(d => (
              <button
                key={d.id}
                type="button"
                className={`${graphCss.tabPill} ${d.id === activeDiagram?.id ? graphCss.tabPillActive : ''}`}
                onClick={() => {
                  setSelectedDiagramId(d.id)
                  setShowSource(false)
                  resetViewport()
                }}
              >
                {d.title} · {d.kind === 'flowchart' ? t('plan.kindFlowchart') : t('plan.kindGantt')}
              </button>
            ))}
          </div>
        </div>
      )}

      {mode === 'live-dag' ? (
        tasks.length === 0 ? (
          <div className={graphCss.emptyWrap}>
            <div className={baseCss.emptyState}>
              <h3 className={baseCss.emptyTitle}>{t('plan.liveEmptyTitle')}</h3>
              <p className={baseCss.emptyDesc}>{t('plan.liveEmptyDesc')}</p>
            </div>
          </div>
        ) : (
          <div
            className={graphCss.svgViewport}
            style={{ cursor: dragging !== null ? 'grabbing' : 'grab' }}
            onWheel={handleWheel}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseUp}
          >
            <div
              className={graphCss.svgPanLayer}
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
            >
              <LiveTaskDagSvg
                tasks={tasks}
                requirement={requirement}
                store={store}
                t={t}
                onOpenTaskEdit={onOpenTaskEdit}
                onOpenSession={onOpenSession}
              />
            </div>
          </div>
        )
      ) : loadingDiagrams ? (
        <div className={graphCss.emptyWrap}>
          <span className={graphCss.hintText}>{t('common.loading')}</span>
        </div>
      ) : activeDiagram === undefined || parsedMermaid === undefined ? (
        <div className={graphCss.emptyWrap}>
          <div className={baseCss.emptyState}>
            <h3 className={baseCss.emptyTitle}>{t('plan.mermaidEmptyTitle')}</h3>
            <p className={baseCss.emptyDesc}>{t('plan.mermaidEmptyDesc')}</p>
          </div>
        </div>
      ) : forceSource ? (
        <div className={graphCss.sourcePane}>
          {parsedMermaid.fallbackReason !== undefined && (
            <div className={`${baseCss.banner} ${baseCss.bannerWarn}`}>
              <span>{t('plan.fallbackNotice')} {parsedMermaid.fallbackReason}</span>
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
          className={graphCss.svgViewport}
          style={{ cursor: dragging !== null ? 'grabbing' : 'grab' }}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          <div
            className={graphCss.svgPanLayer}
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          >
            {parsedMermaid.kind === 'flowchart'
              ? <FlowchartSvg parsed={parsedMermaid} />
              : <GanttSvg parsed={parsedMermaid} />}
          </div>
        </div>
      )}
    </div>
  )
}
