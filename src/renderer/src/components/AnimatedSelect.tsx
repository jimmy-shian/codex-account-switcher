import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'
import './animated-select.css'

export interface AnimatedSelectOption<T extends string> {
  value: T
  label: string
}

function useOutsideClose(open: boolean, rootRef: RefObject<HTMLDivElement | null>, onClose: () => void): void {
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) onClose()
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [open, rootRef, onClose])
}

function AnimatedOptionsList<T extends string>({
  listId,
  open,
  align,
  value,
  activeIndex,
  options,
  onPick,
  onHover
}: {
  listId: string
  open: boolean
  align: 'left' | 'right'
  value: T
  activeIndex: number
  options: AnimatedSelectOption<T>[]
  onPick: (index: number) => void
  onHover: (index: number) => void
}) {
  return (
    <div
      id={listId}
      role="listbox"
      className={['animated-select-options', align === 'right' ? 'align-right' : ''].filter(Boolean).join(' ')}
      aria-hidden={!open}
    >
      {options.map((option, index) => (
        <div
          key={option.value}
          role="option"
          aria-selected={option.value === value}
          tabIndex={-1}
          className={[
            'animated-select-option',
            option.value === value ? 'is-selected' : '',
            open && index === activeIndex ? 'is-active' : ''
          ]
            .filter(Boolean)
            .join(' ')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onPick(index)}
          onMouseEnter={() => onHover(index)}
        >
          {option.label}
        </div>
      ))}
    </div>
  )
}

/**
 * 自訂下拉選單：套用「點擊延展」過度效果（trigger 變色 + 陰影、箭頭旋轉、選單 scaleY 展開）。
 * 點擊外部或 Esc 關閉，鍵盤可用上下鍵切換、Enter 選取。
 */
export function AnimatedSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  className,
  wrapperClassName,
  align = 'left',
  disabled = false
}: {
  value: T
  options: AnimatedSelectOption<T>[]
  onChange: (value: T) => void
  ariaLabel: string
  className?: string
  wrapperClassName?: string
  align?: 'left' | 'right'
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(() => Math.max(0, options.findIndex((o) => o.value === value)))
  const rootRef = useRef<HTMLDivElement | null>(null)
  const listId = useId()

  const selectedIndex = options.findIndex((o) => o.value === value)
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null

  const close = useCallback(() => setOpen(false), [])
  useOutsideClose(open, rootRef, close)

  useEffect(() => {
    if (selectedIndex >= 0) setActiveIndex(selectedIndex)
  }, [selectedIndex])

  const pick = useCallback(
    (index: number) => {
      const option = options[index]
      if (!option) return
      onChange(option.value)
      setOpen(false)
    },
    [onChange, options]
  )

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    if (e.key === 'Escape') {
      if (!open) return
      e.preventDefault()
      close()
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      const delta = e.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((prev) => (prev + delta + options.length) % options.length)
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      pick(activeIndex)
    }
  }

  const triggerCls = ['animated-select-trigger', className, open ? 'is-open' : '', disabled ? 'is-disabled' : '']
    .filter(Boolean)
    .join(' ')

  return (
    <div
      ref={rootRef}
      className={['animated-select', wrapperClassName, open ? 'is-open' : '', disabled ? 'is-disabled' : '']
        .filter(Boolean)
        .join(' ')}
      onKeyDown={onKeyDown}
    >
      <div
        className={triggerCls}
        role="combobox"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => {
          if (disabled) return
          setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
          setOpen((prev) => !prev)
        }}
      >
        <span className="animated-select-value">{selected?.label ?? ''}</span>
        <span className="animated-select-arrow" aria-hidden />
      </div>
      <AnimatedOptionsList
        listId={listId}
        open={open}
        align={align}
        value={value}
        activeIndex={activeIndex}
        options={options}
        onPick={pick}
        onHover={setActiveIndex}
      />
    </div>
  )
}

export function AnimatedComboBox({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder,
  className,
  wrapperClassName,
  align = 'left',
  disabled = false
}: {
  value: string
  options: string[]
  onChange: (value: string) => void
  ariaLabel: string
  placeholder?: string
  className?: string
  wrapperClassName?: string
  align?: 'left' | 'right'
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listId = useId()

  const normalizedOptions: AnimatedSelectOption<string>[] = options.map((item) => ({
    value: item,
    label: item
  }))
  const hasOptions = normalizedOptions.length > 0
  const isOpen = open && hasOptions && !disabled

  const close = useCallback(() => setOpen(false), [])
  useOutsideClose(isOpen, rootRef, close)

  const pick = useCallback(
    (index: number) => {
      const option = normalizedOptions[index]
      if (!option) return
      onChange(option.value)
      setActiveIndex(index)
      setOpen(false)
    },
    [normalizedOptions, onChange]
  )

  const openMenu = () => {
    if (disabled || !hasOptions) return
    setActiveIndex(options.indexOf(value))
    setOpen(true)
  }

  const toggleMenu = () => {
    if (disabled || !hasOptions) return
    inputRef.current?.focus()
    if (open) {
      setOpen(false)
      return
    }
    setActiveIndex(options.indexOf(value))
    setOpen(true)
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (disabled) return
    if (e.key === 'Escape') {
      if (!isOpen) return
      e.preventDefault()
      setOpen(false)
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!hasOptions) return
      e.preventDefault()
      if (!isOpen) {
        openMenu()
        return
      }
      const delta = e.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((prev) => {
        if (prev < 0) return delta > 0 ? 0 : normalizedOptions.length - 1
        return (prev + delta + normalizedOptions.length) % normalizedOptions.length
      })
      return
    }
    if (e.key === 'Enter' && isOpen) {
      e.preventDefault()
      if (activeIndex >= 0) {
        pick(activeIndex)
      } else {
        setOpen(false)
      }
    }
  }

  return (
    <div
      ref={rootRef}
      className={[
        'animated-select',
        'animated-select-combo',
        wrapperClassName,
        isOpen ? 'is-open' : '',
        disabled ? 'is-disabled' : ''
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div
        className={['animated-select-trigger', className, isOpen ? 'is-open' : '', disabled ? 'is-disabled' : '']
          .filter(Boolean)
          .join(' ')}
        onClick={() => {
          if (disabled) return
          inputRef.current?.focus()
          openMenu()
        }}
      >
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          className="animated-select-input"
          disabled={disabled}
          value={value}
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-controls={isOpen ? listId : undefined}
          onChange={(e) => {
            onChange(e.target.value)
            setActiveIndex(-1)
            if (hasOptions) setOpen(true)
          }}
          onFocus={() => {
            if (!isOpen) openMenu()
          }}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          className="animated-select-arrow-btn"
          tabIndex={-1}
          disabled={disabled || !hasOptions}
          aria-label={ariaLabel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            toggleMenu()
          }}
        >
          <span className="animated-select-arrow" aria-hidden />
        </button>
      </div>
      {hasOptions ? (
        <AnimatedOptionsList
          listId={listId}
          open={isOpen}
          align={align}
          value={value}
          activeIndex={activeIndex}
          options={normalizedOptions}
          onPick={pick}
          onHover={setActiveIndex}
        />
      ) : null}
    </div>
  )
}
