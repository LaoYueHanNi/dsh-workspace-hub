import type {
  DshCommandInvocationLike,
  DshCommandResultLike,
  DshCommandsLike,
  DshHostContextLike,
  HubRuntimeServices,
} from './contracts.ts'
import { isHubDomainError } from './errors.ts'
import { normalizeManagedSessionRole } from '../shared/session-tree.ts'
import type { WorkTaskView } from '../shared/types.ts'

function formatCommandError(error: unknown): DshCommandResultLike {
  if (isHubDomainError(error)) {
    return {
      kind: 'error',
      text: `[${error.code}] ${error.message}`,
    }
  }
  return {
    kind: 'error',
    text: error instanceof Error ? error.message : String(error),
  }
}

function formatTaskLine(
  task: WorkTaskView,
  projectNameById?: ReadonlyMap<string, string>,
): string {
  const scopeWarn = task.writeScopeWarnings.length > 0
    ? ` [改动范围重叠: ${task.writeScopeWarnings.map(w => `${w.taskId}:${w.scope}`).join(', ')}]`
    : ''
  const projLabel = task.projectId !== undefined
    ? (projectNameById?.get(task.projectId) ?? task.projectId)
    : undefined
  const proj = projLabel !== undefined ? ` (${projLabel})` : ''
  const blockers = task.unresolvedBlockers.length > 0
    ? ` [等 ${task.unresolvedBlockers.join(', ')} 完成]`
    : ''
  const stuck = task.blockedReason !== undefined && task.blockedReason.trim() !== ''
    ? ` [卡住: ${task.blockedReason.trim()}]`
    : ''
  return `- ${task.id} ${task.title}${proj} [rev ${task.revision}]${blockers}${stuck}${scopeWarn}`
}

function formatCollisionRequirements(
  requirementIds: readonly string[],
  reqTitleById: ReadonlyMap<string, string>,
): string {
  return requirementIds
    .map(id => {
      const title = reqTitleById.get(id)
      return title !== undefined ? `「${title}」` : id
    })
    .join('、')
}

/**
 * `/hub`: Zero-LLM overview of the calling session's Workspace Hub requirement or panel,
 * including stage, attached projects, main-repo collision alerts, and Ready tasks.
 */
