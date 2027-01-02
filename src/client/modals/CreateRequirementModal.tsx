import { useEffect, useMemo, useState } from 'react'
import {
  buildDefaultRequirementDirName,
  normalizePath,
  sanitizeDirSegment,
  slugifyBranchName,
} from '../../shared/naming.ts'
import type {
  CreateWorkTaskInput,
  PriorityLevel,
  RequirementStatus,
} from '../../shared/types.ts'
import { hubApi } from '../api.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import { formatHubError, type FormattedHubError } from '../format-feedback.ts'
import type { LocaleKey } from '../locales.ts'
import modalCss from '../styles/modals.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { CreateRequirementModalProps } from '../view-contracts.ts'

type DirMode = 'auto' | 'custom' | 'existing'
type InitialReqStatus = Extract<RequirementStatus, 'triage' | 'shaping' | 'in_progress'>

const INITIAL_STATUSES: readonly InitialReqStatus[] = ['triage', 'shaping', 'in_progress']
const PRIORITIES: readonly PriorityLevel[] = ['urgent', 'high', 'medium', 'low']

function joinRootAndSegment(root: string, segment: string): string {
  const norm = normalizePath(root)
  if (norm === '') return segment
  return norm.endsWith('/') ? `${norm}${segment}` : `${norm}/${segment}`
}

/**
 * Create a new Requirement under a ProductPanel (U-6):
 * keeps primary form lightweight (title, folder, projects) and folds optional details into "More options".
 * Errors stay inside the modal with field-level highlighting (no duplicate global banners).
 */
