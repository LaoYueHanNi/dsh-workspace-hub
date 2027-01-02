import type {
  DshHostContextLike,
  DshPromptAssembleContextLike,
  DshSystemPromptServiceLike,
  RegistryStoreLike,
  TaskStoreLike,
} from './contracts.ts'
import type {
  ProductPanel,
  Requirement,
  RequirementProjectRef,
  RequirementTaskSummary,
  WorkTask,
} from '../shared/types.ts'
import { normalizeManagedSessionRole } from '../shared/session-tree.ts'
import { suggestNextStatus } from '../shared/workflow.ts'

export const SESSION_MAINLINE_CONTEXT_NAME = 'workspace-hub/session-mainline'
export const SESSION_MAINLINE_CONTEXT_ORDER = 440
export const NAMING_RULE_CONTEXT_NAME = 'workspace-hub/naming-rule'
export const NAMING_RULE_CONTEXT_ORDER = 450

export interface PromptHookDeps {
  readonly registry: RegistryStoreLike
  readonly taskStore: TaskStoreLike
}

function getSessionIdFromContext(context: DshPromptAssembleContextLike): string | undefined {
  return context.session?.id ?? context.agent?.session?.id ?? context.agent?.id
}

function formatTaskContractLines(taskId: string, task: WorkTask | undefined): string[] {
  if (task === undefined) {
    return [
      `关联任务 ID：${taskId}（尚未加载详情，可调用 \`task_ready\` 查看目标和验收标准）。`,
      '开始动手前先调用 `task_claim` 认领任务。',
      '完成后调用 `task_handoff`（status 为 `done` 或 `blocked`）写回完成说明、验证记录、相关文件和 `completedCriteriaIndices`。',
    ]
  }

  const lines: string[] = [
    `当前绑定任务：${task.id} — ${task.title}（状态：${task.status}，revision：${task.revision}）`,
  ]
  const trimmedDesc = task.description?.trim()
  if (trimmedDesc !== undefined && trimmedDesc !== '') {
    lines.push(`任务目标：${trimmedDesc}`)
  }

  if (task.blockedReason !== undefined && task.blockedReason.trim() !== '') {
    lines.push(`当前卡住原因：${task.blockedReason.trim()}`)
  }

  if (task.acceptanceCriteria.length > 0) {
    const pendingCriteria = task.acceptanceCriteria
      .map((criterion, index) => ({ index, text: criterion.text, done: criterion.done }))
      .filter(item => !item.done)
    if (pendingCriteria.length > 0) {
      lines.push('未完成验收标准：')
      for (const item of pendingCriteria) {
        lines.push(`- [${item.index}] ${item.text}`)
      }
    } else {
      lines.push(`验收标准：全部 ${task.acceptanceCriteria.length} 条已完成。`)
    }
  }

  if (task.writeScopes.length > 0) {
    lines.push(`建议改动范围（writeScopes）：${task.writeScopes.join('、')}`)
  }

  lines.push('开始动手前先调用 `task_claim` 认领任务。')
  lines.push(
    '完成后调用 `task_handoff`（status 为 `done` 或 `blocked`）写回完成说明（`summary`、`verification`、`artifacts` 和已完成的 `completedCriteriaIndices`）。',
  )
  return lines
}

function formatCompactTaskSummary(requirement: Requirement, summary: RequirementTaskSummary): string[] {
  if (summary.unavailable === true) {
    return ['当前任务摘要：需求目录暂时不可访问，无法读取任务列表。']
  }
  if (summary.total === 0) {
    return ['当前任务摘要：还没有任务（可用 `task_upsert` 拆分任务）。']
  }
  const parts = [
    `共 ${summary.total} 个`,
    `可开始 ${summary.ready}`,
    `进行中 ${summary.inProgress}`,
    `已完成 ${summary.done}`,
  ]
  if (summary.blocked > 0) {
    parts.push(`卡住 ${summary.blocked}`)
  }
  if (summary.canceled > 0) {
    parts.push(`已取消 ${summary.canceled}`)
  }

  const lines = [`当前任务摘要：${parts.join('｜')}（调用 \`task_ready\` 查看明细）。`]
  const suggestion = suggestNextStatus(requirement, summary)
  if (suggestion === 'in_review') {
    lines.push('建议：所有未取消的任务已完成，可调用 `requirement_update` 将阶段推进到 `in_review` 进入验收。')
  } else if (suggestion === 'in_progress') {
    lines.push('建议：已有可开始的任务，可调用 `requirement_update` 将阶段推进到 `in_progress` 开始开发。')
  }
  return lines
}

