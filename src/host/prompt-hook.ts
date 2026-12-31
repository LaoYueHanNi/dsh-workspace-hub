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
      `当前会话关联任务 ID：${taskId}（尚未加载完整任务详情，可先调用 \`task_ready\` 查看目标与验收标准）。`,
      '完成任务后请务必调用 `task_handoff` 写回结构化交付回执（`summary`、`verification`、`artifacts`、`completedCriteriaIndices`）。',
    ]
  }

  const lines: string[] = [
    `当前绑定任务：${task.id} — ${task.title}（状态：${task.status}，revision：${task.revision}）`,
  ]
  const trimmedDesc = task.description?.trim()
  if (trimmedDesc !== undefined && trimmedDesc !== '') {
    lines.push(`任务目标：${trimmedDesc}`)
  }

  if (task.acceptanceCriteria.length > 0) {
    const pendingCriteria = task.acceptanceCriteria
      .map((criterion, index) => ({ index, text: criterion.text, done: criterion.done }))
      .filter(item => !item.done)
    if (pendingCriteria.length > 0) {
      lines.push('未完成验收条款：')
      for (const item of pendingCriteria) {
        lines.push(`- [${item.index}] ${item.text}`)
      }
    } else {
      lines.push(`验收条款：全部 ${task.acceptanceCriteria.length} 条已勾选完成。`)
    }
  }

  if (task.writeScopes.length > 0) {
    lines.push(`建议修改范围（writeScopes）：${task.writeScopes.join('、')}`)
  }

  lines.push(
    '完成后请调用 `task_handoff` 标记状态（`done` / `in_review` / `blocked`）并写回结构化交付回执（`summary`、`verification`、`artifacts` 及已完成的 `completedCriteriaIndices`）。',
  )
  return lines
}

function formatCompactTaskSummary(summary: RequirementTaskSummary): string {
  if (summary.total === 0) {
    return '当前任务 DAG 摘要：暂无持久化任务（可用 `task_upsert` 拆解无环任务图）。'
  }
  const parts = [
    `总计 ${summary.total}`,
    `Ready ${summary.ready}`,
    `进行中 ${summary.inProgress}`,
    `待验收 ${summary.inReview}`,
    `阻塞 ${summary.blocked}`,
    `已完成 ${summary.done}`,
  ]
  if (summary.canceled > 0) {
    parts.push(`已取消 ${summary.canceled}`)
  }
  return `当前任务 DAG 摘要：${parts.join('｜')}（调用 \`task_ready\` 查看就绪任务明细）。`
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
      '[Workspace Hub · 面板立项与命名规则]',
      `当前会话隶属产品面板「${panel.name}」（面板 ID：${panel.id}，根目录：${panel.panelRoot}）。`,
      '在讨论立项、建议需求名称、生成需求目录名或调用 `requirement_create` 创建需求时，请严格遵守以下规则：',
      trimmedRule,
      '若产出跨项目执行流程图或阶段排期，请使用标准 Mermaid（flowchart / gantt）语法并保存到需求目录，同时调用 `requirement_update` 登记到 `planArtifacts`。',
    ].join('\n')
  }

  return [
    '[Workspace Hub · 面板命名规则参考]',
    `所属产品面板「${panel.name}」（根目录：${panel.panelRoot}）的立项与命名规则如下，统筹拆分需求、命名任务或规范产物时请遵守：`,
    trimmedRule,
  ].join('\n')
}

/**
 * Role 1: Always-on shaping mainline for panel discussion sessions.
 * Guides scoping, deduplication, requirement creation, and initial task DAG setup without coding.
 */
