import z from '@deepseek-ai/schemastery'
import { HubDomainError } from '../host/errors.ts'
import type {
  CreatePanelInput,
  CreateRequirementInput,
  CreateWorkTaskInput,
  HubRpcAction,
  HubRpcOptionalPayloadAction,
  HubRpcPayloadMap,
  HubRpcRequest,
  PlanArtifactKind,
  PriorityLevel,
  RegisteredProjectInput,
  RequirementPlanRef,
  RequirementStatus,
  TaskDispatchInput,
  TaskHandoffInput,
  UpdatePanelInput,
  UpdateRequirementInput,
  UpsertWorkTaskItem,
  WorkTaskAcceptanceCriterion,
  WorkTaskStatus,
} from './types.ts'

// ---- Primitive Schemastery building blocks ----

const stringSchema = z.string().required()
const booleanSchema = z.boolean().required()
const naturalSchema = z.natural().required()

const requirementStatusSchema = z.union([
  z.const('triage'),
  z.const('shaping'),
  z.const('in_progress'),
  z.const('in_review'),
  z.const('completed'),
  z.const('canceled'),
]).required()

const priorityLevelSchema = z.union([
  z.const('urgent'),
  z.const('high'),
  z.const('medium'),
  z.const('low'),
]).required()

const workTaskStatusSchema = z.union([
  z.const('pending'),
  z.const('in_progress'),
  z.const('done'),
  z.const('canceled'),
]).required()

const handoffStatusSchema = z.union([
  z.const('done'),
  z.const('blocked'),
]).required()

const planArtifactKindSchema = z.union([
  z.const('flowchart'),
  z.const('gantt'),
  z.const('mixed'),
]).required()

const dirModeSchema = z.union([
  z.const('auto'),
  z.const('custom'),
  z.const('existing'),
]).required()

const bindActionSchema = z.union([
  z.const('bind'),
  z.const('unbind'),
]).required()

const worktreeInspectModeSchema = z.union([
  z.const('enable'),
  z.const('clean'),
  z.const('status'),
]).required()

const registeredProjectSchema = z.object({
  id: z.string(),
  name: z.string().required(),
  path: z.string().required(),
  tags: z.array(z.string()),
  note: z.string(),
})

const planArtifactRefSchema = z.object({
  relativePath: z.string().required(),
  kind: planArtifactKindSchema,
  title: z.string(),
})

const acceptanceCriterionSchema = z.object({
  text: z.string().required(),
  done: z.boolean(),
})

const createWorkTaskSchema = z.object({
  id: z.string(),
  title: z.string().required(),
  description: z.string(),
  status: workTaskStatusSchema,
  priority: priorityLevelSchema,
  projectId: z.string(),
  blockedBy: z.array(z.string()),
  writeScopes: z.array(z.string()),
  acceptanceCriteria: z.array(acceptanceCriterionSchema),
  blockedReason: z.string(),
})

const upsertWorkTaskItemSchema = z.object({
  id: z.string(),
  expectedRevision: z.natural(),
  title: z.string(),
  description: z.union([z.string(), z.const(null)]),
  status: workTaskStatusSchema,
  priority: z.union([priorityLevelSchema, z.const(null)]),
  projectId: z.union([z.string(), z.const(null)]),
  blockedBy: z.array(z.string()),
  writeScopes: z.array(z.string()),
  acceptanceCriteria: z.array(acceptanceCriterionSchema),
  blockedReason: z.union([z.string(), z.const(null)]),
})

/**
 * Declarative Schemastery payload schema registry covering every V2 RPC action.
 * Exported for introspection, documentation, and testing; runtime validation executes
 * via `validateRpcRequest` / `safeValidateRpcRequest` with strict non-null/non-empty checks.
 */
