import styles from './SettingsSwitch.module.css'

export const SettingsSwitch = ({
  label,
  checked,
  disabled,
  onToggle,
}: {
  label: string
  checked: boolean
  disabled?: boolean
  onToggle: () => void
}) => (
  <button
    type="button"
    className={styles.switch}
    role="switch"
    aria-label={label}
    aria-checked={checked}
    disabled={disabled}
    onClick={onToggle}
  >
    <span />
  </button>
)