export async function handleHubCommand(
  invocation: DshCommandInvocationLike,
  services: HubRuntimeServices,
): Promise<DshCommandResultLike> {
  try {
    const sessionId = invocation.agent.session?.id
    if (sessionId === undefined) {
      return {
        kind: 'success',
        text: '当前会话尚未绑定到 Workspace Hub 产品面板或需求。请在 Workspace Hub 工作台创建或绑定会话后再运行 `/hub`。',
      }
    }

    const snap = await services.getState()
    const record = snap.sessions[sessionId]
    if (record === undefined) {
      return {
        kind: 'success',
        text: '当前会话尚未绑定到 Workspace Hub 产品面板或需求。请在 Workspace Hub 工作台创建或绑定会话后再运行 `/hub`。',
      }
    }

    const panel = snap.panels.find(p => p.id === record.panelId)
    if (panel === undefined) {
      return {
        kind: 'error',
        text: `未找到会话绑定的产品面板（panelId: ${record.panelId}）。`,
      }
    }

    const reqTitleById = new Map(snap.requirements.map(r => [r.id, r.title]))
    const panelProjectNameById = new Map(panel.projects.map(p => [p.id, p.name]))

    if (record.scope === 'panel-discussion') {
      const panelReqs = snap.requirements.filter(r => r.panelId === panel.id)
      const activeReqs = panelReqs.filter(r => r.status !== 'completed' && r.status !== 'canceled')
      const inProgressCount = panelReqs.filter(r => r.status === 'in_progress').length
      const panelReqIds = new Set(panelReqs.map(r => r.id))
      const collisions = snap.repoCollisions.filter(c => c.requirementIds.some(id => panelReqIds.has(id)))

      const lines: string[] = [
        `## Workspace Hub · 面板「${panel.name}」`,
        `- 面板目录：${panel.panelRoot}`,
        `- 项目：${panel.projects.length} 个｜同时开发：${inProgressCount}${panel.wipLimit > 0 ? `/${panel.wipLimit}` : '（无上限）'}`,
      ]

      if (collisions.length > 0) {
        lines.push('', '### 仓库冲突')
        for (const col of collisions) {
          lines.push(`- ⚠ ${col.projectName} (${col.repoPath}) 正被多个需求直接修改：${formatCollisionRequirements(col.requirementIds, reqTitleById)}（建议开 Worktree）`)
        }
      }

      lines.push('', `### 活跃需求（${activeReqs.length}）`)
      if (activeReqs.length === 0) {
        lines.push('- 还没有活跃需求，讨论清楚后可调用 `requirement_create` 创建。')
      } else {
        for (const req of activeReqs) {
          const summary = snap.taskSummaries[req.id]
          const taskBadge = summary !== undefined && summary.total > 0
            ? `｜任务 ${summary.done}/${summary.total}（可开始 ${summary.ready}）`
            : ''
          lines.push(`- [${req.status}] ${req.title} (${req.id})${taskBadge}`)
        }
      }

      return { kind: 'success', text: lines.join('\n') }
    }

    const req = record.requirementId !== undefined
      ? snap.requirements.find(r => r.id === record.requirementId)
      : undefined
    if (req === undefined) {
      return {
        kind: 'error',
        text: `未找到会话绑定的需求（requirementId: ${String(record.requirementId)}）。`,
      }
    }

    const readySummary = await services.tasks.getReadySummary(req.id)
    const collisions = snap.repoCollisions.filter(c => c.requirementIds.includes(req.id))
    const { summary } = readySummary
    const reqProjectNameById = new Map<string, string>(panelProjectNameById)
    for (const proj of req.projects) {
      reqProjectNameById.set(proj.projectId, proj.nameSnapshot)
    }

    const lines: string[] = [
      `## Workspace Hub · 需求「${req.title}」(${req.id})`,
      `- 所属面板：${panel.name}｜阶段：${req.status}${req.priority !== undefined ? `｜优先级：${req.priority}` : ''}`,
      `- 会话角色：${normalizeManagedSessionRole(record)}${record.taskId !== undefined ? `｜绑定任务：${record.taskId}` : ''}`,
      `- 公共产物目录：${req.dirPath}`,
    ]

    if (req.projects.length > 0) {
      lines.push('', '### 关联子项目')
      for (const proj of req.projects) {
        const wtTag = proj.worktree !== undefined ? ` [Worktree: ${proj.worktree.branch}]` : ' [主仓直挂]'
        lines.push(`- ${proj.nameSnapshot}${wtTag} — ${proj.mountedPath}`)
      }
    } else {
      lines.push('', '### 关联子项目', '- 暂未挂载子项目')
    }

    if (collisions.length > 0) {
      lines.push('', '### 跨需求主仓碰撞告警')
      for (const col of collisions) {
        lines.push(`- ⚠ ${col.projectName} (${col.repoPath}) 同时被 ${formatCollisionRequirements(col.requirementIds, reqTitleById)} 挂载，建议开启 Worktree 隔离。`)
      }
    }

    lines.push(
      '',
      `### 任务进度（共 ${summary.total} 个｜可开始 ${summary.ready}｜进行中 ${summary.inProgress}｜卡住 ${summary.blocked}｜已完成 ${summary.done}）`,
    )

    if (readySummary.readyTasks.length === 0) {
      lines.push('- 当前没有可开始的任务。')
    } else {
      lines.push('可开始的任务：')
      for (const task of readySummary.readyTasks) {
        lines.push(formatTaskLine(task, reqProjectNameById))
      }
    }

    if (readySummary.inProgressTasks.length > 0) {
      lines.push('进行中任务：')
      for (const task of readySummary.inProgressTasks) {
        lines.push(formatTaskLine(task, reqProjectNameById))
      }
    }

    return { kind: 'success', text: lines.join('\n') }
  } catch (error: unknown) {
    return formatCommandError(error)
  }
}

/**
 * `/task`: Fast requirement task DAG command supporting:
 * - `/task` or `/task ready [projectId]`
 * - `/task done <taskId> [summary]`
 * - `/task add <title>`
 */