export function buildPanelDiscussionMainlinePromptText(panel: ProductPanel): string {
  return [
    '[Workspace Hub · 面板讨论会话主线]',
    `当前会话是产品面板「${panel.name}」（面板 ID：${panel.id}，根目录：${panel.panelRoot}）的立项塑形讨论会话，不是编码开发会话。`,
    '本会话的主线任务是完成需求塑形立项，并留下结构化可交接的方案与初始任务骨架：',
    '1. 先调用 `panel_overview` 查看预注册子项目池、进行中需求与跨仓碰撞告警，避免重复立项。',
    '2. 收敛目标、范围、约束与验收标准后，及时调用 `requirement_create`（`panelId` 可省略，默认取当前面板；默认初始状态 `shaping`），通过 `projectIds` 绑定涉及的项目，并将分析结论写入 `description`（可同时通过 `initialTasks` 落盘初始任务，或随后用 `task_upsert` 补充无环任务 DAG）。',
    '3. 若目标需求已存在，用 `requirement_update` 补齐描述、优先级、标签、增删关联项目或登记 `planArtifacts`，并用 `task_upsert` 维护任务骨架；不要反复空谈而不落地。',
    '4. 产出补充流程图或排期时，使用标准 Mermaid（flowchart / gantt）语法保存到需求目录，并调用 `requirement_update` 登记到 `planArtifacts`。',
    '5. 立项与初始任务就绪后，提示用户进入该需求的统筹或子项目会话继续实施；本会话严禁直接修改业务代码、建分支、提交、部署或运行开发类技能流程。',
    '会话中加载的开发、部署、提交类技能仅作为领域知识参考，不改变本会话主线；不要以「缺少任务编号/分支名」等理由推迟创建需求或绑定项目。',
  ].join('\n')
}

/**
 * Role 2: Always-on coordinator mainline for requirement coordinator sessions,
 * paired with a compact cached task DAG counter summary (never full task bodies).
 */
export function buildRequirementCoordinatorPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  taskSummary: RequirementTaskSummary,
): string {
  const projectList = requirement.projects.length === 0
    ? '当前没有关联子项目。'
    : `关联子项目：${requirement.projects
      .map(project =>
        project.worktree !== undefined
          ? `${project.nameSnapshot}（${project.mountedPath}，Worktree 分支：${project.worktree.branch}）`
          : `${project.nameSnapshot}（${project.mountedPath}）`,
      )
      .join('、')}。`

  return [
    '[Workspace Hub · 需求统筹会话主线]',
    `当前会话是产品面板「${panel.name}」需求「${requirement.title}」（需求 ID：${requirement.id}，当前阶段：${requirement.status}）的统筹会话，该需求已经立项。`,
    `主目录是需求公共产物目录：${requirement.dirPath}；该需求工作区同时挂载全部关联子项目。${projectList}`,
    formatCompactTaskSummary(taskSummary),
    '本会话主线是围绕该需求做跨项目方案统筹、任务 DAG 编排与交付收口：',
    '1. 维护结构化任务图：用 `task_ready` 查看就绪/阻塞任务与写作用域冲突提示，用 `task_upsert` 拆解或调整任务与 `blockedBy` 依赖，在任务完成后通过 `task_handoff` 沉淀验收结论。',
    '2. 用 `requirement_update` 同步需求描述、阶段（`triage`/`shaping`/`in_progress`/`in_review`/`completed`/`canceled`）、关联项目与 `planArtifacts`；不要重复创建已有需求，也不要跨范围处理无关需求。',
    '3. 需要实施具体子项目任务时，优先通过 `session_create` / `session_send` 按波次派发给项目聚焦或派生子会话（写明任务 ID、目标、验收条款与 `writeScopes`），再汇总回执；若在本会话直接修改代码，先读取对应项目的 `AGENTS.md` 并严守关联项目边界。',
    '4. 跨仓联调验收通过后，调用 `requirement_update` 将阶段推进至 `in_review` 或 `completed`（保守生命周期，不会自动销毁工作区或工作树）。',
  ].join('\n')
}

/**
 * Role 3: Scoped project-focus contract for requirement project-focus sessions.
 * Includes the bound `WorkTask` target, unfinished acceptance criteria, and `writeScopes` when present.
 */
