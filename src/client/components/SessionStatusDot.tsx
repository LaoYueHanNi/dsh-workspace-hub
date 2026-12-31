import type { SessionLiveStatusKind } from '../store/hub-store.ts'
import css from '../styles/tokens-base.module.css'

export interface SessionStatusDotProps {
  status: SessionLiveStatusKind
  size?: 'sm' | 'md'
  title?: string | undefined
  ariaLabel?: string | undefined
  className?: string | undefined
}

const STATUS_CLASS: Readonly<Record<SessionLiveStatusKind, string>> = {
  attention: css.statusAttention!,
  failed: css.statusFailed!,
  running: css.statusRunning!,
  unread: css.statusUnread!,
  idle: css.statusIdle!,
}

/**
 * Unified live status dot for sessions across AttentionBar, Kanban cards,
 * Requirement Cockpit, Topology, and Chat Requirement Card.
 */
export function SessionStatusDot({
  status,
  size = 'sm',
  title,
  ariaLabel,
  className,
}: SessionStatusDotProps) {
  const sizeClass = size === 'md' ? css.statusDotMd : css.statusDotSm
  const classes = [css.statusDot, sizeClass, STATUS_CLASS[status], className]
    .filter(Boolean)
    .join(' ')
  const label = ariaLabel ?? title ?? status

  return (
    <span
      className={classes}
      role="status"
      title={title ?? label}
      aria-label={label}
    />
  )
}