export const RPC_PAYLOAD_SCHEMAS: Readonly<Record<HubRpcAction, unknown>> = {
  'state.get': z.object({}),
  'panel.create': z.object({
    name: z.string().required(),
    panelRoot: z.string().required(),
    projects: z.array(registeredProjectSchema),
    namingRule: z.string(),
    wipLimit: z.natural(),
  }),
  'panel.update': z.object({
    panelId: z.string().required(),
    name: z.string(),
    panelRoot: z.string(),
    projects: z.array(registeredProjectSchema),
    namingRule: z.string(),
    wipLimit: z.natural(),
  }),
  'panel.delete': z.object({
    panelId: z.string().required(),
  }),
  'panel.discussionSession': z.object({
    panelId: z.string().required(),
    title: z.string(),
  }),
  'requirement.create': z.object({
    panelId: z.string().required(),
    title: z.string().required(),
    description: z.string(),
    status: requirementStatusSchema,
    priority: priorityLevelSchema,
    tags: z.array(z.string()),
    dirMode: dirModeSchema,
    dirName: z.string(),
    existingDirPath: z.string(),
    projectIds: z.array(z.string()),
    enableWorktree: z.boolean(),
    branchName: z.string(),
    baseBranches: z.dict(z.string()),
    initialTasks: z.array(createWorkTaskSchema),
  }),
  'requirement.update': z.object({
    requirementId: z.string().required(),
    title: z.string(),
    description: z.union([z.string(), z.const(null)]),
    status: requirementStatusSchema,
    priority: z.union([priorityLevelSchema, z.const(null)]),
    tags: z.array(z.string()),
    addProjectIds: z.array(z.string()),
    removeProjectIds: z.array(z.string()),
    planArtifacts: z.array(planArtifactRefSchema),
  }),
  'requirement.delete': z.object({
    requirementId: z.string().required(),
  }),
  'requirement.rebuildWorkspace': z.object({
    requirementId: z.string().required(),
  }),
  'requirement.inspectHealth': z.object({
    requirementId: z.string().required(),
  }),
  'requirement.inspectChanges': z.object({
    requirementId: z.string().required(),
  }),
  'task.list': z.object({
    requirementId: z.string().required(),
    projectId: z.string(),
    onlyReady: z.boolean(),
  }),
  'task.upsert': z.object({
    requirementId: z.string().required(),
    items: z.array(upsertWorkTaskItemSchema).required(),
  }),
  'task.delete': z.object({
    requirementId: z.string().required(),
    taskId: z.string().required(),
  }),
  'task.handoff': z.object({
    requirementId: z.string().required(),
    taskId: z.string().required(),
    expectedRevision: z.natural(),
    status: handoffStatusSchema,
    summary: z.string().required(),
    verification: z.string(),
    artifacts: z.array(z.string()),
    completedCriteriaIndices: z.array(z.natural()),
  }),
  'task.dispatch': z.object({
    requirementId: z.string().required(),
    taskIds: z.array(z.string()).required(),
    autoPrompt: z.boolean().required(),
    customPromptPrefix: z.string(),
    reassign: z.boolean(),
  }),
  'session.create': z.object({
    requirementId: z.string().required(),
    projectId: z.string(),
    taskId: z.string(),
    title: z.string(),
  }),
  'session.bind': z.object({
    requirementId: z.string(),
    sessionId: z.string().required(),
    action: bindActionSchema,
    projectId: z.union([z.string(), z.const(null)]),
    taskId: z.union([z.string(), z.const(null)]),
  }),
  'session.archive': z.object({
    requirementId: z.string().required(),
    stopActivity: z.boolean(),
  }),
  'session.unarchive': z.object({
    requirementId: z.string().required(),
    batchId: z.string(),
  }),
  'worktree.inspect': z.object({
    mode: worktreeInspectModeSchema,
    requirementId: z.string(),
    panelId: z.string(),
    projectIds: z.array(z.string()),
    branchName: z.string(),
  }),
  'worktree.enable': z.object({
    requirementId: z.string().required(),
    branchName: z.string().required(),
    baseBranches: z.dict(z.string()),
  }),
  'worktree.clean': z.object({
    requirementId: z.string().required(),
    force: z.boolean(),
    deleteManagedFocusWorkspaces: z.boolean(),
  }),
  'artifacts.list': z.object({
    requirementId: z.string().required(),
  }),
  'artifacts.read': z.object({
    requirementId: z.string().required(),
    relativePath: z.string().required(),
  }),
  'artifacts.create': z.object({
    requirementId: z.string().required(),
    relativePath: z.string().required(),
    content: z.string(),
    overwrite: z.boolean(),
  }),
  'host.directories': z.object({}),
}

const KNOWN_ACTIONS = new Set<string>(Object.keys(RPC_PAYLOAD_SCHEMAS))
const OPTIONAL_PAYLOAD_ACTIONS = new Set<HubRpcOptionalPayloadAction>(['state.get', 'host.directories'])

