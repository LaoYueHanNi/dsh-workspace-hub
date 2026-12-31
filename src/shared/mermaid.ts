export type MermaidDiagramKind = 'flowchart' | 'gantt'

export interface ExtractedMermaidBlock {
  kind: MermaidDiagramKind
  source: string
  title?: string
  index: number
}

export type FlowchartDirection = 'TB' | 'TD' | 'BT' | 'LR' | 'RL'
export type FlowchartNodeShape = 'rect' | 'round' | 'stadium' | 'diamond' | 'circle' | 'cylinder'

export interface FlowchartNode {
  id: string
  label: string
  shape: FlowchartNodeShape
  subgraphId?: string
}

export interface FlowchartEdge {
  from: string
  to: string
  label?: string
  style: 'solid' | 'dashed' | 'thick'
}

export interface FlowchartSubgraph {
  id: string
  title: string
  nodeIds: string[]
}

export interface ParsedFlowchart {
  kind: 'flowchart'
  direction: FlowchartDirection
  nodes: FlowchartNode[]
  edges: FlowchartEdge[]
  subgraphs: FlowchartSubgraph[]
  fallbackReason?: string
}

export interface GanttTask {
  id: string
  section: string
  label: string
  tags: string[]
  startDay: number
  endDay: number
  startDateStr: string
  endDateStr: string
  milestone: boolean
}

export interface ParsedGantt {
  kind: 'gantt'
  title?: string
  dateFormat: string
  sections: string[]
  tasks: GanttTask[]
  minDay: number
  maxDay: number
  fallbackReason?: string
}

const MERMAID_FENCE_RE = /```[ \t]*mermaid[^\r\n]*\r?\n([\s\S]*?)```/gi

/**
 * Detect whether a raw Mermaid diagram snippet is a supported flowchart/graph or gantt diagram.
 */
export function detectMermaidKind(source: string): MermaidDiagramKind | undefined {
  const lines = source
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '' && !l.startsWith('%%'))
  const first = lines[0]
  if (first === undefined) return undefined
  if (/^(?:flowchart|graph)(?:\s+(?:TB|TD|BT|RL|LR))?\b/i.test(first)) return 'flowchart'
  if (/^gantt\b/i.test(first)) return 'gantt'
  return undefined
}

function extractTitleFromSource(source: string, kind: MermaidDiagramKind): string | undefined {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  for (const raw of lines) {
    const line = raw.trim()
    if (line === '' || line.startsWith('%%')) continue
    const titleMatch = /^title\s+(.+)$/i.exec(line)
    if (titleMatch !== null) return titleMatch[1]!.trim()
    if (kind === 'flowchart') {
      const commentTitle = /^%%\s*title:\s*(.+)$/i.exec(raw.trim())
      if (commentTitle !== null) return commentTitle[1]!.trim()
    }
  }
  return undefined
}

/**
 * Extract flowchart / graph / gantt Mermaid blocks from either a raw `.mmd` file or a Markdown file.
 */
export function extractMermaidBlocks(content: string, filename: string): ExtractedMermaidBlock[] {
  const lower = filename.toLowerCase()
  const results: ExtractedMermaidBlock[] = []

  if (lower.endsWith('.mmd') || lower.endsWith('.mermaid')) {
    const trimmed = content.trim()
    const kind = detectMermaidKind(trimmed)
    if (kind !== undefined) {
      const title = extractTitleFromSource(trimmed, kind)
      results.push({
        kind,
        source: trimmed,
        ...(title !== undefined ? { title } : {}),
        index: 0,
      })
    }
    return results
  }

  let match: RegExpExecArray | null
  let idx = 0
  MERMAID_FENCE_RE.lastIndex = 0
  while ((match = MERMAID_FENCE_RE.exec(content)) !== null) {
    const block = match[1]!.trim()
    const kind = detectMermaidKind(block)
    if (kind === undefined) continue
    const title = extractTitleFromSource(block, kind)
    results.push({
      kind,
      source: block,
      ...(title !== undefined ? { title } : {}),
      index: idx++,
    })
  }
  return results
}