export async function handleTaskCommand(
  invocation: DshCommandInvocationLike,
  services: HubRuntimeServices,
): Promise<DshCommandResultLike> {
  try {
    const sessionId = invocation.agent.session?.id
    const record = sessionId !== undefined ? services.registry.getSnapshot().sessions[sessionId] : undefined
    if (record === undefined || record.scope !== 'requirement' || record.requirementId === undefined) {
      return {
        kind: 'error',
        text: '当前会话未绑定到任何 Workspace Hub 需求，无法执行 `/task` 命令。',
      }
    }

    const requirementId = record.requirementId
    const raw = invocation.rawInput.trim()

    const snap = services.registry.getSnapshot()
    const req = snap.requirements.find(r => r.id === requirementId)
    const projectNameById = new Map<string, string>()
    if (req !== undefined) {
      const panel = snap.panels.find(p => p.id === req.panelId)
      for (const p of panel?.projects ?? []) projectNameById.set(p.id, p.name)
      for (const p of req.projects) projectNameById.set(p.projectId, p.nameSnapshot)
    }

    if (raw === '' || raw === 'ready' || raw.startsWith('ready ')) {
      const rest = raw === '' || raw === 'ready' ? '' : raw.slice('ready'.length).trim()
      const projectArg = rest !== '' ? rest.split(/\s+/)[0] : undefined
      // Allow filtering by either projectId or project name.
      let projectId = projectArg
      if (projectArg !== undefined && req !== undefined && !projectNameById.has(projectArg)) {
        const byName = req.projects.find(p => p.nameSnapshot.toLowerCase() === projectArg.toLowerCase())
        if (byName !== undefined) projectId = byName.projectId
      }
      const readySummary = await services.tasks.getReadySummary(requirementId, projectId)
      const { summary } = readySummary
      const reqLabel = req !== undefined ? `「${req.title}」` : requirementId
      const projDisplay = projectId !== undefined ? (projectNameById.get(projectId) ?? projectId) : undefined

      const lines: string[] = [
        `## 任务清单（需求 ${reqLabel}${projDisplay !== undefined ? ` · 项目 ${projDisplay}` : ''}）`,
        `共 ${summary.total} 个｜可开始 ${summary.ready}｜进行中 ${summary.inProgress}｜卡住 ${summary.blocked}｜已完成 ${summary.done}`,
      ]

      if (readySummary.readyTasks.length > 0) {
        lines.push('', '### 可开始')
        for (const task of readySummary.readyTasks) {
          lines.push(formatTaskLine(task, projectNameById))
        }
      } else {
        lines.push('', '### 可开始', '- 还没有可开始的任务')
      }

      if (readySummary.inProgressTasks.length > 0) {
        lines.push('', '### 进行中')
        for (const task of readySummary.inProgressTasks) {
          lines.push(formatTaskLine(task, projectNameById))
        }
      }

      if (readySummary.blockedTasks.length > 0) {
        lines.push('', '### 卡住了 / 等依赖')
        for (const task of readySummary.blockedTasks) {
          lines.push(formatTaskLine(task, projectNameById))
        }
      }

      return { kind: 'success', text: lines.join('\n') }
    }

    if (raw === 'done' || raw.startsWith('done ')) {
      const rest = raw.slice('done'.length).trim()
      if (rest === '') {
        return {
          kind: 'error',
          text: '用法错误：请指定任务 ID，例如 `/task done T-1 完成接口联调`。',
        }
      }
      const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest)
      const taskId = match?.[1]
      if (taskId === undefined || taskId === '') {
        return {
          kind: 'error',
          text: '用法错误：请指定任务 ID，例如 `/task done T-1 完成接口联调`。',
        }
      }
      const summaryText = match?.[2]?.trim() || 'Completed via /task done command'

      const result = await services.tasks.handoffTask(
        {
          requirementId,
          taskId,
          status: 'done',
          summary: summaryText,
        },
        sessionId !== undefined ? { callerSessionId: sessionId } : undefined,
      )

      const lines: string[] = [
        `已完成任务 ${result.task.id}（${result.task.title}）。`,
        `完成说明：${summaryText}`,
      ]
      if (result.newlyReadyTasks.length > 0) {
        lines.push('', `新解锁 ${result.newlyReadyTasks.length} 个可开始的任务：`)
        for (const nextTask of result.newlyReadyTasks) {
          lines.push(formatTaskLine(nextTask, projectNameById))
        }
      } else {
        lines.push('没有新解锁的下游任务。')
      }

      return { kind: 'success', text: lines.join('\n') }
    }

    if (raw === 'add' || raw.startsWith('add ')) {
      const title = raw.slice('add'.length).trim()
      if (title === '') {
        return {
          kind: 'error',
          text: '用法错误：请提供任务标题，例如 `/task add 实现登录态刷新`。',
        }
      }

      const beforeIds = new Set((services.taskStore.getCachedTasks(requirementId) ?? []).map(t => t.id))
      const result = await services.tasks.upsertTasks({
        requirementId,
        items: [
          {
            title,
            ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
          },
        ],
      })

      const created = [...result.tasks].reverse().find(t => !beforeIds.has(t.id))
        ?? [...result.tasks].reverse().find(t => t.title === title)
        ?? result.tasks[result.tasks.length - 1]

      const detail = created !== undefined
        ? `${created.id} — ${created.title}${created.ready ? '（可开始）' : `（${created.status}）`}`
        : title

      return {
        kind: 'success',
        text: `已新增任务：${detail}（共 ${result.summary.total} 个任务，可开始 ${result.summary.ready} 个）。`,
      }
    }

    const unknownSub = raw.split(/\s+/)[0] ?? raw
    return {
      kind: 'error',
      text: `不支持的 /task 子命令 "${unknownSub}"。可用用法：/task ready | /task done <id> [summary] | /task add <title>`,
    }
  } catch (error: unknown) {
    return formatCommandError(error)
  }
}