// ---- Strict Schemastery-backed helpers ----

type PathSegment = string | number

function fail(path: readonly PathSegment[], message: string): never {
  throw new z.ValidationError(message, { path: [...path] })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function expectObject(value: unknown, path: readonly PathSegment[]): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    fail(path, 'expected plain object')
  }
  return value
}

function runSchema<T>(
  schema: { readonly type: string },
  value: unknown,
  path: readonly PathSegment[],
): T {
  if (value === null || value === undefined) {
    fail(path, `expected non-null value but got ${String(value)}`)
  }
  const [resolved] = z.resolve(value, schema as Parameters<typeof z.resolve>[1], { path: [...path] })
  return resolved as T
}

function parseNonEmptyString(value: unknown, path: readonly PathSegment[]): string {
  const str = runSchema<string>(stringSchema, value, path)
  const trimmed = str.trim()
  if (trimmed === '') {
    fail(path, 'expected non-empty string')
  }
  return trimmed
}

function parseString(value: unknown, path: readonly PathSegment[]): string {
  return runSchema<string>(stringSchema, value, path)
}

function parseBoolean(value: unknown, path: readonly PathSegment[]): boolean {
  return runSchema<boolean>(booleanSchema, value, path)
}

function parseNatural(value: unknown, path: readonly PathSegment[]): number {
  const num = runSchema<number>(naturalSchema, value, path)
  if (!Number.isSafeInteger(num) || num < 0) {
    fail(path, `expected non-negative safe integer but got ${String(value)}`)
  }
  return num
}

function parseEnum<T extends string>(
  schema: { readonly type: string },
  value: unknown,
  path: readonly PathSegment[],
): T {
  return runSchema<T>(schema, value, path)
}

function parseArray<T>(
  value: unknown,
  path: readonly PathSegment[],
  itemParser: (item: unknown, itemPath: readonly PathSegment[]) => T,
  options: { nonEmpty?: boolean } = {},
): T[] {
  if (!Array.isArray(value)) {
    fail(path, 'expected array')
  }
  if (options.nonEmpty === true && value.length === 0) {
    fail(path, 'expected non-empty array')
  }
  return value.map((item, idx) => itemParser(item, [...path, idx]))
}

function parseStringDict(value: unknown, path: readonly PathSegment[]): Record<string, string> {
  const rec = expectObject(value, path)
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(rec)) {
    if (key.trim() === '') fail([...path, key], 'dictionary key must not be empty')
    out[key] = parseNonEmptyString(val, [...path, key])
  }
  return out
}

function parseOptional<T>(
  record: Record<string, unknown>,
  key: string,
  path: readonly PathSegment[],
  parser: (value: unknown, fieldPath: readonly PathSegment[]) => T,
): T | undefined {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined
  const raw = record[key]
  if (raw === undefined) return undefined
  return parser(raw, [...path, key])
}

function parseOptionalNullable<T>(
  record: Record<string, unknown>,
  key: string,
  path: readonly PathSegment[],
  parser: (value: unknown, fieldPath: readonly PathSegment[]) => T,
): { present: false } | { present: true; value: T | null } {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return { present: false }
  const raw = record[key]
  if (raw === undefined) return { present: false }
  if (raw === null) return { present: true, value: null }
  return { present: true, value: parser(raw, [...path, key]) }
}

function parseRegisteredProjectInput(value: unknown, path: readonly PathSegment[]): RegisteredProjectInput {
  const rec = expectObject(value, path)
  const id = parseOptional(rec, 'id', path, parseNonEmptyString)
  const name = parseNonEmptyString(rec.name, [...path, 'name'])
  const projPath = parseNonEmptyString(rec.path, [...path, 'path'])
  const tags = parseOptional(rec, 'tags', path, (v, p) => parseArray(v, p, parseNonEmptyString))
  const note = parseOptional(rec, 'note', path, parseString)
  return {
    ...(id !== undefined ? { id } : {}),
    name,
    path: projPath,
    ...(tags !== undefined ? { tags } : {}),
    ...(note !== undefined ? { note } : {}),
  }
}

function parsePlanArtifactRef(value: unknown, path: readonly PathSegment[]): RequirementPlanRef {
  const rec = expectObject(value, path)
  const relativePath = parseNonEmptyString(rec.relativePath, [...path, 'relativePath'])
  const kind = parseEnum<PlanArtifactKind>(planArtifactKindSchema, rec.kind, [...path, 'kind'])
  const title = parseOptional(rec, 'title', path, parseString)
  return {
    relativePath,
    kind,
    ...(title !== undefined ? { title } : {}),
  }
}

