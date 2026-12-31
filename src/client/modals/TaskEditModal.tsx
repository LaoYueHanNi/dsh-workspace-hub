import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type {
  PriorityLevel,
  UpsertWorkTaskItem,
  WorkTaskAcceptanceCriterion,
  WorkTaskStatus,
} from '../../shared/types.ts'
import { hubApi, HubRpcError } from '../api.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import type { LocaleKey, TranslateFn } from '../locales.ts'
import modalCss from '../styles/modals.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { TaskEditModalProps } from '../view-contracts.ts'

const TASK_STATUSES: readonly WorkTaskStatus[] = [
  'pending',
  'in_progress',
  'in_review',
  'done',
  'blocked',
  'canceled',
]

const PRIORITIES: readonly PriorityLevel[] = ['urgent', 'high', 'medium', 'low']

function formatRpcError(err: unknown, t: TranslateFn): string {
  if (err instanceof HubRpcError) {
    const key = `errors.${err.code}` as LocaleKey
    return `${t(key)} (${err.message})`
  }
  return err instanceof Error ? err.message : String(err)
}

/**
 * Create or edit a WorkTask node inside a requirement's task DAG, carrying optimistic-lock
 * `expectedRevision` on edits and supporting blockers, write scopes, and acceptance criteria.
 */
