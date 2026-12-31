import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_MAX_ATTEMPTS = 5
const RENAME_BASE_DELAY_MS = 15

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function getErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

/**
 * Rename `src` onto `dest` with bounded exponential backoff retries for transient
 * Windows file-lock errors (`EPERM`, `EBUSY`, `EACCES`).
 */
export async function renameWithRetry(src: string, dest: string): Promise<void> {
  let attempt = 0
  while (true) {
    try {
      await rename(src, dest)
      return
    } catch (error: unknown) {
      const code = getErrorCode(error)
      attempt += 1
      if (code === undefined || !RETRYABLE_RENAME_CODES.has(code) || attempt >= RENAME_MAX_ATTEMPTS) {
        throw error
      }
      await sleep(RENAME_BASE_DELAY_MS * (2 ** (attempt - 1)))
    }
  }
}

export interface AtomicWriteOptions {
  /** When true, copy existing target file to `<filePath>.bak` before replacing it. */
  backup?: boolean
  onWarning?: (msg: string) => void
}

/**
 * Atomically write UTF-8 text to `filePath`:
 * 1. Write `<filePath>.<pid>.<rand>.tmp` and call `fh.sync()`.
 * 2. Optionally copy existing target file to `<filePath>.bak`.
 * 3. Replace target file via `renameWithRetry`.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`

  const handle = await open(tmpPath, 'w')
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } catch (error: unknown) {
    await handle.close().catch(() => {})
    await unlink(tmpPath).catch(() => {})
    throw error
  }
  await handle.close()

  if (options.backup === true) {
    const backupPath = `${filePath}.bak`
    try {
      await copyFile(filePath, backupPath)
    } catch (error: unknown) {
      if (getErrorCode(error) !== 'ENOENT') {
        options.onWarning?.(`Failed to update backup "${backupPath}" before rename: ${String(error)}`)
      }
    }
  }

  try {
    await renameWithRetry(tmpPath, filePath)
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

export interface FileShardStoreOptions<T> {
  filePath: string
  createInitial: () => T
  validate: (parsed: unknown) => T
  onWarning?: (msg: string) => void
}

/**
 * Generic atomic JSON shard store with serialized Promise write queue,
 * fsync + `.bak` backup + Windows-safe rename, and automatic `.bak` recovery.
 */
export class FileShardStore<T> {
  readonly filePath: string
  readonly backupPath: string

  private state: T
  private loaded = false
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly createInitial: () => T
  private readonly validate: (parsed: unknown) => T
  private readonly onWarning?: (msg: string) => void

  constructor(options: FileShardStoreOptions<T>) {
    this.filePath = options.filePath
    this.backupPath = `${options.filePath}.bak`
    this.createInitial = options.createInitial
    this.validate = options.validate
    this.state = options.createInitial()
    if (options.onWarning !== undefined) {
      this.onWarning = options.onWarning
    }
  }

  async load(): Promise<T> {
    if (this.loaded) return this.getSnapshot()

    let primaryError: unknown
    let primaryMissing = false

    try {
      const raw = await readFile(this.filePath, 'utf8')
      this.state = this.validate(JSON.parse(raw))
      this.loaded = true
      return this.getSnapshot()
    } catch (error: unknown) {
      if (getErrorCode(error) === 'ENOENT') {
        primaryMissing = true
      } else {
        primaryError = error
      }
    }

    try {
      const rawBak = await readFile(this.backupPath, 'utf8')
      this.state = this.validate(JSON.parse(rawBak))
      this.loaded = true
      const reason = primaryError !== undefined ? String(primaryError) : 'primary file missing'
      this.onWarning?.(
        `Shard "${this.filePath}" failed to load (${reason}); recovered from backup "${this.backupPath}".`,
      )
      return this.getSnapshot()
    } catch (bakError: unknown) {
      const bakMissing = getErrorCode(bakError) === 'ENOENT'
      if (primaryError !== undefined || !bakMissing) {
        const primaryDetail = primaryError !== undefined ? String(primaryError) : primaryMissing ? 'ENOENT' : 'unknown'
        this.onWarning?.(
          `Shard "${this.filePath}" and backup "${this.backupPath}" could not be loaded (primary=${primaryDetail}, backup=${String(bakError)}); falling back to initial state.`,
        )
      }
      this.state = this.createInitial()
      this.loaded = true
      return this.getSnapshot()
    }
  }

  getSnapshot(): T {
    return structuredClone(this.state)
  }

  /**
   * Serialize mutations through an internal Promise queue so concurrent callers
   * never overwrite each other's updates.
   */
  async mutate<R>(fn: (draft: T) => R | Promise<R>): Promise<R> {
    let result!: R
    let caughtError: unknown
    let failed = false

    const next = this.writeQueue.then(async () => {
      if (!this.loaded) {
        await this.load()
      }
      const draft = structuredClone(this.state)
      try {
        result = await fn(draft)
      } catch (error: unknown) {
        failed = true
        caughtError = error
        return
      }
      const serialized = `${JSON.stringify(draft, null, 2)}\n`
      await writeFileAtomic(this.filePath, serialized, {
        backup: true,
        ...(this.onWarning !== undefined ? { onWarning: this.onWarning } : {}),
      })
      this.state = draft
    })

    this.writeQueue = next.catch(() => {})
    await next
    if (failed) throw caughtError
    return result
  }
}