/**
 * Render optional panel naming-rule guidance injected for `panel-discussion`
 * and requirement `coordinator` sessions. Never written to `AGENTS.md`.
 */
export function buildNamingRulePromptText(
  panel: ProductPanel,
  mode: 'panel-discussion' | 'coordinator',
): string {
  const trimmedRule = panel.namingRule.trim()
  if (trimmedRule === '') return ''

  if (mode === 'panel-discussion') {
    return [
      '[Workspace Hub · 面板命名与立项约定]',
      `当前会话属于面板「${panel.name}」（ID：${panel.id}，目录：${panel.panelRoot}）。`,
      '讨论立项、命名需求、生成目录名或调用 `requirement_create` 时遵循以下约定：',
      trimmedRule,
      '若产出流程图或排期，使用标准 Mermaid（flowchart / gantt）保存到需求目录，并用 `requirement_update` 登记到 `planArtifacts`。',
    ].join('\n')
  }

  return [
    '[Workspace Hub · 面板命名与立项约定]',
    `所属面板「${panel.name}」（目录：${panel.panelRoot}）的约定如下，拆分任务或命名文件时遵循：`,
    trimmedRule,
  ].join('\n')
}

/**
 * Role 1: Always-on shaping mainline for panel discussion sessions.
 */
export function buildPanelDiscussionMainlinePromptText(panel: ProductPanel): string {
  return [
    '[Workspace Hub · 面板讨论会话]',
    `当前会话是面板「${panel.name}」（ID：${panel.id}，目录：${panel.panelRoot}）的讨论会话，用于梳理需求和立项，不负责写业务代码。`,
    '1. 先调用 `panel_overview` 查看项目列表、进行中需求和仓库冲突，避免重复立项。',
    '2. 明确目标、范围和验收标准后，调用 `requirement_create` 创建需求（可省略 `panelId`，默认状态为 `shaping`，可通过 `projectIds` 关联项目、通过 `initialTasks` 写入初始任务）。',
    '3. 若需求已存在，用 `requirement_update` 更新说明、优先级、标签、关联项目或 `planArtifacts`，用 `task_upsert` 维护任务。',
    '4. 若有流程图或排期，用 Mermaid（flowchart / gantt）保存到需求目录，并在 `requirement_update` 中登记 `planArtifacts`。',
    '5. 需求和初始任务建好后，引导用户进入该需求的统筹会话或项目会话继续开发。不要在本会话修改业务代码、建分支、提交或部署。',
  ].join('\n')
}

/**
 * Role 2: Always-on coordinator mainline for requirement coordinator sessions,
 * paired with a compact cached task counter summary and advisory stage hint.
 */
export function buildRequirementCoordinatorPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  taskSummary: RequirementTaskSummary,
): string {
  const projectList = requirement.projects.length === 0
    ? '当前没有关联项目。'
    : `关联项目：${requirement.projects
      .map(project =>
        project.worktree !== undefined
          ? `${project.nameSnapshot}（${project.mountedPath}，Worktree 分支：${project.worktree.branch}）`
          : `${project.nameSnapshot}（${project.mountedPath}）`,
      )
      .join('、')}。`

  return [
    '[Workspace Hub · 需求统筹会话]',
    `当前会话是面板「${panel.name}」需求「${requirement.title}」（ID：${requirement.id}，阶段：${requirement.status}）的统筹会话。`,
    `需求目录：${requirement.dirPath}。${projectList}`,
    ...formatCompactTaskSummary(requirement, taskSummary),
    '1. 用 `task_ready` 查看可开始、进行中和卡住的任务，用 `task_upsert` 拆分和更新任务（更新已有任务需带 `expectedRevision`），用 `task_handoff` 记录完成说明。',
    '2. 用 `requirement_update` 同步需求说明、阶段（`triage`/`shaping`/`in_progress`/`in_review`/`completed`/`canceled`）、关联项目和 `planArtifacts`。',
    '3. 派发任务一律用 `task_dispatch`（通过其派发的任务会在批次收齐、解锁下游任务或卡住时自动向本会话回传进展）；`session_create` / `session_send` 只用于和任务无关的临时协作。若直接改代码，先读对应项目的 `AGENTS.md`。',
    '4. 验收通过后，调用 `requirement_update` 将阶段推进到 `in_review` 或 `completed`（不会删除工作区或 Worktree）。',
  ].join('\n')
}

/**
 * Role 3: Scoped project-focus contract for requirement project-focus sessions.
 */