export function TaskEditModal({
  requirement,
  existingTasks,
  editingTask,
  t,
  onClose,
  onSaved,
  onNotify,
}: TaskEditModalProps) {
  const isEdit = editingTask !== undefined

  const [title, setTitle] = useState(editingTask?.title ?? '')
  const [description, setDescription] = useState(editingTask?.description ?? '')
  const [status, setStatus] = useState<WorkTaskStatus>(editingTask?.status ?? 'pending')
  const [priority, setPriority] = useState<PriorityLevel | ''>(editingTask?.priority ?? '')
  const [projectId, setProjectId] = useState<string>(editingTask?.projectId ?? '')
  const [blockedBy, setBlockedBy] = useState<ReadonlySet<string>>(
    () => new Set(editingTask?.blockedBy ?? []),
  )
  const [writeScopesText, setWriteScopesText] = useState(
    (editingTask?.writeScopes ?? []).join('\n'),
  )
  const [criteria, setCriteria] = useState<WorkTaskAcceptanceCriterion[]>(
    () => (editingTask?.acceptanceCriteria ?? []).map(c => ({ ...c })),
  )
  const [newCriterionText, setNewCriterionText] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, submitting])

  const candidateBlockers = useMemo(
    () =>
      existingTasks.filter(
        task => task.id !== editingTask?.id && task.status !== 'canceled',
      ),
    [existingTasks, editingTask?.id],
  )

  const handleAddCriterion = (): void => {
    const trimmed = newCriterionText.trim()
    if (trimmed === '') return
    setCriteria(prev => [...prev, { text: trimmed, done: false }])
    setNewCriterionText('')
  }

  const handleCriterionKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault()
      handleAddCriterion()
    }
  }

  const handleSubmit = async (): Promise<void> => {
    const trimmedTitle = title.trim()
    if (trimmedTitle === '') {
      setError(t('errors.bad-request'))
      return
    }

    const trimmedDesc = description.trim()
    const writeScopes = writeScopesText
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(s => s !== '')
    const blockedByList = [...blockedBy]

    const item: UpsertWorkTaskItem = isEdit
      ? {
          id: editingTask.id,
          expectedRevision: editingTask.revision,
          title: trimmedTitle,
          description: trimmedDesc !== '' ? trimmedDesc : null,
          status,
          priority: priority !== '' ? priority : null,
          projectId: projectId !== '' ? projectId : null,
          blockedBy: blockedByList,
          writeScopes,
          acceptanceCriteria: criteria,
        }
      : {
          title: trimmedTitle,
          ...(trimmedDesc !== '' ? { description: trimmedDesc } : {}),
          status,
          ...(priority !== '' ? { priority } : {}),
          ...(projectId !== '' ? { projectId } : {}),
          blockedBy: blockedByList,
          writeScopes,
          acceptanceCriteria: criteria,
        }

    setSubmitting(true)
    setError(null)
    try {
      const res = await hubApi.upsertTasks({
        requirementId: requirement.id,
        items: [item],
      })
      onSaved(res.warnings)
      onClose()
    } catch (err: unknown) {
      const msg = formatRpcError(err, t)
      setError(msg)
      onNotify('error', msg)
    } finally {
      setSubmitting(false)
    }
  }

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
        aria-label={isEdit ? t('task.edit') : t('task.new')}
        onClick={e => e.stopPropagation()}
      >
        <div className={modalCss.header}>
          <div className={modalCss.inlineRow}>
            <h3 className={modalCss.title}>
              {isEdit ? t('task.edit') : t('task.new')}
            </h3>
            {isEdit && (
              <span className={`${baseCss.badge} ${baseCss.badgeBrand}`}>
                {editingTask.id}
              </span>
            )}
          </div>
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
            <div className={`${baseCss.banner} ${baseCss.bannerError}`}>
              <span>{error}</span>
            </div>
          )}

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('task.titleLabel')}</label>
            <input
              className={baseCss.input}
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder={t('task.titlePlaceholder')}
              autoFocus
            />
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('task.descriptionLabel')}</label>
            <textarea
              className={baseCss.textarea}
              rows={2}
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder={t('task.descriptionPlaceholder')}
            />
          </div>

          <div className={modalCss.gridThree}>
            <div className={modalCss.field}>
              <label className={modalCss.fieldLabel}>{t('req.status')}</label>
              <select
                className={baseCss.select}
                value={status}
                onChange={e => setStatus(e.target.value as WorkTaskStatus)}
              >
                {TASK_STATUSES.map(st => (
                  <option key={st} value={st}>
                    {t(`task.status.${st}` as LocaleKey)}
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
              <label className={modalCss.fieldLabel}>{t('task.projectLabel')}</label>
              <select
                className={baseCss.select}
                value={projectId}
                onChange={e => setProjectId(e.target.value)}
              >
                <option value="">{t('task.noProject')}</option>
                {requirement.projects.map(p => (
                  <option key={p.projectId} value={p.projectId}>
                    {p.nameSnapshot}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('task.blockedBy')}</label>
            <p className={modalCss.fieldHint}>{t('task.blockedByHint')}</p>
            {candidateBlockers.length === 0 ? (
              <p className={modalCss.fieldHint}>{t('common.none')}</p>
            ) : (
              <div className={modalCss.listScroll}>
                {candidateBlockers.map((candidate) => {
                  const checked = blockedBy.has(candidate.id)
                  return (
                    <label key={candidate.id} className={baseCss.checkRow}>
                      <Checkbox
                        checked={checked}
                        onChange={(next) => {
                          setBlockedBy((prev) => {
                            const copy = new Set(prev)
                            if (next) copy.add(candidate.id)
                            else copy.delete(candidate.id)
                            return copy
                          })
                        }}
                      />
                      <span className={modalCss.monoTag}>{candidate.id}</span>
                      <span className={modalCss.itemTitle} style={{ flex: 1 }}>
                        {candidate.title}
                      </span>
                      <span className={baseCss.badge}>
                        {t(`task.status.${candidate.status}` as LocaleKey)}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('task.writeScopes')}</label>
            <textarea
              className={baseCss.textarea}
              rows={3}
              value={writeScopesText}
              onChange={e => setWriteScopesText(e.target.value)}
              placeholder={t('task.writeScopesPlaceholder')}
            />
          </div>

          <div className={modalCss.field}>
            <label className={modalCss.fieldLabel}>{t('task.acceptanceCriteria')}</label>
            {criteria.length > 0 && (
              <div className={modalCss.listBox}>
                {criteria.map((c, idx) => (
                  <div key={`${idx}-${c.text}`} className={modalCss.criterionRow}>
                    <Checkbox
                      checked={c.done}
                      onChange={(done) => {
                        setCriteria(prev =>
                          prev.map((entry, i) => (i === idx ? { ...entry, done } : entry)),
                        )
                      }}
                    />
                    <span className={`${modalCss.criterionText} ${c.done ? modalCss.criterionDone : ''}`}>
                      {c.text}
                    </span>
                    <button
                      type="button"
                      className={`${baseCss.btn} ${baseCss.btnSm} ${baseCss.btnGhost}`}
                      aria-label={t('common.delete')}
                      onClick={() => setCriteria(prev => prev.filter((_, i) => i !== idx))}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className={modalCss.inlineRow}>
              <input
                className={baseCss.input}
                value={newCriterionText}
                onChange={e => setNewCriterionText(e.target.value)}
                onKeyDown={handleCriterionKeyDown}
                placeholder={t('task.acceptanceCriteriaPlaceholder')}
              />
              <button
                type="button"
                className={baseCss.btn}
                disabled={newCriterionText.trim() === ''}
                onClick={handleAddCriterion}
              >
                {t('task.addCriterion')}
              </button>
            </div>
          </div>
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
              disabled={submitting || title.trim() === ''}
              onClick={() => void handleSubmit()}
            >
              {isEdit ? t('common.save') : t('common.create')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
