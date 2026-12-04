import { Check } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { UsageBucket } from '../../shared/types'
import { formatTokens, type CostDisplay } from '../../shared/usageFormat'
import {
  formatUsageCost, groupBuckets, metricValue, providerInfo, usageFigures,
  type UsageFigures, type UsageMetric, type UsageModel
} from '../usagePresentation'
import { ProviderMark } from './ProviderMark'

export type ModelSwitcherItem = {
  provider: UsageModel['provider']
  model: string
  values: UsageFigures
}

/**
 * The candidates a model dialog may switch to, aggregated and ordered exactly
 * like ModelBreakdownTable's first render: `未定价` last in the cost metric, then
 * the active metric descending, token volume as the tie-break, then the name.
 */
export function modelSwitcherItems(buckets: readonly UsageBucket[], metric: UsageMetric): ModelSwitcherItem[] {
  const models = Array.from(
    groupBuckets(buckets, (bucket) => JSON.stringify([bucket.provider, bucket.model])).values(),
    (group) => ({ ...usageFigures(group), provider: group[0].provider, model: group[0].model })
  )
  models.sort((a, b) => {
    if (metric === 'cost' && a.costUnknown !== b.costUnknown) return a.costUnknown ? 1 : -1
    // Unpriced models both read as US$0, so their order falls through to tokens.
    const diff = metric === 'cost' && a.costUnknown && b.costUnknown
      ? 0
      : metricValue(b, metric) - metricValue(a, metric)
    return diff || b.tokens - a.tokens || a.model.localeCompare(b.model)
  })
  return models.map((figures) => ({ provider: figures.provider, model: figures.model, values: figures }))
}

/**
 * Pin the top-layer panel under its trigger, clamped to the viewport, flipping
 * above the title when the dialog leaves too little room below.
 */
function placeMenu(panel: HTMLDivElement, anchor: HTMLElement) {
  const edge = 8
  const gap = 6
  const rect = anchor.getBoundingClientRect()
  panel.style.width = `${Math.min(Math.max(rect.width, 300), window.innerWidth - edge * 2)}px`

  // The list owns the overflow, so the panel's own scrollHeight would stay
  // pinned to its current max-height. Add back 4px padding + 1px border a side.
  const list = panel.querySelector<HTMLElement>('.model-switcher-list')
  const content = (list?.scrollHeight ?? panel.scrollHeight) + 10
  const below = Math.max(0, window.innerHeight - edge - rect.bottom - gap)
  const above = Math.max(0, rect.top - gap - edge)
  const natural = Math.min(content, 264)
  const flip = natural > below && above > below
  panel.style.maxHeight = `${Math.min(natural, Math.max(120, flip ? above : below))}px`

  const box = panel.getBoundingClientRect()
  panel.style.left = `${Math.round(Math.max(edge, Math.min(rect.left, window.innerWidth - box.width - edge)))}px`
  panel.style.top = `${Math.round(Math.max(edge, flip ? rect.top - gap - box.height : rect.bottom + gap))}px`
}

