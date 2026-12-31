import type {
  ProductPanel,
  Requirement,
  RequirementProjectRef,
  WorkspaceHubStore,
} from '../types.ts'

export const NAMING_RULE_CONTEXT_NAME = 'workspace-hub/naming-rule'
export const NAMING_RULE_CONTEXT_ORDER = 450
export const SESSION_MAINLINE_CONTEXT_NAME = 'workspace-hub/session-mainline'
export const SESSION_MAINLINE_CONTEXT_ORDER = 440

export interface PromptAssembleContextLike {
  readonly session?: { readonly id: string }
  readonly agent?: { readonly id: string; readonly session?: { readonly id: string } }
}

export interface SystemPromptServiceLike {
  context(definition: {
    readonly name: string
    readonly order: number
    readonly text: (context: PromptAssembleContextLike) => string
    readonly interpolate?: boolean
    readonly required?: boolean
  }): () => void
}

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
      '在讨论立项、建议需求名称、生成需求目录名或调用 requirement_create 创建需求时，请严格遵守以下规则：',
      trimmedRule,
      '若产出跨项目执行流程图或阶段排期，请使用标准 Mermaid（flowchart / gantt）语法并保存到需求目录，同时调用 requirement_update 登记到 planArtifacts。',
    ].join('\n')
  }

  return [
    '[Workspace Hub · 面板命名规则参考]',
    `所属产品面板「${panel.name}」（根目录：${panel.panelRoot}）的立项与命名规则如下，统筹拆分需求或规范产物命名时请遵守：`,
    trimmedRule,
  ].join('\n')
}

/**
 * Build the always-on task framing for a panel discussion session.
 * Unlike the panel naming rule, this is independent of user configuration: a
 * discussion session exists to turn analysis into a requirement with attached
 * projects, not to implement code or run development workflows.
 */
export function buildPanelDiscussionMainlinePromptText(panel: ProductPanel): string {
  return [
    '[Workspace Hub · 面板讨论会话主线]',
    `当前会话是产品面板「${panel.name}」（面板 ID：${panel.id}，根目录：${panel.panelRoot}）的立项讨论会话，不是编码开发会话。`,
    '本会话的主线任务是完成需求立项，并留下可交接的分析结论：',
    '1. 先了解并收敛需求：明确目标、范围、约束与验收标准；调用 `panel_overview` 查看预注册子项目池与进行中需求，避免重复创建。',
    '2. 及时调用 `requirement_create`（`panelId` 可省略，会自动取当前面板）创建需求，并在 `projectIds` 中绑定本次涉及的项目 ID；把已经分析出的范围、拆解与结论写入 `description`（可按规则传 `dirName`）。',
    '3. 若已有需求而不必新建，用 `requirement_update` 补齐 `description`、增删项目或登记 `planArtifacts`；不要在讨论会话里反复只讨论而不落需求。',
    '4. 产出流程图或排期时，使用标准 Mermaid（flowchart / gantt）语法保存到需求目录，并调用 `requirement_update` 登记到 `planArtifacts`。',
    '5. 需求与关联项目就绪后，告知用户进入该需求（统筹或子项目）会话继续开发或执行；本会话不要直接改业务代码、建分支、提交、部署或运行开发类技能流程。',
    '会话中加载的开发、部署、提交类技能仅作为领域知识参考，不改变本会话的主线；不要以「缺少任务编号/分支名」等理由推迟创建需求或绑定项目。',
  ].join('\n')
}

/**
 * Build the scoped framing for a requirement's project-focus session. The
 * session runs in the project's own workspace, so the requirement reference
 * and artifact directory have to be stated explicitly.
 */
export function buildProjectFocusPromptText(
  panel: ProductPanel,
  requirement: Requirement,
  project: RequirementProjectRef | undefined,
): string {
  const projectLine = project === undefined
    ? '本会话是需求下的项目聚焦会话。'
    : `本会话唯一附属的项目目录是「${project.nameSnapshot}」（项目 ID：${project.projectId}，目录：${project.mountedPath}）；不要处理需求内其他子项目。`
  return [
    '[Workspace Hub · 项目聚焦会话]',
    `当前会话属于产品面板「${panel.name}」的需求「${requirement.title}」（需求 ID：${requirement.id}）。`,
    `本会话的主目录（会话起始目录）是需求公共产物目录：${requirement.dirPath}（需求 AGENTS.md、流程图与共享文档所在）。`,
    projectLine,
    '跨项目改动、需求拆分或需要其他子项目上下文时，请交给需求统筹会话或派生子会话处理；完成后说明改动影响的项目与验证结果。',
  ].join('\n')
}

/**
 * Build the always-on mainline framing for a requirement coordinator session.
 * The requirement already exists here, so the session coordinates cross-project
 * work, keeps shared artifacts in the requirement directory, and delegates
 * project-scoped implementation instead of wandering into unrelated scope.
 */
