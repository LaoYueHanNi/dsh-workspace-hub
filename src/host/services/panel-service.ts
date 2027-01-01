import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  CreatePanelInput,
  HubRpcResultMap,
  HubWarning,
  ManagedSessionRecord,
  UpdatePanelInput,
} from '../../shared/types.ts'
import { normalizePath } from '../../shared/naming.ts'
import type {
  AgentsMdSyncLike,
  DshAdapterLike,
  HubEventBusLike,
  PanelServiceLike,
  RegistryStoreLike,
} from '../contracts.ts'
import { HubDomainError } from '../errors.ts'

export interface PanelServiceDeps {
  registry: RegistryStoreLike
  dsh: DshAdapterLike
  agentsMd: AgentsMdSyncLike
  eventBus: HubEventBusLike
}

export class PanelService implements PanelServiceLike {
  constructor(private readonly deps: PanelServiceDeps) {}

  async createPanel(input: CreatePanelInput): Promise<HubRpcResultMap['panel.create']> {
    const warnings: HubWarning[] = []
    const name = input.name.trim()
    if (name === '') {
      throw new HubDomainError('bad-request', 400, 'Panel name must not be empty', { field: 'name' })
    }
    const rootDir = normalizePath(input.panelRoot)
    if (rootDir === '') {
      throw new HubDomainError('bad-request', 400, 'panelRoot must not be empty', { field: 'panelRoot' })
    }
    await mkdir(rootDir, { recursive: true })

    // Zero-intrusion invariant: creating a panel NEVER creates any DSH workspace.
    const panel = await this.deps.registry.createPanel({
      name,
      panelRoot: rootDir,
      ...(input.projects !== undefined ? { projects: input.projects } : {}),
      ...(input.namingRule !== undefined ? { namingRule: input.namingRule } : {}),
      ...(input.wipLimit !== undefined ? { wipLimit: input.wipLimit } : {}),
    })

    const agentsRes = await this.deps.agentsMd.syncPanelAgentsMd(panel)
    if (agentsRes.status === 'skipped-malformed-markers') {
      warnings.push({
        code: 'agents-md-malformed-markers',
        params: { path: join(panel.panelRoot, 'AGENTS.md') },
        message: agentsRes.warning,
      })
    }

    this.deps.eventBus.publish({ kind: 'panel.changed', panel })
    return { panel, warnings }
  }

  async updatePanel(input: UpdatePanelInput): Promise<HubRpcResultMap['panel.update']> {
    const warnings: HubWarning[] = []
    const existing = this.deps.registry.getSnapshot().panels.find(p => p.id === input.panelId)
    if (existing === undefined) {
      throw new HubDomainError('not-found', 404, `Panel "${input.panelId}" not found`, {
        panelId: input.panelId,
      })
    }

    let normalizedRoot: string | undefined
    if (input.panelRoot !== undefined) {
      normalizedRoot = normalizePath(input.panelRoot)
      if (normalizedRoot === '') {
        throw new HubDomainError('bad-request', 400, 'panelRoot must not be empty', { field: 'panelRoot' })
      }
      await mkdir(normalizedRoot, { recursive: true })
    }

    let trimmedName: string | undefined
    if (input.name !== undefined) {
      trimmedName = input.name.trim()
      if (trimmedName === '') {
        throw new HubDomainError('bad-request', 400, 'Panel name must not be empty', { field: 'name' })
      }
    }

    const panel = await this.deps.registry.updatePanel({
      panelId: input.panelId,
      ...(trimmedName !== undefined ? { name: trimmedName } : {}),
      ...(normalizedRoot !== undefined ? { panelRoot: normalizedRoot } : {}),
      ...(input.projects !== undefined ? { projects: input.projects } : {}),
      ...(input.namingRule !== undefined ? { namingRule: input.namingRule } : {}),
      ...(input.wipLimit !== undefined ? { wipLimit: input.wipLimit } : {}),
    })

    // Only sync panelRoot/AGENTS.md when stable topology changes (never for namingRule / wipLimit).
    if (trimmedName !== undefined || normalizedRoot !== undefined || input.projects !== undefined) {
      const agentsRes = await this.deps.agentsMd.syncPanelAgentsMd(panel)
      if (agentsRes.status === 'skipped-malformed-markers') {
        warnings.push({
          code: 'agents-md-malformed-markers',
          params: { path: join(panel.panelRoot, 'AGENTS.md') },
          message: agentsRes.warning,
        })
      }
    }

    this.deps.eventBus.publish({ kind: 'panel.changed', panel })
    return { panel, warnings }
  }

