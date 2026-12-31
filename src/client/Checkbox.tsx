import css from './styles.module.css'

export interface CheckboxProps {
  checked: boolean
  disabled?: boolean | undefined
  onChange: (checked: boolean) => void
}

/**
 * Theme-token checkbox mirroring the DSH primitives Checkbox appearance,
 * so dark/light switching never falls back to native OS control colors.
 */
export function Checkbox({ checked, disabled, onChange }: CheckboxProps) {
  return (
    <span className={css.checkControl}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={e => onChange(e.target.checked)}
      />
      <span className={css.checkMark} aria-hidden="true">✓</span>
    </span>
  )
}
