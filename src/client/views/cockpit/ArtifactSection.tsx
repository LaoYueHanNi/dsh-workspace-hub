import { useCallback, useEffect, useState } from 'react'
import { FenceCodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ArtifactEntry, Requirement } from '../../../shared/types.ts'
import { hubApi } from '../../api.ts'
import { formatHubError } from '../../format-feedback.ts'
import type { TranslateFn } from '../../locales.ts'
import css from '../../styles/cockpit.module.css'
import base from '../../styles/tokens-base.module.css'
import type { HubNotifyFn } from '../../view-contracts.ts'

export interface ArtifactSectionProps {
  requirement: Requirement
  anchorSessionId?: string | undefined
  t: TranslateFn
  onOpenFileInSessionSidebar: (sessionId: string, absolutePath: string) => void
  onNotify: HubNotifyFn
}

interface PreviewState {
  relativePath: string
  absolutePath: string
  content: string
  truncated: boolean
  managed: boolean
}

function detectCodeLang(relativePath: string): string | null {
  const lower = relativePath.toLowerCase()
  if (lower.endsWith('.json') || lower.endsWith('.jsonl')) return 'json'
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'ts'
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs')) return 'js'
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml'
  if (lower.endsWith('.mmd') || lower.endsWith('.mermaid')) return 'mermaid'
  if (lower.endsWith('.sh') || lower.endsWith('.bash')) return 'bash'
  return null
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * Requirement files tab with plain `<pre>` / `FenceCodeBlock` preview drawer (U-2: removes custom Markdown parser).
 */
export function ArtifactSection({
  requirement,
  anchorSessionId,
  t,
  onOpenFileInSessionSidebar,
  onNotify,
}: ArtifactSectionProps) {
  const [artifacts, setArtifacts] = useState<ArtifactEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [newDocName, setNewDocName] = useState('')
  const [creating, setCreating] = useState(false)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [editingPreview, setEditingPreview] = useState(false)
  const [editDraft, setEditDraft] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)

  const loadList = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const res = await hubApi.listArtifacts(requirement.id)
      setArtifacts(res.artifacts)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setLoading(false)
    }
  }, [requirement.id, onNotify, t])

  useEffect(() => {
    setPreview(null)
    setEditingPreview(false)
    void loadList()
  }, [loadList])

  const handleCreateDoc = async (): Promise<void> => {
    const trimmed = newDocName.trim()
    if (trimmed === '') return
    setCreating(true)
    try {
      const created = await hubApi.createArtifact(requirement.id, trimmed)
      setNewDocName('')
      await loadList()
      const res = await hubApi.readArtifact(requirement.id, created.relativePath)
      setPreview({ ...res, managed: created.managed === true })
      setEditDraft(res.content)
      setEditingPreview(true)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setCreating(false)
    }
  }

  const handleOpenPreview = async (entry: ArtifactEntry): Promise<void> => {
    if (entry.isDirectory) return
    setLoadingPreview(true)
    setEditingPreview(false)
    try {
      const res = await hubApi.readArtifact(requirement.id, entry.relativePath)
      setPreview({ ...res, managed: entry.managed === true })
      setEditDraft(res.content)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setLoadingPreview(false)
    }
  }

  const handleSaveEdit = async (): Promise<void> => {
    if (preview === null) return
    setSavingEdit(true)
    try {
      await hubApi.createArtifact(requirement.id, preview.relativePath, editDraft, { overwrite: true })
      setPreview(prev => (prev !== null ? { ...prev, content: editDraft } : null))
      setEditingPreview(false)
      await loadList()
      onNotify('info', t('artifacts.saved'))
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setSavingEdit(false)
    }
  }

  const renderEntry = (entry: ArtifactEntry, depth = 0) => (
    <div key={entry.relativePath}>
      <div className={css.artifactRow} style={{ marginLeft: depth * 16 }}>
        <button
          type="button"
          className={css.artifactNameBtn}
          disabled={entry.isDirectory}
          title={entry.relativePath}
          onClick={() => void handleOpenPreview(entry)}
        >
          <span>{entry.isDirectory ? '📁' : '📄'}</span>
          <span>{entry.name}</span>
          {entry.managed === true && (
            <span className={base.badge}>{t('artifacts.managed')}</span>
          )}
        </button>

        {!entry.isDirectory && (
          <div className={css.inlineGroup}>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm} ${base.btnGhost}`}
              onClick={() => {
                void copyText(entry.absolutePath).then(ok => {
                  if (ok) onNotify('info', t('common.copied'))
                })
              }}
            >
              {t('artifacts.copyPath')}
            </button>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm} ${base.btnGhost}`}
              onClick={() => {
                void copyText(`@${entry.relativePath}`).then(ok => {
                  if (ok) onNotify('info', t('common.copied'))
                })
              }}
            >
              {t('artifacts.copyMention')}
            </button>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              disabled={anchorSessionId === undefined}
              title={anchorSessionId === undefined ? t('artifacts.openInSidebarDisabled') : undefined}
              onClick={() => {
                if (anchorSessionId !== undefined) {
                  onOpenFileInSessionSidebar(anchorSessionId, entry.absolutePath)
                }
              }}
            >
              {t('artifacts.openInSidebar')}
            </button>
          </div>
        )}
      </div>
      {entry.children?.map(child => renderEntry(child, depth + 1))}
    </div>
  )

  const codeLang = preview !== null ? detectCodeLang(preview.relativePath) : null

  return (
    <section className={css.section}>
      <div className={css.sectionHeader}>
        <h3 className={css.sectionTitle}>{t('artifacts.title')}</h3>
        <div className={css.inlineGroup}>
          <input
            className={`${base.input} ${base.inputSm}`}
            style={{ width: 220, maxWidth: '100%' }}
            value={newDocName}
            placeholder={t('artifacts.newDocPlaceholder')}
            onChange={e => setNewDocName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && newDocName.trim() !== '') {
                void handleCreateDoc()
              }
            }}
          />
          <button
            type="button"
            className={`${base.btn} ${base.btnSm}`}
            disabled={creating || newDocName.trim() === ''}
            onClick={() => void handleCreateDoc()}
          >
            {t('artifacts.newDoc')}
          </button>
          <button
            type="button"
            className={`${base.btn} ${base.btnSm} ${base.btnGhost}`}
            disabled={loading}
            onClick={() => void loadList()}
          >
            {t('common.refresh')}
          </button>
        </div>
      </div>

      {loading ? (
        <span className={css.hintText}>{t('common.loading')}</span>
      ) : artifacts.length === 0 ? (
        <div className={base.emptyState}>
          <p className={base.emptyDesc}>{t('artifacts.empty')}</p>
        </div>
      ) : (
        <div className={css.artifactList}>
          {artifacts.map(entry => renderEntry(entry, 0))}
        </div>
      )}

      {(preview !== null || loadingPreview) && (
        <div
          className={css.drawerBackdrop}
          onClick={() => {
            if (!savingEdit) {
              setPreview(null)
              setEditingPreview(false)
            }
          }}
        >
          <div className={css.drawerPanel} role="dialog" aria-modal="true" onClick={e => e.stopPropagation()}>
            <div className={css.drawerHeader}>
              <h3 className={css.drawerTitle}>
                {preview?.relativePath ?? t('artifacts.previewTitle')}
              </h3>
              <div className={css.inlineGroup}>
                {preview !== null && !preview.managed && !preview.truncated && !editingPreview && (
                  <button
                    type="button"
                    className={`${base.btn} ${base.btnSm}`}
                    onClick={() => {
                      setEditDraft(preview.content)
                      setEditingPreview(true)
                    }}
                  >
                    {t('common.edit')}
                  </button>
                )}
                {editingPreview && (
                  <>
                    <button
                      type="button"
                      className={`${base.btn} ${base.btnSm} ${base.btnPrimary}`}
                      disabled={savingEdit}
                      onClick={() => void handleSaveEdit()}
                    >
                      {t('common.save')}
                    </button>
                    <button
                      type="button"
                      className={`${base.btn} ${base.btnSm}`}
                      disabled={savingEdit}
                      onClick={() => {
                        setEditDraft(preview?.content ?? '')
                        setEditingPreview(false)
                      }}
                    >
                      {t('common.cancel')}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className={`${base.btn} ${base.btnSm} ${base.btnGhost} ${base.btnIconSm}`}
                  disabled={savingEdit}
                  onClick={() => {
                    setPreview(null)
                    setEditingPreview(false)
                  }}
                >
                  ✕
                </button>
              </div>
            </div>
            <div className={css.drawerBody}>
              {loadingPreview || preview === null ? (
                <span className={css.hintText}>{t('common.loading')}</span>
              ) : editingPreview ? (
                <textarea
                  className={base.textarea}
                  style={{ minHeight: 360, fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)' }}
                  value={editDraft}
                  onChange={e => setEditDraft(e.target.value)}
                  autoFocus
                />
              ) : (
                <>
                  {preview.truncated && (
                    <div className={`${base.banner} ${base.bannerWarn}`}>
                      <span>{t('artifacts.truncated')}</span>
                    </div>
                  )}
                  {preview.content.trim() === '' ? (
                    <div className={base.emptyState}>
                      <p className={base.emptyDesc}>{t('artifacts.emptyFile')}</p>
                    </div>
                  ) : codeLang !== null ? (
                    <FenceCodeBlock
                      lang={codeLang}
                      code={preview.content}
                      streaming={false}
                      labels={{ copyLabel: t('common.copy'), copiedLabel: t('common.copied') }}
                    />
                  ) : (
                    <pre className={css.plainPre}>{preview.content}</pre>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
