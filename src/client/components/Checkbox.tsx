import css from '../styles/tokens-base.module.css'

export interface CheckboxProps {
  checked: boolean
  disabled?: boolean | undefined
  ariaLabel?: string | undefined
  onChange: (checked: boolean) => void
}

/**
 * Theme-token checkbox mirroring DSH primitives appearance so dark/light themes
 * never fall back to native OS control colors.
 */
export function Checkbox({ checked, disabled, ariaLabel, onChange }: CheckboxProps) {
  return (
    <span className={css.checkControl}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={e => onChange(e.target.checked)}
      />
      <span className={css.checkMark} aria-hidden="true">✓</span>
    </span>
  )
}
