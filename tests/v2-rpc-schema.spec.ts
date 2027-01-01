import { describe, expect, it } from 'vitest'
import { HubDomainError } from '../src/host/errors.ts'
import {
  RPC_PAYLOAD_SCHEMAS,
  safeValidateRpcRequest,
  validateRpcRequest,
} from '../src/shared/rpc-schema.ts'
import type { HubRpcAction } from '../src/shared/types.ts'

const ALL_V2_ACTIONS: readonly HubRpcAction[] = [
  'state.get',
  'panel.create',
  'panel.update',
  'panel.delete',
  'panel.discussionSession',
  'requirement.create',
  'requirement.update',
  'requirement.delete',
  'requirement.rebuildWorkspace',
  'requirement.inspectHealth',
  'requirement.inspectChanges',
  'task.list',
  'task.upsert',
  'task.delete',
  'task.handoff',
  'task.dispatch',
  'session.create',
  'session.bind',
  'session.archive',
  'session.unarchive',
  'worktree.inspect',
  'worktree.enable',
  'worktree.clean',
  'artifacts.list',
  'artifacts.read',
  'artifacts.create',
  'host.directories',
]

describe('v2 Schemastery RPC validation', () => {
  it('registers schemas for every V2 RPC action', () => {
    expect(Object.keys(RPC_PAYLOAD_SCHEMAS).sort()).toEqual([...ALL_V2_ACTIONS].sort())
  })

  it('accepts valid payloads for all 27 RPC actions without auto-populating omitted optional fields', () => {
    const samples: unknown[] = [
      { action: 'state.get' },
      { action: 'state.get', payload: {} },
      {
        action: 'panel.create',
        payload: {
          name: 'Weather Suite',
          panelRoot: '/work/weather',
          projects: [{ name: 'api', path: '/repos/api', tags: ['backend'] }],
          namingRule: 'prefix with feat/',
          wipLimit: 3,
        },
      },
      { action: 'panel.update', payload: { panelId: 'p-1', wipLimit: 0 } },
      { action: 'panel.delete', payload: { panelId: 'p-1' } },
      { action: 'panel.discussionSession', payload: { panelId: 'p-1' } },
      {
        action: 'requirement.create',
        payload: {
          panelId: 'p-1',
          title: 'Quick requirement without projectIds',
        },
      },
      {
        action: 'requirement.create',
        payload: {
          panelId: 'p-1',
          title: 'Alert Push',
          status: 'shaping',
          priority: 'high',
          tags: ['p0'],
          dirMode: 'auto',
          projectIds: ['proj-1'],
          enableWorktree: true,
          branchName: 'feat/alert',
          baseBranches: { 'proj-1': 'main' },
          initialTasks: [
            {
              id: 'T-1',
              title: 'Define schema',
              writeScopes: ['src/shared'],
              acceptanceCriteria: [{ text: 'Typecheck passes' }],
            },
          ],
        },
      },
      {
        action: 'requirement.update',
        payload: {
          requirementId: 'req-1',
          status: 'in_progress',
          description: null,
          priority: null,
          planArtifacts: [{ relativePath: 'plan.mmd', kind: 'flowchart', title: 'Flow' }],
        },
      },
      { action: 'requirement.delete', payload: { requirementId: 'req-1' } },
      { action: 'requirement.rebuildWorkspace', payload: { requirementId: 'req-1' } },
      { action: 'requirement.inspectHealth', payload: { requirementId: 'req-1' } },
      { action: 'requirement.inspectChanges', payload: { requirementId: 'req-1' } },
      { action: 'task.list', payload: { requirementId: 'req-1', onlyReady: true } },
      {
        action: 'task.upsert',
        payload: {
          requirementId: 'req-1',
          items: [
            {
              id: 'T-1',
              expectedRevision: 2,
              description: null,
              priority: null,
              projectId: null,
              status: 'in_progress',
              acceptanceCriteria: [{ text: 'Unit tests pass', done: true }],
            },
            {
              title: 'New follow-up task',
              blockedBy: ['T-1'],
            },
          ],
        },
      },
      { action: 'task.delete', payload: { requirementId: 'req-1', taskId: 'T-1' } },
      {
        action: 'task.handoff',
        payload: {
          requirementId: 'req-1',
          taskId: 'T-1',
          expectedRevision: 3,
          status: 'done',
          summary: 'Implemented and verified',
          verification: 'pnpm test green',
          artifacts: ['docs/spec.md'],
          completedCriteriaIndices: [0, 1],
        },
      },
      {
        action: 'task.dispatch',
        payload: {
          requirementId: 'req-1',
          taskIds: ['T-1', 'T-2'],
          autoPrompt: true,
          customPromptPrefix: 'Focus on tests',
        },
      },
      { action: 'session.create', payload: { requirementId: 'req-1', projectId: 'proj-1', taskId: 'T-1' } },
      {
        action: 'session.bind',
        payload: {
          requirementId: 'req-1',
          sessionId: 'sess-1',
          action: 'bind',
          projectId: null,
          taskId: null,
        },
      },
      { action: 'session.bind', payload: { sessionId: 'sess-1', action: 'unbind' } },
      { action: 'session.archive', payload: { requirementId: 'req-1', stopActivity: true } },
      { action: 'session.unarchive', payload: { requirementId: 'req-1', batchId: 'arch-1' } },
      { action: 'worktree.inspect', payload: { mode: 'status', requirementId: 'req-1' } },
      { action: 'worktree.enable', payload: { requirementId: 'req-1', branchName: 'feat/x' } },
      {
        action: 'worktree.clean',
        payload: { requirementId: 'req-1', force: true, deleteManagedFocusWorkspaces: true },
      },
      { action: 'artifacts.list', payload: { requirementId: 'req-1' } },
      { action: 'artifacts.read', payload: { requirementId: 'req-1', relativePath: 'plan.md' } },
      { action: 'artifacts.create', payload: { requirementId: 'req-1', relativePath: 'notes.md', content: '' } },
      { action: 'host.directories' },
    ]

    for (const sample of samples) {
      const validated = validateRpcRequest(sample)
      expect(validated.action).toBe((sample as { action: string }).action)
    }

    // Verify optional fields are NOT auto-filled as [] / {} by Schemastery defaults.
    const panelUpdate = validateRpcRequest({ action: 'panel.update', payload: { panelId: 'p-1', wipLimit: 2 } })
    expect(panelUpdate.action).toBe('panel.update')
    if (panelUpdate.action === 'panel.update') {
      expect('projects' in panelUpdate.payload).toBe(false)
      expect('name' in panelUpdate.payload).toBe(false)
    }

    // Verify nullable clear semantics preserve explicit `null`.
    const clearBind = validateRpcRequest({
      action: 'session.bind',
      payload: { requirementId: 'req-1', sessionId: 's-1', action: 'bind', projectId: null, taskId: null },
    })
    if (clearBind.action === 'session.bind') {
      expect(clearBind.payload.projectId).toBeNull()
      expect(clearBind.payload.taskId).toBeNull()
    }

    // Verify acceptanceCriteria defaults `done` to false when omitted.
    const reqCreate = validateRpcRequest(samples[7])
    if (reqCreate.action === 'requirement.create') {
      expect(reqCreate.payload.initialTasks?.[0]?.acceptanceCriteria).toEqual([
        { text: 'Typecheck passes', done: false },
      ])
    }
  })

  it('rejects malformed envelopes, unknown actions, missing fields, invalid enums, and bad types as 400 bad-request', () => {
    const invalidCases: Array<{ label: string; input: unknown }> = [
      { label: 'non-object root', input: null },
      { label: 'array root', input: [] },
      { label: 'missing action', input: {} },
      { label: 'blank action', input: { action: '   ' } },
      { label: 'unknown action', input: { action: 'legacy.unknown', payload: {} } },
      { label: 'blank required string', input: { action: 'panel.create', payload: { name: '   ', panelRoot: '/a' } } },
      { label: 'negative wipLimit', input: { action: 'panel.create', payload: { name: 'A', panelRoot: '/a', wipLimit: -1 } } },
      { label: 'fractional wipLimit', input: { action: 'panel.create', payload: { name: 'A', panelRoot: '/a', wipLimit: 1.5 } } },
      { label: 'null on non-nullable optional field', input: { action: 'panel.update', payload: { panelId: 'p-1', name: null } } },
      { label: 'invalid requirement status', input: { action: 'requirement.update', payload: { requirementId: 'r-1', status: 'active' } } },
      { label: 'invalid priority enum', input: { action: 'requirement.update', payload: { requirementId: 'r-1', priority: 'critical' } } },
      { label: 'non-array projectIds', input: { action: 'requirement.create', payload: { panelId: 'p-1', title: 'X', projectIds: 'proj-1' } } },
      { label: 'custom dirMode without dirName', input: { action: 'requirement.create', payload: { panelId: 'p-1', title: 'X', projectIds: [], dirMode: 'custom' } } },
      { label: 'existing dirMode without existingDirPath', input: { action: 'requirement.create', payload: { panelId: 'p-1', title: 'X', projectIds: [], dirMode: 'existing' } } },
      { label: 'empty task.upsert items', input: { action: 'task.upsert', payload: { requirementId: 'r-1', items: [] } } },
      { label: 'task.upsert create without title', input: { action: 'task.upsert', payload: { requirementId: 'r-1', items: [{ status: 'pending' }] } } },
      { label: 'negative expectedRevision', input: { action: 'task.upsert', payload: { requirementId: 'r-1', items: [{ id: 'T-1', expectedRevision: -1 }] } } },
      { label: 'deprecated task.upsert in_review status', input: { action: 'task.upsert', payload: { requirementId: 'r-1', items: [{ id: 'T-1', status: 'in_review' }] } } },
      { label: 'deprecated task.handoff in_review status', input: { action: 'task.handoff', payload: { requirementId: 'r-1', taskId: 'T-1', status: 'in_review', summary: 'x' } } },
      { label: 'invalid task.handoff status', input: { action: 'task.handoff', payload: { requirementId: 'r-1', taskId: 'T-1', status: 'pending', summary: 'x' } } },
      { label: 'empty task.dispatch taskIds', input: { action: 'task.dispatch', payload: { requirementId: 'r-1', taskIds: [], autoPrompt: false } } },
      { label: 'task.dispatch non-boolean autoPrompt', input: { action: 'task.dispatch', payload: { requirementId: 'r-1', taskIds: ['T-1'], autoPrompt: 'yes' } } },
      { label: 'session.bind bind without requirementId', input: { action: 'session.bind', payload: { sessionId: 's-1', action: 'bind' } } },
      { label: 'worktree.inspect invalid mode', input: { action: 'worktree.inspect', payload: { mode: 'delete' } } },
      { label: 'artifacts.read blank relativePath', input: { action: 'artifacts.read', payload: { requirementId: 'r-1', relativePath: '   ' } } },
    ]

    for (const { label, input } of invalidCases) {
      let caught: unknown
      try {
        validateRpcRequest(input)
      } catch (err: unknown) {
        caught = err
      }
      expect(caught, `expected failure for case: ${label}`).toBeInstanceOf(HubDomainError)
      const domainErr = caught as HubDomainError
      expect(domainErr.code, label).toBe('bad-request')
      expect(domainErr.httpStatus, label).toBe(400)

      const safe = safeValidateRpcRequest(input)
      expect(safe.ok, label).toBe(false)
    }

    // Verify U-6 details.field extraction for invalid payload field.
    const fieldRes = safeValidateRpcRequest({
      action: 'requirement.create',
      payload: { panelId: 'p-1', title: '   ' },
    })
    expect(fieldRes.ok).toBe(false)
    if (!fieldRes.ok) {
      expect(fieldRes.details['field']).toBe('title')
    }
  })
})