function unquoteLabel(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseNodeToken(token: string): { id: string; label?: string; shape?: FlowchartNodeShape } | undefined {
  const cleaned = token.trim().replace(/:::[\w-]+$/, '').trim()
  if (cleaned === '') return undefined

  const patterns: Array<{ re: RegExp; shape: FlowchartNodeShape }> = [
    { re: /^([A-Za-z0-9_.-]+)\s*\(\[(.+)\]\)$/, shape: 'stadium' },
    { re: /^([A-Za-z0-9_.-]+)\s*\[\((.+)\)\]$/, shape: 'cylinder' },
    { re: /^([A-Za-z0-9_.-]+)\s*\(\((.+)\)\)$/, shape: 'circle' },
    { re: /^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/, shape: 'rect' },
    { re: /^([A-Za-z0-9_.-]+)\s*\((.+)\)$/, shape: 'round' },
    { re: /^([A-Za-z0-9_.-]+)\s*\{(.+)\}$/, shape: 'diamond' },
  ]
  for (const { re, shape } of patterns) {
    const m = re.exec(cleaned)
    if (m !== null) {
      return { id: m[1]!, label: unquoteLabel(m[2]!), shape }
    }
  }
  if (/^[A-Za-z0-9_.-]+$/.test(cleaned)) {
    return { id: cleaned }
  }
  return undefined
}

const EDGE_RE = /^(.+?)\s*(?:--\s*([^|>\r\n-]+?)\s*-->|-\.\s*([^|>\r\n]+?)\s*\.->|==\s*([^|>\r\n=]+?)\s*==>|(-->|-.->|==>|---)(?:\|([^|]+)\|)?)\s*(.+)$/

/**
 * Lightweight zero-dependency parser for Mermaid `flowchart` / `graph` syntax.
 */
export function parseMermaidFlowchart(source: string): ParsedFlowchart {
  const rawLines = source.replace(/\r\n/g, '\n').split('\n')
  let direction: FlowchartDirection = 'TD'
  const nodeMap = new Map<string, FlowchartNode>()
  const edges: FlowchartEdge[] = []
  const subgraphs: FlowchartSubgraph[] = []
  const subgraphStack: FlowchartSubgraph[] = []
  let headerSeen = false
  let subgraphCounter = 0

  const ensureNode = (token: string): FlowchartNode | undefined => {
    const parsed = parseNodeToken(token)
    if (parsed === undefined) return undefined
    const activeSubgraph = subgraphStack[subgraphStack.length - 1]
    const existing = nodeMap.get(parsed.id)
    if (existing !== undefined) {
      if (parsed.label !== undefined) existing.label = parsed.label
      if (parsed.shape !== undefined) existing.shape = parsed.shape
      if (activeSubgraph !== undefined && existing.subgraphId === undefined) {
        existing.subgraphId = activeSubgraph.id
        if (!activeSubgraph.nodeIds.includes(existing.id)) activeSubgraph.nodeIds.push(existing.id)
      }
      return existing
    }
    const created: FlowchartNode = {
      id: parsed.id,
      label: parsed.label ?? parsed.id,
      shape: parsed.shape ?? 'rect',
      ...(activeSubgraph !== undefined ? { subgraphId: activeSubgraph.id } : {}),
    }
    nodeMap.set(created.id, created)
    if (activeSubgraph !== undefined && !activeSubgraph.nodeIds.includes(created.id)) {
      activeSubgraph.nodeIds.push(created.id)
    }
    return created
  }

  for (const rawLine of rawLines) {
    const stripped = rawLine.replace(/%%.*$/, '').trim()
    if (stripped === '') continue

    // Split semicolon-separated statements on one line when safe.
    const statements = stripped.split(/;\s*/).filter(s => s.trim() !== '')
    for (const stmt of statements) {
      if (!headerSeen) {
        const header = /^(?:flowchart|graph)(?:\s+(TB|TD|BT|RL|LR))?\b/i.exec(stmt)
        if (header !== null) {
          headerSeen = true
          if (header[1] !== undefined) {
            direction = header[1].toUpperCase() as FlowchartDirection
          }
          continue
        }
      }

      if (/^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(stmt)) {
        const dirMatch = /^direction\s+(TB|TD|BT|RL|LR)\b/i.exec(stmt)
        if (dirMatch !== null && subgraphStack.length === 0) {
          direction = dirMatch[1]!.toUpperCase() as FlowchartDirection
        }
        continue
      }

      const subMatch = /^subgraph\s+(.+)$/i.exec(stmt)
      if (subMatch !== null) {
        const body = subMatch[1]!.trim()
        const idTitle = /^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/.exec(body)
        const id = idTitle !== null ? idTitle[1]! : `sg_${++subgraphCounter}`
        const title = idTitle !== null ? unquoteLabel(idTitle[2]!) : unquoteLabel(body)
        const sg: FlowchartSubgraph = { id, title, nodeIds: [] }
        subgraphs.push(sg)
        subgraphStack.push(sg)
        continue
      }

      if (/^end$/i.test(stmt)) {
        subgraphStack.pop()
        continue
      }

      const edgeMatch = EDGE_RE.exec(stmt)
      if (edgeMatch !== null) {
        const leftRaw = edgeMatch[1]!.trim()
        const solidInlineLabel = edgeMatch[2]
        const dashedInlineLabel = edgeMatch[3]
        const thickInlineLabel = edgeMatch[4]
        const arrow = edgeMatch[5]
        const pipeLabel = edgeMatch[6]
        const rightRaw = edgeMatch[7]!.trim()

        let style: FlowchartEdge['style'] = 'solid'
        if (dashedInlineLabel !== undefined || arrow === '-.->') style = 'dashed'
        else if (thickInlineLabel !== undefined || arrow === '==>') style = 'thick'

        const label = (solidInlineLabel ?? dashedInlineLabel ?? thickInlineLabel ?? pipeLabel)?.trim()
        const leftTokens = leftRaw.split(/\s*&\s*/)
        const rightTokens = rightRaw.split(/\s*&\s*/)

        for (const lt of leftTokens) {
          const fromNode = ensureNode(lt)
          if (fromNode === undefined) continue
          for (const rt of rightTokens) {
            const toNode = ensureNode(rt)
            if (toNode === undefined) continue
            edges.push({
              from: fromNode.id,
              to: toNode.id,
              ...(label !== undefined && label !== '' ? { label: unquoteLabel(label) } : {}),
              style,
            })
          }
        }
        continue
      }

      ensureNode(stmt)
    }
  }

  const nodes = [...nodeMap.values()]
  if (!headerSeen || nodes.length === 0) {
    return {
      kind: 'flowchart',
      direction,
      nodes,
      edges,
      subgraphs,
      fallbackReason: 'Unsupported or empty Mermaid flowchart syntax',
    }
  }
  return { kind: 'flowchart', direction, nodes, edges, subgraphs }
}

const DAY_MS = 86_400_000

function parseIsoDay(raw: string): number | undefined {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.trim())
  if (m === null) return undefined
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS)
}