function parseAcceptanceCriterion(value: unknown, path: readonly PathSegment[]): WorkTaskAcceptanceCriterion {
  const rec = expectObject(value, path)
  const text = parseNonEmptyString(rec.text, [...path, 'text'])
  const done = parseOptional(rec, 'done', path, parseBoolean) ?? false
  return { text, done }
}

function parseCreateWorkTaskInput(value: unknown, path: readonly PathSegment[]): CreateWorkTaskInput {
  const rec = expectObject(value, path)
  const id = parseOptional(rec, 'id', path, parseNonEmptyString)
  const title = parseNonEmptyString(rec.title, [...path, 'title'])
  const description = parseOptional(rec, 'description', path, parseString)
  const status = parseOptional(rec, 'status', path, (v, p) => parseEnum<WorkTaskStatus>(workTaskStatusSchema, v, p))
  const priority = parseOptional(rec, 'priority', path, (v, p) => parseEnum<PriorityLevel>(priorityLevelSchema, v, p))
  const projectId = parseOptional(rec, 'projectId', path, parseNonEmptyString)
  const blockedBy = parseOptional(rec, 'blockedBy', path, (v, p) => parseArray(v, p, parseNonEmptyString))
  const writeScopes = parseOptional(rec, 'writeScopes', path, (v, p) => parseArray(v, p, parseNonEmptyString))
  const acceptanceCriteria = parseOptional(rec, 'acceptanceCriteria', path, (v, p) =>
    parseArray(v, p, parseAcceptanceCriterion),
  )
  const blockedReason = parseOptional(rec, 'blockedReason', path, parseString)

  return {
    ...(id !== undefined ? { id } : {}),
    title,
    ...(description !== undefined ? { description } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(blockedBy !== undefined ? { blockedBy } : {}),
    ...(writeScopes !== undefined ? { writeScopes } : {}),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(blockedReason !== undefined ? { blockedReason } : {}),
  }
}

function parseUpsertWorkTaskItem(value: unknown, path: readonly PathSegment[]): UpsertWorkTaskItem {
  const rec = expectObject(value, path)
  const id = parseOptional(rec, 'id', path, parseNonEmptyString)
  const expectedRevision = parseOptional(rec, 'expectedRevision', path, parseNatural)
  const title = parseOptional(rec, 'title', path, parseNonEmptyString)
  const description = parseOptionalNullable(rec, 'description', path, parseString)
  const status = parseOptional(rec, 'status', path, (v, p) => parseEnum<WorkTaskStatus>(workTaskStatusSchema, v, p))
  const priority = parseOptionalNullable(rec, 'priority', path, (v, p) =>
    parseEnum<PriorityLevel>(priorityLevelSchema, v, p),
  )
  const projectId = parseOptionalNullable(rec, 'projectId', path, parseNonEmptyString)
  const blockedBy = parseOptional(rec, 'blockedBy', path, (v, p) => parseArray(v, p, parseNonEmptyString))
  const writeScopes = parseOptional(rec, 'writeScopes', path, (v, p) => parseArray(v, p, parseNonEmptyString))
  const acceptanceCriteria = parseOptional(rec, 'acceptanceCriteria', path, (v, p) =>
    parseArray(v, p, parseAcceptanceCriterion),
  )
  const blockedReason = parseOptionalNullable(rec, 'blockedReason', path, parseString)

  if (id === undefined && title === undefined) {
    fail([...path, 'title'], 'title is required when creating a new task without id')
  }

  return {
    ...(id !== undefined ? { id } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description.present ? { description: description.value } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(priority.present ? { priority: priority.value } : {}),
    ...(projectId.present ? { projectId: projectId.value } : {}),
    ...(blockedBy !== undefined ? { blockedBy } : {}),
    ...(writeScopes !== undefined ? { writeScopes } : {}),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(blockedReason.present ? { blockedReason: blockedReason.value } : {}),
  }
}

// ---- Per-action payload validators ----

type PayloadValidator<A extends HubRpcAction> = (raw: unknown, path: readonly PathSegment[]) => HubRpcPayloadMap[A]

const PAYLOAD_VALIDATORS: { [A in HubRpcAction]: PayloadValidator<A> } = {
  'state.get': (raw, path) => {
    if (raw !== undefined) expectObject(raw, path)
    return {}
  },

  'panel.create': (raw, path): CreatePanelInput => {
    const rec = expectObject(raw, path)
    const name = parseNonEmptyString(rec.name, [...path, 'name'])
    const panelRoot = parseNonEmptyString(rec.panelRoot, [...path, 'panelRoot'])
    const projects = parseOptional(rec, 'projects', path, (v, p) => parseArray(v, p, parseRegisteredProjectInput))
    const namingRule = parseOptional(rec, 'namingRule', path, parseString)
    const wipLimit = parseOptional(rec, 'wipLimit', path, parseNatural)
    return {
      name,
      panelRoot,
      ...(projects !== undefined ? { projects } : {}),
      ...(namingRule !== undefined ? { namingRule } : {}),
      ...(wipLimit !== undefined ? { wipLimit } : {}),
    }
  },

  'panel.update': (raw, path): UpdatePanelInput => {
    const rec = expectObject(raw, path)
    const panelId = parseNonEmptyString(rec.panelId, [...path, 'panelId'])
    const name = parseOptional(rec, 'name', path, parseNonEmptyString)
    const panelRoot = parseOptional(rec, 'panelRoot', path, parseNonEmptyString)
    const projects = parseOptional(rec, 'projects', path, (v, p) => parseArray(v, p, parseRegisteredProjectInput))
    const namingRule = parseOptional(rec, 'namingRule', path, parseString)
    const wipLimit = parseOptional(rec, 'wipLimit', path, parseNatural)
    return {
      panelId,
      ...(name !== undefined ? { name } : {}),
      ...(panelRoot !== undefined ? { panelRoot } : {}),
      ...(projects !== undefined ? { projects } : {}),
      ...(namingRule !== undefined ? { namingRule } : {}),
      ...(wipLimit !== undefined ? { wipLimit } : {}),
    }
  },

  'panel.delete': (raw, path) => {
    const rec = expectObject(raw, path)
    return { panelId: parseNonEmptyString(rec.panelId, [...path, 'panelId']) }
  },

  'panel.discussionSession': (raw, path) => {
    const rec = expectObject(raw, path)
    const panelId = parseNonEmptyString(rec.panelId, [...path, 'panelId'])
    const title = parseOptional(rec, 'title', path, parseString)
    return {
      panelId,
      ...(title !== undefined ? { title } : {}),
    }
  },

  'requirement.create': (raw, path): CreateRequirementInput => {
    const rec = expectObject(raw, path)
    const panelId = parseNonEmptyString(rec.panelId, [...path, 'panelId'])
    const title = parseNonEmptyString(rec.title, [...path, 'title'])
    const description = parseOptional(rec, 'description', path, parseString)
    const status = parseOptional(rec, 'status', path, (v, p) =>
      parseEnum<RequirementStatus>(requirementStatusSchema, v, p),
    )
    const priority = parseOptional(rec, 'priority', path, (v, p) =>
      parseEnum<PriorityLevel>(priorityLevelSchema, v, p),
    )
    const tags = parseOptional(rec, 'tags', path, (v, p) => parseArray(v, p, parseNonEmptyString))
    const dirMode = parseOptional(rec, 'dirMode', path, (v, p) =>
      parseEnum<'auto' | 'custom' | 'existing'>(dirModeSchema, v, p),
    )
    const dirName = parseOptional(rec, 'dirName', path, parseString)
    const existingDirPath = parseOptional(rec, 'existingDirPath', path, parseString)
    const projectIds = parseOptional(rec, 'projectIds', path, (v, p) => parseArray(v, p, parseNonEmptyString)) ?? []
    const enableWorktree = parseOptional(rec, 'enableWorktree', path, parseBoolean)
    const branchName = parseOptional(rec, 'branchName', path, parseString)
    const baseBranches = parseOptional(rec, 'baseBranches', path, parseStringDict)
    const initialTasks = parseOptional(rec, 'initialTasks', path, (v, p) =>
      parseArray(v, p, parseCreateWorkTaskInput),
    )

    if (dirMode === 'custom' && (dirName === undefined || dirName.trim() === '')) {
      fail([...path, 'dirName'], 'dirName must be non-empty when dirMode is "custom"')
    }
    if (dirMode === 'existing' && (existingDirPath === undefined || existingDirPath.trim() === '')) {
      fail([...path, 'existingDirPath'], 'existingDirPath must be non-empty when dirMode is "existing"')
    }

    return {
      panelId,
      title,
      ...(description !== undefined ? { description } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(dirMode !== undefined ? { dirMode } : {}),
      ...(dirName !== undefined ? { dirName } : {}),
      ...(existingDirPath !== undefined ? { existingDirPath } : {}),
      projectIds,
      ...(enableWorktree !== undefined ? { enableWorktree } : {}),
      ...(branchName !== undefined ? { branchName } : {}),
      ...(baseBranches !== undefined ? { baseBranches } : {}),
      ...(initialTasks !== undefined ? { initialTasks } : {}),
    }
  },

  'requirement.update': (raw, path): UpdateRequirementInput => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const title = parseOptional(rec, 'title', path, parseNonEmptyString)
    const description = parseOptionalNullable(rec, 'description', path, parseString)
    const status = parseOptional(rec, 'status', path, (v, p) =>
      parseEnum<RequirementStatus>(requirementStatusSchema, v, p),
    )
    const priority = parseOptionalNullable(rec, 'priority', path, (v, p) =>
      parseEnum<PriorityLevel>(priorityLevelSchema, v, p),
    )
    const tags = parseOptional(rec, 'tags', path, (v, p) => parseArray(v, p, parseNonEmptyString))
    const addProjectIds = parseOptional(rec, 'addProjectIds', path, (v, p) =>
      parseArray(v, p, parseNonEmptyString),
    )
    const removeProjectIds = parseOptional(rec, 'removeProjectIds', path, (v, p) =>
      parseArray(v, p, parseNonEmptyString),
    )
    const planArtifacts = parseOptional(rec, 'planArtifacts', path, (v, p) =>
      parseArray(v, p, parsePlanArtifactRef),
    )

    return {
      requirementId,
      ...(title !== undefined ? { title } : {}),
      ...(description.present ? { description: description.value } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(priority.present ? { priority: priority.value } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(addProjectIds !== undefined ? { addProjectIds } : {}),
      ...(removeProjectIds !== undefined ? { removeProjectIds } : {}),
      ...(planArtifacts !== undefined ? { planArtifacts } : {}),
    }
  },

  'requirement.delete': (raw, path) => {
    const rec = expectObject(raw, path)
    return { requirementId: parseNonEmptyString(rec.requirementId, [...path, 'requirementId']) }
  },

  'requirement.rebuildWorkspace': (raw, path) => {
    const rec = expectObject(raw, path)
    return { requirementId: parseNonEmptyString(rec.requirementId, [...path, 'requirementId']) }
  },

  'requirement.inspectHealth': (raw, path) => {
    const rec = expectObject(raw, path)
    return { requirementId: parseNonEmptyString(rec.requirementId, [...path, 'requirementId']) }
  },

  'requirement.inspectChanges': (raw, path) => {
    const rec = expectObject(raw, path)
    return { requirementId: parseNonEmptyString(rec.requirementId, [...path, 'requirementId']) }
  },

  'task.list': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const projectId = parseOptional(rec, 'projectId', path, parseNonEmptyString)
    const onlyReady = parseOptional(rec, 'onlyReady', path, parseBoolean)
    return {
      requirementId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(onlyReady !== undefined ? { onlyReady } : {}),
    }
  },

  'task.upsert': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const items = parseArray(rec.items, [...path, 'items'], parseUpsertWorkTaskItem, { nonEmpty: true })
    return { requirementId, items }
  },

  'task.delete': (raw, path) => {
    const rec = expectObject(raw, path)
    return {
      requirementId: parseNonEmptyString(rec.requirementId, [...path, 'requirementId']),
      taskId: parseNonEmptyString(rec.taskId, [...path, 'taskId']),
    }
  },

  'task.handoff': (raw, path): TaskHandoffInput => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const taskId = parseNonEmptyString(rec.taskId, [...path, 'taskId'])
    const expectedRevision = parseOptional(rec, 'expectedRevision', path, parseNatural)
    const status = parseEnum<'done' | 'blocked'>(handoffStatusSchema, rec.status, [...path, 'status'])
    const summary = parseNonEmptyString(rec.summary, [...path, 'summary'])
    const verification = parseOptional(rec, 'verification', path, parseString)
    const artifacts = parseOptional(rec, 'artifacts', path, (v, p) => parseArray(v, p, parseNonEmptyString))
    const completedCriteriaIndices = parseOptional(rec, 'completedCriteriaIndices', path, (v, p) =>
      parseArray(v, p, parseNatural),
    )

    return {
      requirementId,
      taskId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      status,
      summary,
      ...(verification !== undefined ? { verification } : {}),
      ...(artifacts !== undefined ? { artifacts } : {}),
      ...(completedCriteriaIndices !== undefined ? { completedCriteriaIndices } : {}),
    }
  },

  'task.dispatch': (raw, path): TaskDispatchInput => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const taskIds = parseArray(rec.taskIds, [...path, 'taskIds'], parseNonEmptyString, { nonEmpty: true })
    const autoPrompt = parseBoolean(rec.autoPrompt, [...path, 'autoPrompt'])
    const customPromptPrefix = parseOptional(rec, 'customPromptPrefix', path, parseString)
    const reassign = parseOptional(rec, 'reassign', path, parseBoolean)
    return {
      requirementId,
      taskIds,
      autoPrompt,
      ...(customPromptPrefix !== undefined ? { customPromptPrefix } : {}),
      ...(reassign !== undefined ? { reassign } : {}),
    }
  },

  'session.create': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const projectId = parseOptional(rec, 'projectId', path, parseNonEmptyString)
    const taskId = parseOptional(rec, 'taskId', path, parseNonEmptyString)
    const title = parseOptional(rec, 'title', path, parseString)
    return {
      requirementId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(title !== undefined ? { title } : {}),
    }
  },

  'session.bind': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseOptional(rec, 'requirementId', path, parseNonEmptyString)
    const sessionId = parseNonEmptyString(rec.sessionId, [...path, 'sessionId'])
    const action = parseEnum<'bind' | 'unbind'>(bindActionSchema, rec.action, [...path, 'action'])
    const projectId = parseOptionalNullable(rec, 'projectId', path, parseNonEmptyString)
    const taskId = parseOptionalNullable(rec, 'taskId', path, parseNonEmptyString)

    if (action === 'bind' && requirementId === undefined) {
      fail([...path, 'requirementId'], 'requirementId is required when action is "bind"')
    }

    return {
      ...(requirementId !== undefined ? { requirementId } : {}),
      sessionId,
      action,
      ...(projectId.present ? { projectId: projectId.value } : {}),
      ...(taskId.present ? { taskId: taskId.value } : {}),
    }
  },

  'session.archive': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const stopActivity = parseOptional(rec, 'stopActivity', path, parseBoolean)
    return {
      requirementId,
      ...(stopActivity !== undefined ? { stopActivity } : {}),
    }
  },

  'session.unarchive': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const batchId = parseOptional(rec, 'batchId', path, parseNonEmptyString)
    return {
      requirementId,
      ...(batchId !== undefined ? { batchId } : {}),
    }
  },

  'worktree.inspect': (raw, path) => {
    const rec = expectObject(raw, path)
    const mode = parseEnum<'enable' | 'clean' | 'status'>(worktreeInspectModeSchema, rec.mode, [...path, 'mode'])
    const requirementId = parseOptional(rec, 'requirementId', path, parseNonEmptyString)
    const panelId = parseOptional(rec, 'panelId', path, parseNonEmptyString)
    const projectIds = parseOptional(rec, 'projectIds', path, (v, p) => parseArray(v, p, parseNonEmptyString))
    const branchName = parseOptional(rec, 'branchName', path, parseString)
    return {
      mode,
      ...(requirementId !== undefined ? { requirementId } : {}),
      ...(panelId !== undefined ? { panelId } : {}),
      ...(projectIds !== undefined ? { projectIds } : {}),
      ...(branchName !== undefined ? { branchName } : {}),
    }
  },

  'worktree.enable': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const branchName = parseNonEmptyString(rec.branchName, [...path, 'branchName'])
    const baseBranches = parseOptional(rec, 'baseBranches', path, parseStringDict)
    return {
      requirementId,
      branchName,
      ...(baseBranches !== undefined ? { baseBranches } : {}),
    }
  },

  'worktree.clean': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const force = parseOptional(rec, 'force', path, parseBoolean)
    const deleteManagedFocusWorkspaces = parseOptional(rec, 'deleteManagedFocusWorkspaces', path, parseBoolean)
    return {
      requirementId,
      ...(force !== undefined ? { force } : {}),
      ...(deleteManagedFocusWorkspaces !== undefined ? { deleteManagedFocusWorkspaces } : {}),
    }
  },

  'artifacts.list': (raw, path) => {
    const rec = expectObject(raw, path)
    return { requirementId: parseNonEmptyString(rec.requirementId, [...path, 'requirementId']) }
  },

  'artifacts.read': (raw, path) => {
    const rec = expectObject(raw, path)
    return {
      requirementId: parseNonEmptyString(rec.requirementId, [...path, 'requirementId']),
      relativePath: parseNonEmptyString(rec.relativePath, [...path, 'relativePath']),
    }
  },

  'artifacts.create': (raw, path) => {
    const rec = expectObject(raw, path)
    const requirementId = parseNonEmptyString(rec.requirementId, [...path, 'requirementId'])
    const relativePath = parseNonEmptyString(rec.relativePath, [...path, 'relativePath'])
    const content = parseOptional(rec, 'content', path, parseString)
    const overwrite = parseOptional(rec, 'overwrite', path, parseBoolean)
    return {
      requirementId,
      relativePath,
      ...(content !== undefined ? { content } : {}),
      ...(overwrite !== undefined ? { overwrite } : {}),
    }
  },

  'host.directories': (raw, path) => {
    if (raw !== undefined) expectObject(raw, path)
    return {}
  },
}

