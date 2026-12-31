import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { ProductPanel, Requirement } from '../types.ts'

export const MANAGED_BLOCK_BEGIN = '<!-- dsh-workspace-hub:begin -->'
export const MANAGED_BLOCK_END = '<!-- dsh-workspace-hub:end -->'

export type ManagedBlockUpsertResult =
  | { status: 'created' | 'updated' | 'appended'; content: string }
  | { status: 'skipped-malformed-markers'; warning: string }

/**
 * Idempotently upsert the controlled marker block while preserving every byte
 * outside the markers untouched. Aborts safely when markers are incomplete or malformed.
 */
export function upsertManagedBlock(existing: string | null, innerMarkdown: string): ManagedBlockUpsertResult {
  const normalizedInner = innerMarkdown.trim()
  const block = `${MANAGED_BLOCK_BEGIN}\n${normalizedInner}\n${MANAGED_BLOCK_END}`

  if (existing === null) {
    return { status: 'created', content: `${block}\n` }
  }

  const beginMatches = [...existing.matchAll(new RegExp(escapeRegExp(MANAGED_BLOCK_BEGIN), 'g'))]
  const endMatches = [...existing.matchAll(new RegExp(escapeRegExp(MANAGED_BLOCK_END), 'g'))]

  if (beginMatches.length === 0 && endMatches.length === 0) {
    if (existing.length === 0) {
      return { status: 'created', content: `${block}\n` }
    }
    const separator = existing.endsWith('\n\n')
      ? ''
      : existing.endsWith('\n')
        ? '\n'
        : '\n\n'
    return { status: 'appended', content: `${existing}${separator}${block}\n` }
  }

  if (beginMatches.length !== 1 || endMatches.length !== 1) {
    return {
      status: 'skipped-malformed-markers',
      warning: `AGENTS.md contains incomplete or duplicate workspace-hub markers (begin=${beginMatches.length}, end=${endMatches.length}); skipped overwrite to protect user content.`,
    }
  }

  const beginIndex = beginMatches[0]!.index!
  const endIndex = endMatches[0]!.index!
  if (endIndex < beginIndex) {
    return {
      status: 'skipped-malformed-markers',
      warning: 'AGENTS.md has end marker before begin marker; skipped overwrite to protect user content.',
    }
  }

  const before = existing.slice(0, beginIndex)
  const after = existing.slice(endIndex + MANAGED_BLOCK_END.length)
  return {
    status: 'updated',
    content: `${before}${block}${after}`,
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * Render the controlled block for `panelRoot/AGENTS.md`.
 * Invariant: `panel.namingRule` is NEVER written here; it is injected dynamically at runtime.
 */
export function renderPanelAgentsBlock(panel: ProductPanel, activeRequirements: readonly Requirement[]): string {
  const lines: string[] = [
    `## Workspace Hub · 产品面板：${panel.name}`,
    '',
    `- **面板 ID**：\`${panel.id}\``,
    `- **面板根目录**：\`${panel.panelRoot}\``,
    '',
    '### 预注册子项目池',
    '',
  ]

  if (panel.projects.length === 0) {
    lines.push('_当前尚未登记子项目。_')
  } else {
    lines.push('| 项目 ID | 名称 | 本地路径 | 标签 | 备注 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const p of panel.projects) {
      const tags = p.tags !== undefined && p.tags.length > 0 ? p.tags.join(', ') : '-'
      const note = p.note !== undefined && p.note !== '' ? p.note : '-'
      lines.push(
        `| \`${escapeCell(p.id)}\` | ${escapeCell(p.name)} | \`${escapeCell(p.path)}\` | ${escapeCell(tags)} | ${escapeCell(note)} |`,
      )
    }
  }

  lines.push('', '### 进行中的需求', '')
  if (activeRequirements.length === 0) {
    lines.push('_当前没有进行中的需求。_')
  } else {
    lines.push('| 需求 ID | 标题 | 目录相对路径 | 关联子项目 |')
    lines.push('| --- | --- | --- | --- |')
    for (const req of activeRequirements) {
      const rel = relative(panel.panelRoot, req.dirPath).replace(/\\/g, '/') || '.'
      const projNames = req.projects.length > 0
        ? req.projects.map(p => p.nameSnapshot).join(', ')
        : '-'
      lines.push(
        `| \`${escapeCell(req.id)}\` | ${escapeCell(req.title)} | \`${escapeCell(rel)}\` | ${escapeCell(projNames)} |`,
      )
    }
  }

  lines.push(
    '',
    '### Agent 工具指引',
    '',
    '- 可调用 `panel_overview` 查看面板、子项目池、需求与会话结构。',
    '- 可调用 `requirement_create` / `requirement_update` / `requirement_session_bind` 管理需求工作区与会话归属。',
  )
  return lines.join('\n')
}

/**
 * Render the controlled block for `<reqDir>/AGENTS.md`.
 * Explicitly reminds the Agent to inspect each attached sub-project's own AGENTS.md before editing,
 * because DSH 0.4 only auto-loads AGENTS.md from the main directory.
 */
export function renderRequirementAgentsBlock(panel: ProductPanel, req: Requirement): string {
  const lines: string[] = [
    `## Workspace Hub · 需求：${req.title}`,
    '',
    `- **所属产品面板**：${panel.name} (\`${panel.id}\`)`,
    `- **需求 ID**：\`${req.id}\``,
    `- **需求状态**：\`${req.status}\``,
    `- **公共产物目录（主目录）**：\`${req.dirPath}\``,
  ]
  if (req.description !== undefined && req.description.trim() !== '') {
    lines.push(`- **需求说明**：${req.description.trim()}`)
  }
  if (req.worktreeMode.enabled) {
    lines.push(`- **工作树模式**：已开启（默认分支 \`${req.worktreeMode.defaultBranch ?? '-'}\`）`)
  }

  lines.push('', '### 关联附属子项目', '')
  if (req.projects.length === 0) {
    lines.push('_当前未挂载附属子项目。_')
  } else if (req.projects.some(p => p.worktree !== undefined)) {
    lines.push('| 子项目 | 当前挂载路径 | 工作树分支 | 基线分支 | 主仓路径 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const p of req.projects) {
      lines.push(
        `| ${escapeCell(p.nameSnapshot)} (\`${escapeCell(p.projectId)}\`) | \`${escapeCell(p.mountedPath)}\` | ${p.worktree ? `\`${escapeCell(p.worktree.branch)}\`` : '-'} | ${p.worktree ? `\`${escapeCell(p.worktree.baseBranch)}\`` : '-'} | \`${escapeCell(p.repoPath)}\` |`,
      )
    }
  } else {
    lines.push('| 子项目 | 当前挂载路径 |')
    lines.push('| --- | --- |')
    for (const p of req.projects) {
      lines.push(`| ${escapeCell(p.nameSnapshot)} (\`${escapeCell(p.projectId)}\`) | \`${escapeCell(p.mountedPath)}\` |`)
    }
  }

  lines.push(
    '',
    '### 跨仓规范与公共产物约定',
    '',
    '- **附属子项目规范提示**：DSH 0.4 多目录工作区仅自动加载当前主目录的 `AGENTS.md`。在修改任一附属子项目代码前，请先查阅对应挂载目录下的 `AGENTS.md`（若存在）以遵守该仓库独立规范。',
    '- **公共产物落盘**：PRD、接口契约、联调记录等跨仓公共文档默认保存于当前需求目录（主目录）。',
    '- **流程图与甘特图**：若产出跨项目 Mermaid 流程图（`flowchart`）或排期甘特图（`gantt`），建议保存为 `.mmd` 或 `.md` 文件并调用 `requirement_update` 登记至 `planArtifacts`，即可在 Workspace Hub 流程图视图中直接可视化预览。',
  )
  return lines.join('\n')
}

async function writeControlledAgentsMd(
  dirPath: string,
  innerMarkdown: string,
  onWarning?: (msg: string) => void,
): Promise<ManagedBlockUpsertResult> {
  await mkdir(dirPath, { recursive: true })
  const filePath = join(dirPath, 'AGENTS.md')
  let existing: string | null = null
  try {
    existing = await readFile(filePath, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
  const result = upsertManagedBlock(existing, innerMarkdown)
  if (result.status === 'skipped-malformed-markers') {
    onWarning?.(`${filePath}: ${result.warning}`)
    return result
  }
  if (existing !== result.content) {
    await writeFile(filePath, result.content, 'utf8')
  }
  return result
}

export async function syncPanelAgentsMd(
  panel: ProductPanel,
  allRequirements: readonly Requirement[],
  onWarning?: (msg: string) => void,
): Promise<ManagedBlockUpsertResult> {
  const activeReqs = allRequirements.filter(r => r.panelId === panel.id && r.status === 'active')
  const inner = renderPanelAgentsBlock(panel, activeReqs)
  return writeControlledAgentsMd(panel.panelRoot, inner, onWarning)
}

export async function syncRequirementAgentsMd(
  panel: ProductPanel,
  req: Requirement,
  onWarning?: (msg: string) => void,
): Promise<ManagedBlockUpsertResult> {
  const inner = renderRequirementAgentsBlock(panel, req)
  return writeControlledAgentsMd(req.dirPath, inner, onWarning)
}