function formatIsoDay(dayIndex: number): string {
  const d = new Date(dayIndex * DAY_MS)
  const y = String(d.getUTCFullYear())
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseDurationDays(raw: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([dwmh])$/i.exec(raw.trim())
  if (m === null) return undefined
  const n = Number(m[1])
  const unit = m[2]!.toLowerCase()
  if (unit === 'd') return Math.max(0, Math.round(n))
  if (unit === 'w') return Math.max(1, Math.round(n * 7))
  if (unit === 'm') return Math.max(1, Math.round(n * 30))
  if (unit === 'h') return Math.max(1, Math.ceil(n / 24))
  return undefined
}

const KNOWN_GANTT_TAGS = new Set(['done', 'active', 'crit', 'milestone', 'vert'])

/**
 * Lightweight zero-dependency parser for Mermaid `gantt` syntax.
 */
export function parseMermaidGantt(source: string): ParsedGantt {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  let headerSeen = false
  let title: string | undefined
  let dateFormat = 'YYYY-MM-DD'
  let currentSection = 'General'
  const sections: string[] = []
  const tasks: GanttTask[] = []
  const tasksById = new Map<string, GanttTask>()

  const todayDay = Math.floor(Date.UTC(
    new Date().getUTCFullYear(),
    new Date().getUTCMonth(),
    new Date().getUTCDate(),
  ) / DAY_MS)
  let cursorDay = todayDay
  let seq = 0

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, '').trim()
    if (line === '') continue
    if (!headerSeen) {
      if (/^gantt\b/i.test(line)) {
        headerSeen = true
        continue
      }
    }
    const titleMatch = /^title\s+(.+)$/i.exec(line)
    if (titleMatch !== null) {
      title = titleMatch[1]!.trim()
      continue
    }
    const fmtMatch = /^dateFormat\s+(.+)$/i.exec(line)
    if (fmtMatch !== null) {
      dateFormat = fmtMatch[1]!.trim()
      continue
    }
    if (/^(?:axisFormat|excludes|todayMarker|tickInterval|weekday|click)\b/i.test(line)) {
      continue
    }
    const secMatch = /^section\s+(.+)$/i.exec(line)
    if (secMatch !== null) {
      currentSection = secMatch[1]!.trim()
      if (!sections.includes(currentSection)) sections.push(currentSection)
      continue
    }

    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) continue
    const label = line.slice(0, colonIdx).trim()
    const metaRaw = line.slice(colonIdx + 1).trim()
    const tokens = metaRaw.split(',').map(t => t.trim()).filter(t => t !== '')

    const tags: string[] = []
    let taskId: string | undefined
    let startDay: number | undefined
    let endDay: number | undefined
    let durationDays: number | undefined

    for (const token of tokens) {
      const lower = token.toLowerCase()
      if (KNOWN_GANTT_TAGS.has(lower)) {
        tags.push(lower)
        continue
      }
      const afterMatch = /^after\s+(.+)$/i.exec(token)
      if (afterMatch !== null) {
        const refIds = afterMatch[1]!.trim().split(/\s+/)
        let latestEnd: number | undefined
        for (const refId of refIds) {
          const ref = tasksById.get(refId)
          if (ref !== undefined) {
            latestEnd = latestEnd === undefined ? ref.endDay : Math.max(latestEnd, ref.endDay)
          }
        }
        if (latestEnd !== undefined) startDay = latestEnd
        continue
      }
      const parsedDate = parseIsoDay(token)
      if (parsedDate !== undefined) {
        if (startDay === undefined) startDay = parsedDate
        else endDay = parsedDate
        continue
      }
      const parsedDur = parseDurationDays(token)
      if (parsedDur !== undefined) {
        durationDays = parsedDur
        continue
      }
      if (taskId === undefined && /^[A-Za-z0-9_.-]+$/.test(token)) {
        taskId = token
      }
    }

    const milestone = tags.includes('milestone')
    const resolvedStart = startDay ?? cursorDay
    const resolvedEnd = endDay !== undefined
      ? Math.max(resolvedStart, endDay)
      : milestone
        ? resolvedStart
        : resolvedStart + Math.max(1, durationDays ?? 1)
    cursorDay = Math.max(resolvedStart, resolvedEnd)

    if (!sections.includes(currentSection)) sections.push(currentSection)
    const id = taskId ?? `task_${++seq}`
    const task: GanttTask = {
      id,
      section: currentSection,
      label,
      tags,
      startDay: resolvedStart,
      endDay: resolvedEnd,
      startDateStr: formatIsoDay(resolvedStart),
      endDateStr: formatIsoDay(resolvedEnd),
      milestone,
    }
    tasks.push(task)
    tasksById.set(id, task)
  }

  if (!headerSeen || tasks.length === 0) {
    return {
      kind: 'gantt',
      ...(title !== undefined ? { title } : {}),
      dateFormat,
      sections,
      tasks,
      minDay: todayDay,
      maxDay: todayDay + 1,
      fallbackReason: 'Unsupported or empty Mermaid gantt syntax',
    }
  }

  let minDay = tasks[0]!.startDay
  let maxDay = tasks[0]!.endDay
  for (const t of tasks) {
    if (t.startDay < minDay) minDay = t.startDay
    if (t.endDay > maxDay) maxDay = t.endDay
  }
  if (maxDay <= minDay) maxDay = minDay + 1

  return {
    kind: 'gantt',
    ...(title !== undefined ? { title } : {}),
    dateFormat,
    sections,
    tasks,
    minDay,
    maxDay,
  }
}