export type RpcValidationResult =
  | { ok: true; data: HubRpcRequest }
  | { ok: false; message: string; details: Record<string, unknown> }

/**
 * Validate an arbitrary parsed JSON request body against the V2 RPC contract without throwing.
 */
export function safeValidateRpcRequest(raw: unknown): RpcValidationResult {
  try {
    const data = validateRpcRequest(raw)
    return { ok: true, data }
  } catch (error: unknown) {
    if (error instanceof HubDomainError) {
      return {
        ok: false,
        message: error.message,
        details: error.details ?? {},
      }
    }
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      details: {},
    }
  }
}

/**
 * Strictly validate an incoming RPC JSON body using Schemastery schemas and field constraints.
 * Throws `HubDomainError('bad-request', 400, ...)` with structured field path details on failure.
 */
export function validateRpcRequest(raw: unknown): HubRpcRequest {
  if (!isPlainRecord(raw)) {
    throw new HubDomainError('bad-request', 400, 'RPC request body must be a JSON object', {
      path: [],
    })
  }

  const rawAction = raw.action
  if (typeof rawAction !== 'string' || rawAction.trim() === '') {
    throw new HubDomainError('bad-request', 400, 'RPC request requires a non-empty string "action"', {
      path: ['action'],
    })
  }

  if (!KNOWN_ACTIONS.has(rawAction)) {
    throw new HubDomainError('bad-request', 400, `Unsupported RPC action: "${rawAction}"`, {
      action: rawAction,
      path: ['action'],
    })
  }

  const action = rawAction as HubRpcAction
  const rawPayload = raw.payload

  if (OPTIONAL_PAYLOAD_ACTIONS.has(action as HubRpcOptionalPayloadAction) && rawPayload === undefined) {
    return { action } as HubRpcRequest
  }

  try {
    const validator = PAYLOAD_VALIDATORS[action] as (value: unknown, path: readonly PathSegment[]) => unknown
    const payload = validator(rawPayload, ['payload'])
    return { action, payload } as HubRpcRequest
  } catch (error: unknown) {
    if (z.ValidationError.is(error)) {
      const errPath = (error.options?.path ?? ['payload']).map(seg => String(seg))
      const fieldSegments = errPath[0] === 'payload' ? errPath.slice(1) : errPath
      const field = fieldSegments.length > 0 ? fieldSegments.join('.') : undefined
      throw new HubDomainError('bad-request', 400, `Invalid RPC payload for "${action}": ${error.message}`, {
        action,
        path: errPath,
        ...(field !== undefined ? { field } : {}),
      })
    }
    if (error instanceof HubDomainError) throw error
    throw new HubDomainError(
      'bad-request',
      400,
      `Invalid RPC payload for "${action}": ${error instanceof Error ? error.message : String(error)}`,
      { action },
    )
  }
}