export function buildRequirementCoordinatorPromptText(
  panel: ProductPanel,
  requirement: Requirement,
): string {
  const projectList = requirement.projects.length === 0
    ? '当前没有关联子项目。'
    : `关联子项目：${requirement.projects
      .map(project => `${project.nameSnapshot}（${project.mountedPath}）`)
      .join('、')}。`
  return [
    '[Workspace Hub · 需求统筹会话主线]',
    `当前会话是产品面板「${panel.name}」需求「${requirement.title}」（需求 ID：${requirement.id}）的统筹会话，该需求已经立项。`,
    `主目录是需求公共产物目录：${requirement.dirPath}；该需求工作区同时挂载全部关联子项目。${projectList}`,
    '本会话主线是围绕该需求做跨项目拆解、方案与进度统筹：',
    '1. 明确任务边界、依赖与验收标准，把跨项目方案、接口契约、联调记录等公共结论写入需求目录，必要时保存标准 Mermaid 文件并用 `requirement_update` 登记到 `planArtifacts`。',
    '2. 用 `requirement_update` 维护需求描述、状态与关联项目；不要重复创建已有需求（先看 `panel_overview` 或当前需求信息），不要处理与该需求无关的其他需求。',
    '3. 需要修改具体项目时，优先通过 `session_create` / `session_send` 把任务派发给项目聚焦会话或派生子会话（写清项目目录、目标与验证要求），再汇总结果；若在本会话直接修改，先读取对应项目的 `AGENTS.md`，改动不得超出已关联项目范围。',
    '4. 需求完成并验证后，用 `requirement_update` 将状态改为 `completed`；发现范围变化时及时同步需求描述与关联项目。',
  ].join('\n')
}

/**
 * Resolve the mandatory mainline framing for panel discussion sessions.
 */
export function resolveSessionMainlineContext(
  store: WorkspaceHubStore,
  context: PromptAssembleContextLike,
): string {
  const sessionId = context.session?.id ?? context.agent?.session?.id ?? context.agent?.id
  if (sessionId === undefined) return ''

  const record = store.sessions[sessionId]
  if (record === undefined) return ''

  const panel = store.panels.find(p => p.id === record.panelId)
  if (panel === undefined) return ''

  if (record.scope === 'panel-discussion') {
    return buildPanelDiscussionMainlinePromptText(panel)
  }
  if (record.scope === 'requirement' && record.role === 'project-focus' && record.requirementId !== undefined) {
    const requirement = store.requirements.find(r => r.id === record.requirementId)
    if (requirement === undefined) return ''
    const project = record.projectId === undefined
      ? undefined
      : requirement.projects.find(p => p.projectId === record.projectId)
    return buildProjectFocusPromptText(panel, requirement, project)
  }
  if (record.scope === 'requirement' && record.role === 'coordinator' && record.requirementId !== undefined) {
    const requirement = store.requirements.find(r => r.id === record.requirementId)
    if (requirement === undefined) return ''
    return buildRequirementCoordinatorPromptText(panel, requirement)
  }
  return ''
}

/**
 * Resolve runtime naming-rule prompt text for the given assembly context.
 * Only injects for `panel-discussion` sessions and requirement `coordinator` sessions.
 * Never mutates AGENTS.md on disk; respects KV Cache via DSH RuntimeContextProjection dedup.
 */
export function resolveNamingRuleContext(
  store: WorkspaceHubStore,
  context: PromptAssembleContextLike,
): string {
  const sessionId = context.session?.id ?? context.agent?.session?.id ?? context.agent?.id
  if (sessionId === undefined) return ''

  const record = store.sessions[sessionId]
  if (record === undefined) return ''

  const panel = store.panels.find(p => p.id === record.panelId)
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
 * Register the dynamic runtime prompt hook on `ctx.systemPrompt.context`.
 * Sets `interpolate: false` so user naming rules containing `{{placeholders}}` are preserved verbatim.
 */
export function registerNamingRulePromptHook(
  systemPrompt: SystemPromptServiceLike,
  getStore: () => WorkspaceHubStore,
): () => void {
  return systemPrompt.context({
    name: NAMING_RULE_CONTEXT_NAME,
    order: NAMING_RULE_CONTEXT_ORDER,
    interpolate: false,
    text: (context) => resolveNamingRuleContext(getStore(), context),
  })
}

/**
 * Register both dynamic prompt contexts: the always-on session mainline
 * framing and the optional panel naming rule. Disposes both together.
 */
export function registerWorkspaceHubPromptHooks(
  systemPrompt: SystemPromptServiceLike,
  getStore: () => WorkspaceHubStore,
): () => void {
  const disposers: Array<() => void> = []
  disposers.push(systemPrompt.context({
    name: SESSION_MAINLINE_CONTEXT_NAME,
    order: SESSION_MAINLINE_CONTEXT_ORDER,
    interpolate: false,
    text: context => resolveSessionMainlineContext(getStore(), context),
  }))
  disposers.push(systemPrompt.context({
    name: NAMING_RULE_CONTEXT_NAME,
    order: NAMING_RULE_CONTEXT_ORDER,
    interpolate: false,
    text: context => resolveNamingRuleContext(getStore(), context),
  }))
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}