export function buildProjectFocusPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  project: RequirementProjectRef | undefined,
  taskId?: string,
  task?: WorkTask,
): string {
  const projectLine = project === undefined
    ? '本会话是需求下的项目会话。'
    : project.worktree !== undefined
      ? `本会话负责项目「${project.nameSnapshot}」（ID：${project.projectId}，Worktree：${project.mountedPath}，分支：${project.worktree.branch}）。只修改这个项目。`
      : `本会话负责项目「${project.nameSnapshot}」（ID：${project.projectId}，目录：${project.mountedPath}）。只修改这个项目。`

  const lines = [
    '[Workspace Hub · 项目会话]',
    `所属面板「${panel.name}」，需求「${requirement.title}」（ID：${requirement.id}，阶段：${requirement.status}）。`,
    `需求目录：${requirement.dirPath}（共享文档和需求 AGENTS.md 所在）。`,
    projectLine,
  ]

  if (taskId !== undefined) {
    lines.push(...formatTaskContractLines(taskId, task))
  } else {
    lines.push('开始动手前可调用 `task_ready` 查看任务，用 `task_claim` 认领，完成后用 `task_handoff` 提交完成说明。')
  }

  lines.push('跨项目改动交由统筹会话处理；改代码前先读该项目的 `AGENTS.md`，完成后汇报改动范围和验证结果。')
  return lines.join('\n')
}

/**
 * Role 4: Scoped task execution contract for requirement task sessions
 * (bound to a WorkTask without a single-project focus).
 */
export function buildTaskSessionPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  taskId?: string,
  task?: WorkTask,
): string {
  const projectList = requirement.projects.length === 0
    ? '当前需求没有关联项目，相关产物直接写入需求目录。'
    : `需求关联项目：${requirement.projects
      .map(project =>
        project.worktree !== undefined
          ? `${project.nameSnapshot}（${project.mountedPath}，Worktree 分支：${project.worktree.branch}）`
          : `${project.nameSnapshot}（${project.mountedPath}）`,
      )
      .join('、')}。`

  const lines = [
    '[Workspace Hub · 任务执行会话]',
    `当前会话是面板「${panel.name}」需求「${requirement.title}」（ID：${requirement.id}，阶段：${requirement.status}）的任务执行会话，只负责完成当前分配的任务。`,
    `需求目录：${requirement.dirPath}（共享文档和需求 AGENTS.md 所在）。${projectList}`,
  ]

  if (taskId !== undefined) {
    lines.push(...formatTaskContractLines(taskId, task))
  } else {
    lines.push('当前未绑定具体任务，开始动手前可先调用 `task_ready` 查看任务，用 `task_claim` 认领，完成后用 `task_handoff` 提交完成说明。')
  }

  lines.push(
    '职责边界：聚焦执行并验证当前任务；不要调用 `task_dispatch` 派发其他任务，不要调用 `requirement_update` 推进需求阶段，也不要越界处理其他无关任务。',
  )
  if (requirement.projects.length > 0) {
    lines.push('若改动代码，先读对应项目的 `AGENTS.md`，完成后汇报改动范围、验证结果和产出文件。')
  } else {
    lines.push('完成后汇报核心结论、验证方式和产出文件。')
  }
  return lines.join('\n')
}

/**
 * Role 5: Lightweight header for requirement derived sub-sessions.
 */
export function buildDerivedSessionPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  project: RequirementProjectRef | undefined,
  taskId?: string,
  task?: WorkTask,
): string {
  const lines = [
    '[Workspace Hub · 需求子会话]',
    `所属面板「${panel.name}」，需求「${requirement.title}」（ID：${requirement.id}，阶段：${requirement.status}）。`,
    `需求目录：${requirement.dirPath}（共享文档和 .workspace-hub/tasks.jsonl 所在）。`,
  ]

  if (project !== undefined) {
    lines.push(`关联项目：「${project.nameSnapshot}」（ID：${project.projectId}，目录：${project.mountedPath}）。`)
  }

  if (taskId !== undefined) {
    lines.push(...formatTaskContractLines(taskId, task))
  } else {
    lines.push('若对应具体任务，先调用 `task_ready` 和 `task_claim`，完成后调用 `task_handoff` 写回结果。')
  }

  lines.push('改代码前先读对应项目的 `AGENTS.md`，完成后向父会话简明汇报改动文件、验证结果和遗留问题。')
  return lines.join('\n')
}

/**
 * Resolve the dynamic mainline/role framing for all 5 Workspace Hub session roles:
 * `panel-discussion`, `requirement/coordinator`, `requirement/project-focus`,
 * `requirement/task`, and `requirement/derived`.
 */