export function CreateRequirementModal({
  panel,
  gitWorktreeAvailable,
  t,
  pickDirectory,
  onClose,
  onCreated,
}: CreateRequirementModalProps) {
  const [title, setTitle] = useState('')
  const [dirMode, setDirMode] = useState<DirMode>('auto')
  const [customDirName, setCustomDirName] = useState('')
  const [existingDirPath, setExistingDirPath] = useState('')
  const [selectedProjectIds, setSelectedProjectIds] = useState<ReadonlySet<string>>(
    () => new Set(panel.projects.map(p => p.id)),
  )

  // Collapsible "More options" fields
  const [showMore, setShowMore] = useState(false)
  const [description, setDescription] = useState('')
  const [status, setStatus] = useState<InitialReqStatus>('shaping')
  const [priority, setPriority] = useState<PriorityLevel | ''>('')
  const [tagsText, setTagsText] = useState('')
  const [initialTasksText, setInitialTasksText] = useState('')
  const [enableWorktree, setEnableWorktree] = useState(false)
  const [branchName, setBranchName] = useState('')
  const [branchManuallyEdited, setBranchManuallyEdited] = useState(false)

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

  useEffect(() => {
    if (!branchManuallyEdited) {
      setBranchName(title.trim() !== '' ? slugifyBranchName(title) : '')
    }
  }, [title, branchManuallyEdited])

  const dirPreview = useMemo(() => {
    if (dirMode === 'existing') {
      return existingDirPath.trim() !== '' ? normalizePath(existingDirPath) : '—'
    }
    if (dirMode === 'custom') {
      const seg = sanitizeDirSegment(customDirName, 'requirement')
      return joinRootAndSegment(panel.panelRoot, seg)
    }
    const autoSeg = buildDefaultRequirementDirName(title)
    return joinRootAndSegment(panel.panelRoot, autoSeg)
  }, [dirMode, existingDirPath, customDirName, title, panel.panelRoot])

  const handleBrowseExisting = async (): Promise<void> => {
    setError(null)
    try {
      const picked = await pickDirectory()
      if (picked !== null && picked.trim() !== '') {
        setExistingDirPath(picked)
        if (error?.field === 'existingDirPath') setError(null)
      }
    } catch (err: unknown) {
      setError({
        message: t('dirPicker.unavailable'),
        detail: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleSubmit = async (): Promise<void> => {
    const trimmedTitle = title.trim()
    if (trimmedTitle === '') {
      setError({ message: t('errors.bad-request'), field: 'title' })
      return
    }
    if (dirMode === 'custom' && customDirName.trim() === '') {
      setError({ message: t('errors.bad-request'), field: 'dirName' })
      return
    }
    if (dirMode === 'existing' && existingDirPath.trim() === '') {
      setError({ message: t('errors.bad-request'), field: 'existingDirPath' })
      return
    }
    const effectiveBranch = branchName.trim() !== '' ? branchName.trim() : slugifyBranchName(trimmedTitle)

    const tags = tagsText
      .split(/[,，]/)
      .map(s => s.trim())
      .filter(s => s !== '')

    const initialTasks: CreateWorkTaskInput[] = initialTasksText
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line !== '')
      .map(line => ({ title: line }))

    const descTrimmed = description.trim()

    setSubmitting(true)
    setError(null)
    try {
      const res = await hubApi.createRequirement({
        panelId: panel.id,
        title: trimmedTitle,
        ...(descTrimmed !== '' ? { description: descTrimmed } : {}),
        status,
        ...(priority !== '' ? { priority } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        dirMode,
        ...(dirMode === 'custom' ? { dirName: sanitizeDirSegment(customDirName, 'requirement') } : {}),
        ...(dirMode === 'existing' ? { existingDirPath: existingDirPath.trim() } : {}),
        projectIds: [...selectedProjectIds],
        ...(gitWorktreeAvailable && enableWorktree
          ? { enableWorktree: true, branchName: effectiveBranch }
          : {}),
        ...(initialTasks.length > 0 ? { initialTasks } : {}),
      })
      onCreated(res.requirement, res.warnings)
      onClose()
    } catch (err: unknown) {
      const formatted = formatHubError(err, t)
      setError(formatted)
      if (
        formatted.field !== undefined
        && ['description', 'status', 'priority', 'tags', 'branchName', 'initialTasks'].includes(formatted.field)
      ) {
        setShowMore(true)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const invalidField = error?.field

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
        aria-label={t('req.new')}
        onClick={e => e.stopPropagation()}
      >
        <div className={modalCss.header}>
          <h3 className={modalCss.title}>{t('req.new')}</h3>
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

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('req.title')}</label>
            <input
              className={`${baseCss.input} ${invalidField === 'title' ? modalCss.fieldErrorInput : ''}`}
              aria-invalid={invalidField === 'title'}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value)
                if (invalidField === 'title') setError(null)
              }}
              placeholder={t('req.titlePlaceholder')}
              autoFocus
            />
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('req.dirMode')}</label>
            <div className={modalCss.radioGroup}>
              {(['auto', 'custom', 'existing'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`${modalCss.radioPill} ${dirMode === m ? modalCss.radioPillActive : ''}`}
                  onClick={() => setDirMode(m)}
                >
                  {m === 'auto'
                    ? t('req.dirModeAuto')
                    : m === 'custom'
                      ? t('req.dirModeCustom')
                      : t('req.dirModeExisting')}
                </button>
              ))}
            </div>

            {dirMode === 'custom' && (
              <input
                className={`${baseCss.input} ${invalidField === 'dirName' ? modalCss.fieldErrorInput : ''}`}
                aria-invalid={invalidField === 'dirName'}
                value={customDirName}
                onChange={e => setCustomDirName(e.target.value)}
                placeholder={t('req.dirNamePlaceholder')}
              />
            )}

            {dirMode === 'existing' && (
              <div className={modalCss.inlineRow}>
                <input
                  className={`${baseCss.input} ${invalidField === 'existingDirPath' ? modalCss.fieldErrorInput : ''}`}
                  aria-invalid={invalidField === 'existingDirPath'}
                  value={existingDirPath}
                  onChange={e => setExistingDirPath(e.target.value)}
                  placeholder={t('req.existingDirPlaceholder')}
                />
                <button
                  type="button"
                  className={baseCss.btn}
                  onClick={() => void handleBrowseExisting()}
                >
                  {t('common.browse')}
                </button>
              </div>
            )}

            <div className={modalCss.previewBox}>
              {t('req.dirPreview')}: {dirPreview}
            </div>
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('req.selectProjects')}</label>
            {panel.projects.length === 0 ? (
              <p className={modalCss.fieldHint}>{t('panel.projectsEmpty')}</p>
            ) : (
              <div className={modalCss.listScroll}>
                {panel.projects.map((proj) => {
                  const checked = selectedProjectIds.has(proj.id)
                  return (
                    <label key={proj.id} className={baseCss.checkRow}>
                      <Checkbox
                        checked={checked}
                        onChange={(next) => {
                          setSelectedProjectIds((prev) => {
                            const copy = new Set(prev)
                            if (next) copy.add(proj.id)
                            else copy.delete(proj.id)
                            return copy
                          })
                        }}
                      />
                      <div className={modalCss.checkTextCol}>
                        <span className={modalCss.itemTitle}>{proj.name}</span>
                        <span className={modalCss.itemSub}>{proj.path}</span>
                      </div>
                    </label>
                  )
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            className={modalCss.collapsibleTrigger}
            aria-expanded={showMore}
            onClick={() => setShowMore(prev => !prev)}
          >
            <span>{showMore ? '▾' : '▸'}</span>
            <span>{t('common.moreOptions')}</span>
          </button>

          {showMore && (
            <div className={modalCss.collapsibleBody}>
              <div className={modalCss.field}>
                <label className={modalCss.fieldLabel}>{t('req.description')}</label>
                <textarea
                  className={baseCss.textarea}
                  rows={2}
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  placeholder={t('req.descriptionPlaceholder')}
                />
              </div>

              <div className={modalCss.gridThree}>
                <div className={modalCss.field}>
                  <label className={modalCss.fieldLabel}>{t('req.status')}</label>
                  <select
                    className={`${baseCss.select} ${invalidField === 'status' ? modalCss.fieldErrorInput : ''}`}
                    value={status}
                    onChange={e => setStatus(e.target.value as InitialReqStatus)}
                  >
                    {INITIAL_STATUSES.map(st => (
                      <option key={st} value={st}>
                        {t(`req.status.${st}` as LocaleKey)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className={modalCss.field}>
                  <label className={modalCss.fieldLabel}>{t('req.priority')}</label>
                  <select
                    className={baseCss.select}
                    value={priority}
                    onChange={e => setPriority(e.target.value as PriorityLevel | '')}
                  >
                    <option value="">{t('common.none')}</option>
                    {PRIORITIES.map(p => (
                      <option key={p} value={p}>
                        {t(`req.priority.${p}` as LocaleKey)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className={modalCss.field}>
                  <label className={modalCss.fieldLabel}>{t('req.tags')}</label>
                  <input
                    className={baseCss.input}
                    value={tagsText}
                    onChange={e => setTagsText(e.target.value)}
                    placeholder={t('req.tagsPlaceholder')}
                  />
                </div>
              </div>

              <div className={modalCss.field}>
                <label className={modalCss.fieldLabel}>{t('req.initialTasks')}</label>
                <textarea
                  className={baseCss.textarea}
                  rows={3}
                  value={initialTasksText}
                  onChange={e => setInitialTasksText(e.target.value)}
                  placeholder={t('req.initialTasksPlaceholder')}
                />
                <p className={modalCss.fieldHint}>{t('req.initialTasksHint')}</p>
              </div>

              <div className={modalCss.field}>
                <label
                  className={`${baseCss.checkRow} ${!gitWorktreeAvailable ? modalCss.checkDisabled : ''}`}
                  title={!gitWorktreeAvailable ? t('worktree.unavailableTip') : undefined}
                >
                  <Checkbox
                    checked={gitWorktreeAvailable && enableWorktree}
                    disabled={!gitWorktreeAvailable}
                    onChange={setEnableWorktree}
                  />
                  <div className={modalCss.checkTextCol}>
                    <span className={modalCss.checkTitle}>{t('req.enableWorktreeOnCreate')}</span>
                    {!gitWorktreeAvailable && (
                      <span className={modalCss.fieldHint}>{t('worktree.unavailableTip')}</span>
                    )}
                  </div>
                </label>

                {gitWorktreeAvailable && enableWorktree && (
                  <div className={modalCss.field}>
                    <label className={modalCss.fieldLabel}>{t('worktree.branchLabel')}</label>
                    <input
                      className={`${baseCss.input} ${invalidField === 'branchName' ? modalCss.fieldErrorInput : ''}`}
                      value={branchName}
                      onChange={(e) => {
                        setBranchManuallyEdited(true)
                        setBranchName(e.target.value)
                      }}
                      placeholder={slugifyBranchName(title || 'requirement')}
                    />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className={modalCss.footer}>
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
              disabled={
                submitting
                || title.trim() === ''
                || (dirMode === 'custom' && customDirName.trim() === '')
                || (dirMode === 'existing' && existingDirPath.trim() === '')
              }
              onClick={() => void handleSubmit()}
            >
              {t('common.create')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