  async deletePanel(panelId: string): Promise<HubRpcResultMap['panel.delete']> {
    const existing = this.deps.registry.getSnapshot().panels.find(p => p.id === panelId)
    if (existing === undefined) {
      throw new HubDomainError('not-found', 404, `Panel "${panelId}" not found`, { panelId })
    }

    // Conservative lifecycle: only deletes plugin metadata, never touches disk, workspaces, or worktrees.
    const result = await this.deps.registry.deletePanel(panelId)
    this.deps.eventBus.publish({
      kind: 'panel.deleted',
      panelId,
      deletedRequirementIds: result.deletedRequirementIds,
      unboundSessionIds: result.unboundSessionIds,
    })
    return result
  }

  async createDiscussionSession(
    panelId: string,
    title?: string,
  ): Promise<HubRpcResultMap['panel.discussionSession']> {
    const snap = this.deps.registry.getSnapshot()
    const panel = snap.panels.find(p => p.id === panelId)
    if (panel === undefined) {
      throw new HubDomainError('not-found', 404, `Panel "${panelId}" not found`, { panelId })
    }

    const ensured = await this.deps.dsh.ensurePanelDiscussionWorkspace(panel)
    if (panel.discussionWorkspaceId !== ensured.workspaceId) {
      const updatedPanel = await this.deps.registry.updatePanel({
        panelId: panel.id,
        discussionWorkspaceId: ensured.workspaceId,
      })
      this.deps.eventBus.publish({ kind: 'panel.changed', panel: updatedPanel })
    }

    const explicitTitle = title?.trim()
    // Reuse an existing unstarted blank draft (skipping pinned user titles) unless caller gave an explicit title.
    if (explicitTitle === undefined || explicitTitle === '') {
      const reusable = await this.findReusableBlankSession(
        ensured.workspaceId,
        record => record === undefined
          || (record.scope === 'panel-discussion' && record.panelId === panel.id),
      )
      if (reusable !== undefined) {
        let record = reusable.record
        if (record === undefined) {
          record = await this.deps.registry.bindSession({
            sessionId: reusable.sessionId,
            scope: 'panel-discussion',
            panelId: panel.id,
            role: 'discussion',
            source: 'hub-ui',
            workspaceId: ensured.workspaceId,
          })
          this.deps.eventBus.publish({
            kind: 'session.changed',
            record,
            runtime: {
              sessionId: reusable.sessionId,
              title: reusable.sessionId,
              workspaceId: ensured.workspaceId,
              archived: false,
              pinned: false,
              active: false,
              blank: true,
              existsInHost: true,
            },
          })
        }
        return { sessionId: reusable.sessionId, workspaceId: ensured.workspaceId, record }
      }
    }

    // Never pin an auto-generated title; pass through only when caller explicitly supplied one.
    const created = await this.deps.dsh.createSessionInWorkspace(
      ensured.workspaceId,
      explicitTitle !== undefined && explicitTitle !== '' ? explicitTitle : undefined,
    )
    const record = await this.deps.registry.bindSession({
      sessionId: created.sessionId,
      scope: 'panel-discussion',
      panelId: panel.id,
      role: 'discussion',
      source: 'hub-ui',
      workspaceId: ensured.workspaceId,
    })
    this.deps.eventBus.publish({
      kind: 'session.changed',
      record,
      runtime: {
        sessionId: created.sessionId,
        title: explicitTitle !== undefined && explicitTitle !== '' ? explicitTitle : created.sessionId,
        ...(created.cwd !== undefined ? { cwd: created.cwd } : {}),
        workspaceId: ensured.workspaceId,
        archived: false,
        pinned: false,
        active: false,
        blank: true,
        existsInHost: true,
      },
    })

    return {
      sessionId: created.sessionId,
      workspaceId: ensured.workspaceId,
      record,
    }
  }

  private async findReusableBlankSession(
    workspaceId: string,
    accept: (record: ManagedSessionRecord | undefined) => boolean,
  ): Promise<{ sessionId: string; record?: ManagedSessionRecord } | undefined> {
    const snap = this.deps.registry.getSnapshot()
    const { sessionRuntime, unboundSessions } = await this.deps.dsh.collectSessionRuntime(
      new Set(Object.keys(snap.sessions)),
    )
    const candidates = [...Object.values(sessionRuntime), ...unboundSessions]
      .filter(s => s.workspaceId === workspaceId && s.blank === true && !s.archived && s.existsInHost)
      .filter(s => accept(snap.sessions[s.sessionId]))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

    for (const candidate of candidates) {
      if (await this.deps.dsh.isSessionTitlePinned(candidate.sessionId)) continue
      const record = snap.sessions[candidate.sessionId]
      return record === undefined
        ? { sessionId: candidate.sessionId }
        : { sessionId: candidate.sessionId, record }
    }
    return undefined
  }
}