function disposeHandle(handle: unknown): void {
  if (typeof handle === 'function') {
    ;(handle as () => void)()
    return
  }
  if (
    typeof handle === 'object'
    && handle !== null
    && 'dispose' in handle
    && typeof (handle as { dispose?: unknown }).dispose === 'function'
  ) {
    ;(handle as { dispose: () => void }).dispose()
  }
}

/**
 * Optionally register `/hub` and `/task` slash commands via `ctx.inject(['commands'], ...)`.
 * Degrades cleanly with zero errors when the host does not provide `commands`.
 */
export function registerSlashCommands(
  ctx: DshHostContextLike,
  services: HubRuntimeServices,
  onAvailabilityChange?: (available: boolean) => void,
): () => void {
  let disposed = false
  let available = false
  const activeDisposers = new Set<() => void>()

  const setAvailable = (next: boolean): void => {
    if (available === next) return
    available = next
    onAvailabilityChange?.(next)
  }

  const injectHandle = ctx.inject(['commands'], (cmdCtx) => {
    if (disposed) return
    const commands = cmdCtx.get('commands') as DshCommandsLike | undefined
    if (commands === undefined) return

    const disposeHub = commands.register({
      name: 'hub',
      description: 'Inspect the current Workspace Hub requirement or panel overview, repo collisions, and ready tasks.',
      handler: invocation => handleHubCommand(invocation, services),
    })

    const disposeTask = commands.register({
      name: 'task',
      description: 'Manage Workspace Hub tasks for the current requirement.',
      input: { hint: 'ready | done <id> [summary] | add <title>' },
      handler: invocation => handleTaskCommand(invocation, services),
    })

    let localDisposed = false
    const cleanup = (): void => {
      if (localDisposed) return
      localDisposed = true
      activeDisposers.delete(cleanup)
      for (const dispose of [disposeTask, disposeHub]) {
        try {
          dispose()
        } catch {
          // Ignore teardown errors during slash command disposal.
        }
      }
      if (activeDisposers.size === 0) {
        setAvailable(false)
      }
    }

    activeDisposers.add(cleanup)
    setAvailable(true)
    cmdCtx.effect(() => cleanup, 'workspace-hub: slash-commands')
  })

  return () => {
    if (disposed) return
    disposed = true
    for (const cleanup of [...activeDisposers]) {
      try {
        cleanup()
      } catch {
        // Ignore teardown errors during scope disposal.
      }
    }
    activeDisposers.clear()
    setAvailable(false)
    try {
      disposeHandle(injectHandle)
    } catch {
      // Ignore teardown errors from inject handle disposal.
    }
  }
}
