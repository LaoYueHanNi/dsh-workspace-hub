import { describe, expect, it } from 'vitest'
import {
  detectMermaidKind,
  extractMermaidBlocks,
  parseMermaidFlowchart,
  parseMermaidGantt,
} from '../src/shared/mermaid.ts'

describe('V2 zero-dependency Mermaid parser (flowchart & gantt + graceful fallback)', () => {
  it('extracts flowchart and gantt blocks from markdown and .mmd files while ignoring unsupported diagrams', () => {
    const md = [
      '# Plan',
      '```mermaid',
      'sequenceDiagram',
      '  A->>B: ping',
      '```',
      '```mermaid',
      'flowchart LR',
      '  A[PRD] --> B[API]',
      '```',
      '```mermaid',
      'gantt',
      '  title Release Plan',
      '  section Phase 1',
      '  Backend :a1, 2026-12-30, 3d',
      '```',
    ].join('\n')

    const blocks = extractMermaidBlocks(md, 'plan.md')
    expect(blocks).toHaveLength(2)
    expect(blocks[0]?.kind).toBe('flowchart')
    expect(blocks[1]?.kind).toBe('gantt')
    expect(blocks[1]?.title).toBe('Release Plan')

    const raw = extractMermaidBlocks('graph TD\n  Start --> Done', 'flow.mmd')
    expect(raw).toHaveLength(1)
    expect(raw[0]?.kind).toBe('flowchart')
    expect(detectMermaidKind('pie title Pets\n "Dogs" : 10')).toBeUndefined()
    expect(detectMermaidKind('erDiagram\n  A ||--o{ B : has')).toBeUndefined()
  })

  it('parses flowchart direction, node shapes, dashed edges, labels, and subgraphs', () => {
    const parsed = parseMermaidFlowchart([
      'flowchart LR',
      '  subgraph API[Backend]',
      '    A([Design]) --> B{Reviewed?}',
      '    B -->|Yes| C[Implement API]',
      '  end',
      '  C -.->|Notify| D[(Web Client)]',
    ].join('\n'))

    expect(parsed.fallbackReason).toBeUndefined()
    expect(parsed.direction).toBe('LR')
    expect(parsed.nodes.map(n => n.id)).toEqual(['A', 'B', 'C', 'D'])
    expect(parsed.nodes.find(n => n.id === 'B')?.shape).toBe('diamond')
    expect(parsed.nodes.find(n => n.id === 'D')?.shape).toBe('cylinder')
    expect(parsed.subgraphs).toHaveLength(1)
    expect(parsed.subgraphs[0]?.title).toBe('Backend')
    expect(parsed.edges).toHaveLength(3)
    expect(parsed.edges[2]?.style).toBe('dashed')
    expect(parsed.edges[2]?.label).toBe('Notify')
  })

  it('parses gantt sections, dates, durations, after dependencies, and milestones', () => {
    const parsed = parseMermaidGantt([
      'gantt',
      '  title Weather Alert Rollout',
      '  dateFormat YYYY-MM-DD',
      '  section Backend',
      '  Schema design :done, s1, 2026-12-30, 2d',
      '  Push API      :active, s2, after s1, 3d',
      '  section Frontend',
      '  UI integration :crit, f1, after s2, 2d',
      '  Launch         :milestone, m1, after f1, 0d',
    ].join('\n'))

    expect(parsed.fallbackReason).toBeUndefined()
    expect(parsed.title).toBe('Weather Alert Rollout')
    expect(parsed.sections).toEqual(['Backend', 'Frontend'])
    expect(parsed.tasks).toHaveLength(4)
    expect(parsed.tasks[1]?.startDateStr).toBe('2027-01-01')
    expect(parsed.tasks[1]?.endDateStr).toBe('2027-01-04')
    expect(parsed.tasks[3]?.milestone).toBe(true)
    expect(parsed.maxDay).toBeGreaterThan(parsed.minDay)
  })

  it('returns fallbackReason cleanly for out-of-scope, invalid, or empty diagrams', () => {
    expect(parseMermaidFlowchart('not valid mermaid').fallbackReason).toBeDefined()
    expect(parseMermaidFlowchart('sequenceDiagram\n  A->>B: hi').fallbackReason).toBeDefined()
    expect(parseMermaidGantt('gantt\n  title Empty').fallbackReason).toBeDefined()
  })
})
