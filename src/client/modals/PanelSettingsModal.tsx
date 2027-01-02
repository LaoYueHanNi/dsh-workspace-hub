import { useEffect, useState } from 'react'
import { pathBasename, pathCompareKey } from '../../shared/naming.ts'
import type { HostDirectoryItem, RegisteredProjectInput } from '../../shared/types.ts'
import { hubApi } from '../api.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import { formatHubError, type FormattedHubError } from '../format-feedback.ts'
import modalCss from '../styles/modals.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { PanelSettingsModalProps } from '../view-contracts.ts'

interface ProjectDraft {
  key: string
  id?: string
  name: string
  path: string
  tagsText: string
  note: string
}

function parseTags(raw: string): string[] | undefined {
  const tags = raw
    .split(/[,，]/)
    .map(s => s.trim())
    .filter(s => s !== '')
  return tags.length > 0 ? tags : undefined
}

/**
 * Create or edit a ProductPanel, manage its pre-registered project pool (manual + host import),
 * configure WIP limit and natural-language naming rules, and safely delete a panel in edit mode.
 */
export function PanelSettingsModal({
  mode,
  panel,
  t,
  pickDirectory,
  onClose,
  onSaved,
  onDeleted,
}: PanelSettingsModalProps) {
  const [name, setName] = useState(panel?.name ?? '')
  const [panelRoot, setPanelRoot] = useState(panel?.panelRoot ?? '')
  const [wipLimitStr, setWipLimitStr] = useState(String(panel?.wipLimit ?? 3))
  const [namingRule, setNamingRule] = useState(panel?.namingRule ?? '')
  const [projects, setProjects] = useState<ProjectDraft[]>(() =>
    (panel?.projects ?? []).map((p, idx) => ({
      key: p.id || `proj-${idx}`,
      id: p.id,
      name: p.name,
      path: p.path,
      tagsText: (p.tags ?? []).join(', '),
      note: p.note ?? '',
    })),
  )

  const [showImport, setShowImport] = useState(false)
  const [hostDirs, setHostDirs] = useState<HostDirectoryItem[]>([])
  const [loadingHostDirs, setLoadingHostDirs] = useState(false)
  const [selectedImportPaths, setSelectedImportPaths] = useState<ReadonlySet<string>>(new Set())

  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleteCounts, setDeleteCounts] = useState<{ reqCount: number; sessCount: number } | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<FormattedHubError | null>(null)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, submitting])

  const handleBrowseRoot = async (): Promise<void> => {
    setError(null)
    try {
      const picked = await pickDirectory()
      if (picked !== null && picked.trim() !== '') {
        setPanelRoot(picked)
        if (error?.field === 'panelRoot') setError(null)
      }
    } catch (err: unknown) {
      setError({
        message: t('dirPicker.unavailable'),
        detail: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleAddManualProject = (): void => {
    setProjects(prev => [
      ...prev,
      {
        key: `new-${Date.now()}-${prev.length}`,
        name: '',
        path: '',
        tagsText: '',
        note: '',
      },
    ])
  }

  const handleBrowseProjectPath = async (key: string): Promise<void> => {
    setError(null)
    try {
      const picked = await pickDirectory()
      if (picked === null || picked.trim() === '') return
      setProjects(prev =>
        prev.map(item =>
          item.key === key
            ? {
                ...item,
                path: picked,
                name: item.name.trim() === '' ? pathBasename(picked) : item.name,
              }
            : item,
        ),
      )
    } catch (err: unknown) {
      setError({
        message: t('dirPicker.unavailable'),
        detail: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleToggleImport = async (): Promise<void> => {
    if (showImport) {
      setShowImport(false)
      return
    }
    setShowImport(true)
    setLoadingHostDirs(true)
    setError(null)
    try {
      const dirs = await hubApi.listHostDirectories()
      setHostDirs(dirs)
      setSelectedImportPaths(new Set())
    } catch (err: unknown) {
      setError(formatHubError(err, t))
    } finally {
      setLoadingHostDirs(false)
    }
  }

  const handleConfirmImport = (): void => {
    const existingKeys = new Set(projects.map(p => pathCompareKey(p.path)).filter(k => k !== ''))
    const additions: ProjectDraft[] = []
    for (const dir of hostDirs) {
      if (!selectedImportPaths.has(dir.path)) continue
      const key = pathCompareKey(dir.path)
      if (key === '' || existingKeys.has(key)) continue
      existingKeys.add(key)
      additions.push({
        key: `imp-${Date.now()}-${additions.length}`,
        name: dir.title.trim() !== '' ? dir.title.trim() : pathBasename(dir.path),
        path: dir.path,
        tagsText: '',
        note: '',
      })
    }
    if (additions.length > 0) {
      setProjects(prev => [...prev, ...additions])
    }
    setShowImport(false)
  }

  const handleStartDelete = async (): Promise<void> => {
    if (panel === undefined) return
    setConfirmingDelete(true)
    try {
      const snap = await hubApi.getState()
      const reqCount = snap.requirements.filter(r => r.panelId === panel.id).length
      const sessCount = Object.values(snap.sessions).filter(s => s.panelId === panel.id).length
      setDeleteCounts({ reqCount, sessCount })
    } catch {
      setDeleteCounts({ reqCount: 0, sessCount: 0 })
    }
  }

  const handleDeletePanel = async (): Promise<void> => {
    if (panel === undefined) return
    setSubmitting(true)
    setError(null)
    try {
      await hubApi.deletePanel(panel.id)
      onDeleted?.(panel.id)
      onClose()
    } catch (err: unknown) {
      setError(formatHubError(err, t))
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmit = async (): Promise<void> => {
    const trimmedName = name.trim()
    const trimmedRoot = panelRoot.trim()
    const parsedWip = Number.parseInt(wipLimitStr.trim() === '' ? '0' : wipLimitStr.trim(), 10)

    if (trimmedName === '') {
      setError({ message: t('errors.bad-request'), field: 'name' })
      return
    }
    if (trimmedRoot === '') {
      setError({ message: t('errors.bad-request'), field: 'panelRoot' })
      return
    }
    if (!Number.isFinite(parsedWip) || parsedWip < 0) {
      setError({ message: t('errors.bad-request'), field: 'wipLimit' })
      return
    }

    const validProjects: RegisteredProjectInput[] = []
    for (const draft of projects) {
      const pName = draft.name.trim()
      const pPath = draft.path.trim()
      if (pName === '' && pPath === '') continue
      if (pName === '' || pPath === '') {
        setError({ message: t('errors.bad-request'), field: 'projects' })
        return
      }
      const tags = parseTags(draft.tagsText)
      const note = draft.note.trim()
      validProjects.push({
        ...(draft.id !== undefined ? { id: draft.id } : {}),
        name: pName,
        path: pPath,
        ...(tags !== undefined ? { tags } : {}),
        ...(note !== '' ? { note } : {}),
      })
    }

    setSubmitting(true)
    setError(null)
    try {
      const res = mode === 'create'
        ? await hubApi.createPanel({
            name: trimmedName,
            panelRoot: trimmedRoot,
            projects: validProjects,
            namingRule: namingRule.trim(),
            wipLimit: parsedWip,
          })
        : await hubApi.updatePanel({
            panelId: panel!.id,
            name: trimmedName,
            panelRoot: trimmedRoot,
            projects: validProjects,
            namingRule: namingRule.trim(),
            wipLimit: parsedWip,
          })
      onSaved(res.panel, res.warnings)
      onClose()
    } catch (err: unknown) {
      setError(formatHubError(err, t))
    } finally {
      setSubmitting(false)
    }
  }

  const invalidField = error?.field

  const existingPathKeys = new Set(projects.map(p => pathCompareKey(p.path)).filter(k => k !== ''))

  return (
    <div
      className={modalCss.backdrop}
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div
        className={`${modalCss.dialog} ${modalCss.dialogWide}`}
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'create' ? t('panel.new') : t('panel.settings')}
        onClick={e => e.stopPropagation()}
      >
        <div className={modalCss.header}>
          <h3 className={modalCss.title}>
            {mode === 'create' ? t('panel.new') : t('panel.settings')}
          </h3>
          <button
            type="button"
            className={`${baseCss.btn} ${baseCss.btnSm} ${baseCss.btnGhost}`}
            disabled={submitting}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className={modalCss.body}>
          {error !== null && (
            <div className={`${baseCss.banner} ${baseCss.bannerError}`} role="alert" title={error.detail}>
              <span>{error.message}</span>
            </div>
          )}

          <div className={modalCss.gridTwo}>
            <div className={modalCss.field}>
              <label className={modalCss.fieldLabel} htmlFor="wh-panel-name">
                {t('panel.name')} <span className={modalCss.requiredMark}>*</span>
              </label>
              <input
                id="wh-panel-name"
                className={`${baseCss.input} ${invalidField === 'name' ? modalCss.fieldErrorInput : ''}`}
                aria-invalid={invalidField === 'name'}
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  if (invalidField === 'name') setError(null)
                }}
                placeholder={t('panel.namePlaceholder')}
                autoFocus
              />
            </div>

            <div className={modalCss.field}>
              <label className={modalCss.fieldLabel} htmlFor="wh-panel-wip">{t('panel.wipLimit')}</label>
              <input
                id="wh-panel-wip"
                type="number"
                min={0}
                step={1}
                className={`${baseCss.input} ${invalidField === 'wipLimit' ? modalCss.fieldErrorInput : ''}`}
                aria-invalid={invalidField === 'wipLimit'}
                value={wipLimitStr}
                onChange={(e) => {
                  setWipLimitStr(e.target.value)
                  if (invalidField === 'wipLimit') setError(null)
                }}
              />
              <p className={modalCss.fieldHint}>{t('panel.wipLimitHint')}</p>
            </div>
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel} htmlFor="wh-panel-root">
              {t('panel.root')} <span className={modalCss.requiredMark}>*</span>
            </label>
            <div className={modalCss.inlineRow}>
              <input
                id="wh-panel-root"
                className={`${baseCss.input} ${invalidField === 'panelRoot' ? modalCss.fieldErrorInput : ''}`}
                aria-invalid={invalidField === 'panelRoot'}
                value={panelRoot}
                onChange={(e) => {
                  setPanelRoot(e.target.value)
                  if (invalidField === 'panelRoot') setError(null)
                }}
                placeholder={t('panel.rootPlaceholder')}
              />
              <button
                type="button"
                className={baseCss.btn}
                onClick={() => void handleBrowseRoot()}
              >
                {t('common.browse')}
              </button>
            </div>
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('panel.namingRule')}</label>
            <textarea
              className={baseCss.textarea}
              rows={3}
              value={namingRule}
              onChange={e => setNamingRule(e.target.value)}
              placeholder={t('panel.namingRulePlaceholder')}
            />
            <p className={modalCss.fieldHint}>{t('panel.namingRuleHint')}</p>
          </div>

          <div className={modalCss.field}>
            <div className={modalCss.spaceBetween}>
              <label className={modalCss.fieldLabel}>{t('panel.projects')}</label>
              <div className={modalCss.inlineRow}>
                <button
                  type="button"
                  className={`${baseCss.btn} ${baseCss.btnSm}`}
                  onClick={() => void handleToggleImport()}
                >
                  {t('panel.importFromWorkspaces')}
                </button>
                <button
                  type="button"
                  className={`${baseCss.btn} ${baseCss.btnSm}`}
                  onClick={handleAddManualProject}
                >
                  {t('panel.addProject')}
                </button>
              </div>
            </div>

            {showImport && (
              <div className={modalCss.importBox}>
                {loadingHostDirs ? (
                  <span className={modalCss.fieldHint}>{t('common.loading')}</span>
                ) : hostDirs.length === 0 ? (
                  <span className={modalCss.fieldHint}>{t('common.noData')}</span>
                ) : (
                  <div className={modalCss.listScroll}>
                    {hostDirs.map((dir) => {
                      const alreadyAdded = existingPathKeys.has(pathCompareKey(dir.path))
                      const checked = selectedImportPaths.has(dir.path)
                      return (
                        <label
                          key={`${dir.workspaceId}:${dir.path}`}
                          className={`${baseCss.checkRow} ${alreadyAdded ? modalCss.checkDisabled : ''}`}
                        >
                          <Checkbox
                            checked={checked || alreadyAdded}
                            disabled={alreadyAdded}
                            onChange={(next) => {
                              setSelectedImportPaths((prev) => {
                                const copy = new Set(prev)
                                if (next) copy.add(dir.path)
                                else copy.delete(dir.path)
                                return copy
                              })
                            }}
                          />
                          <div className={modalCss.checkTextCol}>
                            <span className={modalCss.itemTitle}>{dir.title}</span>
                            <span className={modalCss.itemSub}>{dir.path}</span>
                          </div>
                        </label>
                      )
                    })}
                  </div>
                )}
                <div className={modalCss.footerRight}>
                  <button
                    type="button"
                    className={`${baseCss.btn} ${baseCss.btnSm}`}
                    onClick={() => setShowImport(false)}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={`${baseCss.btn} ${baseCss.btnSm} ${baseCss.btnPrimary}`}
                    disabled={selectedImportPaths.size === 0}
                    onClick={handleConfirmImport}
                  >
                    {t('common.confirm')}
                  </button>
                </div>
              </div>
            )}

            {projects.length === 0 ? (
              <p className={modalCss.fieldHint}>{t('panel.projectsEmpty')}</p>
            ) : (
              <div className={modalCss.listBox}>
                {projects.map((proj) => (
                  <div key={proj.key} className={modalCss.projectEditorCard}>
                    <div className={modalCss.gridTwo}>
                      <input
                        className={baseCss.input}
                        value={proj.name}
                        placeholder={t('panel.projectName')}
                        onChange={e =>
                          setProjects(prev =>
                            prev.map(item => (item.key === proj.key ? { ...item, name: e.target.value } : item)),
                          )
                        }
                      />
                      <div className={modalCss.inlineRow}>
                        <input
                          className={baseCss.input}
                          value={proj.path}
                          placeholder={t('panel.projectPath')}
                          onChange={e =>
                            setProjects(prev =>
                              prev.map(item => (item.key === proj.key ? { ...item, path: e.target.value } : item)),
                            )
                          }
                          onBlur={(e) => {
                            const rawPath = e.target.value.trim()
                            if (rawPath === '') return
                            setProjects(prev =>
                              prev.map(item =>
                                item.key === proj.key && item.name.trim() === ''
                                  ? { ...item, name: pathBasename(rawPath) }
                                  : item,
                              ),
                            )
                          }}
                        />
                        <button
                          type="button"
                          className={baseCss.btn}
                          onClick={() => void handleBrowseProjectPath(proj.key)}
                        >
                          {t('common.browse')}
                        </button>
                      </div>
                    </div>

                    <div className={modalCss.inlineRow}>
                      <input
                        className={baseCss.input}
                        value={proj.tagsText}
                        placeholder={t('panel.projectTags')}
                        onChange={e =>
                          setProjects(prev =>
                            prev.map(item => (item.key === proj.key ? { ...item, tagsText: e.target.value } : item)),
                          )
                        }
                      />
                      <input
                        className={baseCss.input}
                        value={proj.note}
                        placeholder={t('panel.projectNote')}
                        onChange={e =>
                          setProjects(prev =>
                            prev.map(item => (item.key === proj.key ? { ...item, note: e.target.value } : item)),
                          )
                        }
                      />
                      <button
                        type="button"
                        className={`${baseCss.btn} ${baseCss.btnDanger}`}
                        onClick={() => setProjects(prev => prev.filter(item => item.key !== proj.key))}
                      >
                        {t('common.delete')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {mode === 'edit' && panel !== undefined && confirmingDelete && (
            <div className={modalCss.confirmDeleteBox}>
              <span>
                {t('panel.deleteConfirm', {
                  name: panel.name,
                  reqCount: deleteCounts?.reqCount ?? 0,
                  sessCount: deleteCounts?.sessCount ?? 0,
                })}
              </span>
              <div className={modalCss.footerRight}>
                <button
                  type="button"
                  className={`${baseCss.btn} ${baseCss.btnSm}`}
                  disabled={submitting}
                  onClick={() => setConfirmingDelete(false)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className={`${baseCss.btn} ${baseCss.btnSm} ${baseCss.btnDanger}`}
                  disabled={submitting}
                  onClick={() => void handleDeletePanel()}
                >
                  {t('common.confirm')}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className={modalCss.footer}>
          <div className={modalCss.footerLeft}>
            {mode === 'edit' && panel !== undefined && !confirmingDelete && (
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnDanger}`}
                disabled={submitting}
                onClick={() => void handleStartDelete()}
              >
                {t('panel.deleteButton')}
              </button>
            )}
          </div>

          <div className={modalCss.footerRight}>
            <button
              type="button"
              className={baseCss.btn}
              disabled={submitting}
              onClick={onClose}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={`${baseCss.btn} ${baseCss.btnPrimary}`}
              disabled={submitting || name.trim() === '' || panelRoot.trim() === ''}
              onClick={() => void handleSubmit()}
            >
              {mode === 'create' ? t('common.create') : t('common.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