export function buildProjectFocusPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  project: RequirementProjectRef | undefined,
  taskId?: string,
  task?: WorkTask,
): string {
  const projectLine = project === undefined
    ? '本会话是需求下的项目聚焦会话。'
    : project.worktree !== undefined
      ? `本会话唯一附属的项目目录是「${project.nameSnapshot}」（项目 ID：${project.projectId}，Worktree 路径：${project.mountedPath}，分支：${project.worktree.branch}）；严守单项目边界，不要处理需求内其他子项目。`
      : `本会话唯一附属的项目目录是「${project.nameSnapshot}」（项目 ID：${project.projectId}，目录：${project.mountedPath}）；严守单项目边界，不要处理需求内其他子项目。`

  const lines = [
    '[Workspace Hub · 项目聚焦契约]',
    `当前会话属于产品面板「${panel.name}」的需求「${requirement.title}」（需求 ID：${requirement.id}，阶段：${requirement.status}）。`,
    `本会话的主目录（起始目录）是需求公共产物目录：${requirement.dirPath}（需求 AGENTS.md 与共享文档所在）。`,
    projectLine,
  ]

  if (taskId !== undefined) {
    lines.push(...formatTaskContractLines(taskId, task))
  } else {
    lines.push('如需查看或回写所属需求的任务进度，可调用 `task_ready` / `task_handoff`。')
  }

  lines.push(
    '跨项目改动、需求拆分或需要其他子项目上下文时，请交由需求统筹会话或派生子会话处理；修改代码前先阅读该项目目录的 `AGENTS.md`，完成后汇报改动范围与验证结果。',
  )
  return lines.join('\n')
}

/**
 * Role 4 (V2 addition): Lightweight contract header for requirement derived sub-sessions.
 * Gives derived sessions requirement scope, shared artifact path, optional task contract, and handoff rules.
 */
export function buildDerivedSessionPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  project: RequirementProjectRef | undefined,
  taskId?: string,
  task?: WorkTask,
): string {
  const lines = [
    '[Workspace Hub · 派生任务契约]',
    `当前会话是产品面板「${panel.name}」需求「${requirement.title}」（需求 ID：${requirement.id}，阶段：${requirement.status}）下的派生子会话。`,
    `需求公共产物目录：${requirement.dirPath}（共享方案、契约文档与 .workspace-hub/tasks.jsonl 所在）。`,
  ]

  if (project !== undefined) {
    lines.push(
      `关联子项目：「${project.nameSnapshot}」（项目 ID：${project.projectId}，路径：${project.mountedPath}）。`,
    )
  }

  if (taskId !== undefined) {
    lines.push(...formatTaskContractLines(taskId, task))
  } else {
    lines.push('若本派生会话对应具体任务，请先通过 `task_ready` 确认上下文，并在完成时调用 `task_handoff` 写回结果。')
  }

  lines.push(
    '请聚焦被派发的子目标，修改仓库前先阅读对应目录的 `AGENTS.md`；完成后向父/统筹会话简明汇报改动文件、验证命令结果与遗留风险。',
  )
  return lines.join('\n')
}

/**
 * Resolve the dynamic mainline/role framing for all 4 Workspace Hub session roles:
 * `panel-discussion`, `requirement/coordinator`, `requirement/project-focus`, and `requirement/derived`.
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

  if (record.role === 'coordinator') {
    const taskSummary = deps.taskStore.getCachedSummary(requirement.id)
    return buildRequirementCoordinatorPromptText(panel, requirement, taskSummary)
  }

  const project = record.projectId === undefined
    ? undefined
    : requirement.projects.find(p => p.projectId === record.projectId)
  const task = record.taskId === undefined
    ? undefined
    : deps.taskStore.getCachedTasks(requirement.id)?.find(t => t.id === record.taskId)

  if (record.role === 'project-focus') {
    return buildProjectFocusPromptText(panel, requirement, project, record.taskId, task)
  }

  if (record.role === 'derived') {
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

  if (record.scope === 'requirement' && record.role === 'coordinator') {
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
 * Register Workspace Hub's 4-role dynamic context and naming-rule providers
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