export function ModelSwitcher({ model, items, metric, costDisplay, onSelect, onOpenChange }: {
  model: UsageModel
  items: readonly ModelSwitcherItem[]
  metric: UsageMetric
  costDisplay?: CostDisplay
  onSelect: (model: UsageModel) => void
  onOpenChange?: (open: boolean) => void
}) {
  const menuId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const focusOnOpen = useRef(false)
  // The listbox lives in the dialog, not in the <h2>, so the dialog's
  // accessible name never absorbs the option labels while the menu is open.
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const selected = items.findIndex((item) => item.provider === model.provider && item.model === model.model)
  const [active, setActive] = useState(selected < 0 ? 0 : selected)

  useEffect(() => {
    setHost(trigger.current?.closest('dialog') ?? null)
  }, [])

  function setMenuOpen(next: boolean) {
    setOpen(next)
    onOpenChange?.(next)
  }

  function focusOption(index: number) {
    const option = menu.current?.querySelectorAll<HTMLElement>('[role="option"]')[index]
    option?.focus({ preventScroll: true })
    option?.scrollIntoView({ block: 'nearest' })
  }

  function moveActive(step: number) {
    if (items.length === 0) return
    const next = (active + step + items.length) % items.length
    setActive(next)
    focusOption(next)
  }

  function closeMenu(refocus = true) {
    setMenuOpen(false)
    if (refocus) trigger.current?.focus()
  }

  function openMenu(index: number, byKeyboard: boolean) {
    focusOnOpen.current = byKeyboard
    setActive(Math.max(0, index))
    setMenuOpen(true)
  }

  function choose(item: ModelSwitcherItem, byKeyboard: boolean) {
    closeMenu(byKeyboard)
    if (item.provider === model.provider && item.model === model.model) return
    onSelect({ provider: item.provider, model: item.model })
  }

  useLayoutEffect(() => {
    const panel = menu.current
    const button = trigger.current
    if (!panel || !button) return
    if (!open) {
      if (panel.matches(':popover-open')) panel.hidePopover()
      return
    }
    if (!panel.matches(':popover-open')) panel.showPopover()
    placeMenu(panel, button)
    if (focusOnOpen.current) {
      focusOnOpen.current = false
      focusOption(active)
    }
  }, [active, host, items.length, open])

  useEffect(() => {
    if (!open) return
    const panel = menu.current
    const button = trigger.current
    if (!panel || !button) return
    const place = () => {
      if (panel.matches(':popover-open')) placeMenu(panel, button)
    }
    const hide = () => {
      if (panel.matches(':popover-open')) panel.hidePopover()
    }
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    window.addEventListener('blur', hide)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('blur', hide)
    }
  }, [open])

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      closeMenu()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    if (!open) {
      openMenu(selected, true)
      return
    }
    moveActive(event.key === 'ArrowDown' ? 1 : -1)
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu()
      return
    }
    if (event.key === 'Tab') {
      closeMenu(false)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const index = event.key === 'Home' ? 0 : items.length - 1
      setActive(index)
      focusOption(index)
    }
  }

  return (
    <>
      <button ref={trigger} type="button" className="model-switcher-trigger"
        aria-haspopup="listbox" aria-expanded={open} aria-controls={menuId}
        onClick={(event) => (open ? closeMenu(event.detail === 0) : openMenu(selected, event.detail === 0))}
        onKeyDown={onTriggerKeyDown}>
        <ProviderMark provider={model.provider} className="size-5" />
        <span className="model-switcher-name">{model.model}</span>
      </button>
      {host && createPortal(
        <div ref={menu} id={menuId} className="model-switcher-menu" popover="auto" role="listbox"
          aria-label="切换模型" onKeyDown={onMenuKeyDown}
          onToggle={(event) => {
            if (event.currentTarget.matches(':popover-open') || !open) return
            setMenuOpen(false)
          }}>
          <div className="model-switcher-list">
            {items.map((item, index) => {
              const current = item.provider === model.provider && item.model === model.model
              const text = metric === 'cost' ? formatUsageCost(item.values, costDisplay) : formatTokens(item.values.tokens)
              return (
                <button key={`${item.provider}:${item.model}`} type="button" role="option" aria-selected={current}
                  aria-label={`${providerInfo[item.provider].label} ${item.model}，${text}`}
                  className="model-switcher-option" data-active={active === index}
                  tabIndex={active === index ? 0 : -1}
                  onFocus={() => setActive(index)} onClick={(event) => choose(item, event.detail === 0)}>
                  <ProviderMark provider={item.provider} className="size-3.5" />
                  <span className="model-switcher-name">{item.model}</span>
                  <span className="model-switcher-check" aria-hidden="true">{current && <Check size={13} />}</span>
                  <span className="model-switcher-value">{text}</span>
                </button>
              )
            })}
          </div>
        </div>,
        host
      )}
    </>
  )
}