export function resolveSessionMainlineContext(
  deps: PromptHookDeps,
  context: DshPromptAssembleContextLike,
): string {
  const sessionId = getSessionIdFromContext(context)
  if (sessionId === undefined) return ''

  const snapshot = deps.registry.getSnapshot()
  const record = snapshot.sessions[sessionId]
  if (record === undefined) return ''

  const panel = snapshot.panels.find(p => p.id === record.panelId)
  if (panel === undefined) return ''

  if (record.scope === 'panel-discussion') {
    return buildPanelDiscussionMainlinePromptText(panel)
  }

  if (record.scope !== 'requirement' || record.requirementId === undefined) {
    return ''
  }

  const requirement = snapshot.requirements.find(r => r.id === record.requirementId)
  if (requirement === undefined) return ''

  const effectiveRole = normalizeManagedSessionRole(record)

  if (effectiveRole === 'coordinator') {
    const taskSummary = deps.taskStore.getCachedSummary(requirement.id)
    return buildRequirementCoordinatorPromptText(panel, requirement, taskSummary)
  }

  const project = record.projectId === undefined
    ? undefined
    : requirement.projects.find(p => p.projectId === record.projectId)
  const task = record.taskId === undefined
    ? undefined
    : deps.taskStore.getCachedTasks(requirement.id)?.find(t => t.id === record.taskId)

  if (effectiveRole === 'project-focus') {
    return buildProjectFocusPromptText(panel, requirement, project, record.taskId, task)
  }

  if (effectiveRole === 'task') {
    return buildTaskSessionPromptText(panel, requirement, record.taskId, task)
  }

  if (effectiveRole === 'derived') {
    return buildDerivedSessionPromptText(panel, requirement, project, record.taskId, task)
  }

  return ''
}

/**
 * Resolve runtime naming-rule prompt text for `panel-discussion` and `coordinator` sessions.
 * Preserves literal `{{placeholders}}` via `interpolate: false`.
 */
export function resolveNamingRuleContext(
  registry: RegistryStoreLike,
  context: DshPromptAssembleContextLike,
): string {
  const sessionId = getSessionIdFromContext(context)
  if (sessionId === undefined) return ''

  const snapshot = registry.getSnapshot()
  const record = snapshot.sessions[sessionId]
  if (record === undefined) return ''

  const panel = snapshot.panels.find(p => p.id === record.panelId)
  if (panel === undefined || panel.namingRule.trim() === '') return ''

  if (record.scope === 'panel-discussion') {
    return buildNamingRulePromptText(panel, 'panel-discussion')
  }

  if (record.scope === 'requirement' && normalizeManagedSessionRole(record) === 'coordinator') {
    return buildNamingRulePromptText(panel, 'coordinator')
  }

  return ''
}

/**
 * Register both `interpolate: false` context providers directly on a `systemPrompt` service.
 */
export function registerPromptProvidersOnService(
  systemPrompt: DshSystemPromptServiceLike,
  deps: PromptHookDeps,
): () => void {
  const disposers: Array<() => void> = [
    systemPrompt.context({
      name: SESSION_MAINLINE_CONTEXT_NAME,
      order: SESSION_MAINLINE_CONTEXT_ORDER,
      interpolate: false,
      text: context => resolveSessionMainlineContext(deps, context),
    }),
    systemPrompt.context({
      name: NAMING_RULE_CONTEXT_NAME,
      order: NAMING_RULE_CONTEXT_ORDER,
      interpolate: false,
      text: context => resolveNamingRuleContext(deps.registry, context),
    }),
  ]

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Ignore teardown errors during prompt hook disposal.
      }
    }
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
 * Register Workspace Hub's 5-role dynamic context and naming-rule providers
 * via optional `ctx.inject(['systemPrompt'], ...)` with `interpolate: false`.
 */
export function registerPromptHooks(
  ctx: DshHostContextLike,
  deps: PromptHookDeps,
): () => void {
  let disposed = false
  const activeDisposers = new Set<() => void>()

  const injectHandle = ctx.inject(['systemPrompt'], (spCtx) => {
    if (disposed) return
    const systemPrompt = spCtx.get('systemPrompt') as DshSystemPromptServiceLike | undefined
    if (systemPrompt === undefined) return

    const disposeProviders = registerPromptProvidersOnService(systemPrompt, deps)
    const cleanup = (): void => {
      activeDisposers.delete(cleanup)
      disposeProviders()
    }
    activeDisposers.add(cleanup)
    spCtx.effect(() => cleanup, 'workspace-hub: session-mainline & naming-rule prompt contexts')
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
    try {
      disposeHandle(injectHandle)
    } catch {
      // Ignore teardown errors from inject handle disposal.
    }
  }
}
