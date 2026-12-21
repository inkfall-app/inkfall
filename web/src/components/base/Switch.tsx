import styles from './Switch.module.css'

/** 开关：用原生 checkbox 画，键盘和读屏都能用。放在 <label> 里即可点文字切换。 */
export const Switch = ({
  checked,
  disabled,
  onChange,
  label,
}: {
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
  /** 没有包在 <label> 里时用的无障碍名称 */
  label?: string
}) => (
  <input
    type="checkbox"
    role="switch"
    className={styles.switch}
    checked={checked}
    disabled={disabled}
    aria-label={label}
    onChange={(event) => onChange(event.target.checked)}
  />
)
