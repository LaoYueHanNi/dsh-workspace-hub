import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Checkbox } from '../components/Checkbox.tsx'
import type { TranslateFn } from '../locales.ts'
import modalCss from '../styles/modals.module.css'
import baseCss from '../styles/tokens-base.module.css'

export interface HostBrowseDirectoryEntry {
  readonly name: string
  readonly path: string
  readonly hidden: boolean
}

export interface HostBrowseDirectoryListing {
  readonly path: string
  readonly home: string
  readonly crumbs: readonly HostBrowseDirectoryEntry[]
  readonly entries: readonly HostBrowseDirectoryEntry[]
  readonly truncated: boolean
}

export interface DirectoryBrowseModalProps {
  listDirectory: (path?: string, signal?: AbortSignal) => Promise<HostBrowseDirectoryListing>
  createDirectory?: ((path: string, name: string) => Promise<string>) | undefined
  t: TranslateFn
  onSelect: (path: string) => void
  onClose: () => void
}

/**
 * In-browser directory picker dialog backed by DSH's `uiWorkspace.listDirectory`
 * & `uiWorkspace.createDirectory` primitives when the host runs in `browse` capability mode.
 */
export function DirectoryBrowseModal({
  listDirectory,
  createDirectory,
  t,
  onSelect,
  onClose,
}: DirectoryBrowseModalProps) {
  const [listing, setListing] = useState<HostBrowseDirectoryListing | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [filterText, setFilterText] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{
    key: 'dirPicker.loadError' | 'dirPicker.createError'
    detail?: string
  } | null>(null)

  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [creatingBusy, setCreatingBusy] = useState(false)

  const abortRef = useRef<AbortController | null>(null)

  const loadPath = useCallback(async (targetPath?: string): Promise<void> => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setError(null)
    try {
      const next = await listDirectory(targetPath, controller.signal)
      if (controller.signal.aborted) return
      setListing(next)
      setPathInput(next.path)
      setFilterText('')
    } catch (err: unknown) {
      if (controller.signal.aborted) return
      const detail = err instanceof Error ? err.message : String(err)
      setError({
        key: 'dirPicker.loadError',
        ...(detail.trim() !== '' ? { detail } : {}),
      })
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false)
      }
    }
  }, [listDirectory])

  useEffect(() => {
    void loadPath(undefined)
    return () => {
      abortRef.current?.abort()
    }
  }, [loadPath])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !creatingBusy) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, creatingBusy])

  const visibleEntries = useMemo(() => {
    const entries = listing?.entries ?? []
    const q = filterText.trim().toLowerCase()
    return entries.filter((entry) => {
      if (!showHidden && entry.hidden) return false
      if (q !== '' && !entry.name.toLowerCase().includes(q)) return false
      return true
    })
  }, [listing, showHidden, filterText])

  const handleGoToPath = (): void => {
    const trimmed = pathInput.trim()
    if (trimmed === '') return
    void loadPath(trimmed)
  }

  const handleCreateFolder = async (): Promise<void> => {
    if (createDirectory === undefined || listing === null) return
    const trimmed = newFolderName.trim()
    if (trimmed === '') return
    setCreatingBusy(true)
    setError(null)
    try {
      const createdPath = await createDirectory(listing.path, trimmed)
      setNewFolderName('')
      setCreatingFolder(false)
      await loadPath(createdPath)
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err)
      setError({
        key: 'dirPicker.createError',
        ...(detail.trim() !== '' ? { detail } : {}),
      })
    } finally {
      setCreatingBusy(false)
    }
  }

  return (
    <div
      className={`${modalCss.backdrop} ${modalCss.backdropTop}`}
      onClick={() => {
        if (!creatingBusy) onClose()
      }}
    >
      <div
        className={`${modalCss.dialog} ${modalCss.dialogWide}`}
        role="dialog"
        aria-modal="true"
        aria-label={t('dirPicker.title')}
        onClick={e => e.stopPropagation()}
      >
        <div className={modalCss.header}>
          <h3 className={modalCss.title}>{t('dirPicker.title')}</h3>
          <button
            type="button"
            className={`${baseCss.btn} ${baseCss.btnSm} ${baseCss.btnGhost} ${baseCss.btnIconSm}`}
            disabled={creatingBusy}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className={modalCss.body}>
          {error !== null && (
            <div className={`${baseCss.banner} ${baseCss.bannerError}`} role="alert" title={error.detail}>
              <span>{t(error.key)}</span>
            </div>
          )}

          {/* Path bar + quick Home jump */}
          <div className={modalCss.inlineRow}>
            {listing?.home !== undefined && (
              <button
                type="button"
                className={baseCss.btn}
                disabled={loading}
                onClick={() => void loadPath(listing.home)}
              >
                {t('dirPicker.home')}
              </button>
            )}
            <input
              className={baseCss.input}
              value={pathInput}
              aria-label={t('dirPicker.pathLabel')}
              onChange={e => setPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleGoToPath()
                }
              }}
            />
            <button
              type="button"
              className={baseCss.btn}
              disabled={loading || pathInput.trim() === ''}
              onClick={handleGoToPath}
            >
              {t('dirPicker.go')}
            </button>
          </div>

          {/* Ancestor breadcrumb trail */}
          {listing !== null && listing.crumbs.length > 0 && (
            <div className={modalCss.breadcrumbBar}>
              {listing.crumbs.map((crumb, idx) => (
                <span key={crumb.path} className={modalCss.breadcrumbItem}>
                  {idx > 0 && <span className={modalCss.breadcrumbSep}>/</span>}
                  <button
                    type="button"
                    className={modalCss.breadcrumbBtn}
                    disabled={loading}
                    onClick={() => void loadPath(crumb.path)}
                  >
                    {crumb.name}
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Filter, show hidden, and optional new folder */}
          <div className={modalCss.spaceBetween}>
            <div className={modalCss.inlineRow} style={{ flex: 1, minWidth: 180 }}>
              <input
                className={baseCss.input}
                value={filterText}
                placeholder={t('dirPicker.filterPlaceholder')}
                onChange={e => setFilterText(e.target.value)}
              />
            </div>

            <div className={modalCss.inlineRow}>
              <label className={modalCss.inlineToggle}>
                <Checkbox checked={showHidden} onChange={setShowHidden} />
                <span className={modalCss.fieldHint}>{t('dirPicker.showHidden')}</span>
              </label>

              {createDirectory !== undefined && listing !== null && (
                <button
                  type="button"
                  className={baseCss.btn}
                  disabled={loading || creatingBusy}
                  onClick={() => setCreatingFolder(prev => !prev)}
                >
                  + {t('dirPicker.newFolder')}
                </button>
              )}
            </div>
          </div>

          {creatingFolder && (
            <div className={modalCss.inlineRow}>
              <input
                className={baseCss.input}
                value={newFolderName}
                placeholder={t('dirPicker.newFolderPlaceholder')}
                autoFocus
                onChange={e => setNewFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newFolderName.trim() !== '') {
                    e.preventDefault()
                    void handleCreateFolder()
                  }
                }}
              />
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnPrimary}`}
                disabled={creatingBusy || newFolderName.trim() === ''}
                onClick={() => void handleCreateFolder()}
              >
                {t('common.create')}
              </button>
              <button
                type="button"
                className={baseCss.btn}
                disabled={creatingBusy}
                onClick={() => {
                  setCreatingFolder(false)
                  setNewFolderName('')
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          )}

          {listing?.truncated === true && (
            <p className={modalCss.fieldHint}>{t('dirPicker.truncated')}</p>
          )}

          {/* Directory entries list */}
          <div className={modalCss.dirListBox}>
            {loading ? (
              <div className={modalCss.dirEmpty}>{t('common.loading')}</div>
            ) : visibleEntries.length === 0 ? (
              <div className={modalCss.dirEmpty}>{t('dirPicker.empty')}</div>
            ) : (
              visibleEntries.map(entry => (
                <button
                  key={entry.path}
                  type="button"
                  className={modalCss.dirRowBtn}
                  title={entry.path}
                  onClick={() => void loadPath(entry.path)}
                >
                  <span aria-hidden="true">📁</span>
                  <span className={modalCss.dirRowName}>{entry.name}</span>
                </button>
              ))
            )}
          </div>
        </div>

        <div className={modalCss.footer}>
          <span className={`${modalCss.itemSub} ${modalCss.footerPath}`} title={listing?.path}>
            {listing?.path ?? ''}
          </span>
          <div className={modalCss.footerRight}>
            <button
              type="button"
              className={baseCss.btn}
              disabled={creatingBusy}
              onClick={onClose}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={`${baseCss.btn} ${baseCss.btnPrimary}`}
              disabled={loading || creatingBusy || listing === null}
              onClick={() => {
                if (listing !== null) onSelect(listing.path)
              }}
            >
              {t('dirPicker.selectCurrent')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
