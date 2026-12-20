import { ChevronDown, Clock, Plus, X } from 'lucide-react'
import { Fragment, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { describePeakSchedules, peakScheduleHeading, timeScheduleMultipliers } from '../../shared/pricingMultipliers'
import type { PriceOverrides, PricePreset, PricingSettings, RateMultiplier, UsageModelPriceTier } from '../../shared/types'
import '../styles/priceModelPicker.css'
import { UsageDialog } from './UsageDialog'

export const priceFields = [
  ['inputCostPerMillionTokens', '输入'],
  ['outputCostPerMillionTokens', '输出'],
  ['cacheReadCostPerMillionTokens', '缓存读取'],
  ['cacheWriteCostPerMillionTokens', '缓存创建']
] as const
export type PriceKey = (typeof priceFields)[number][0]
export type PriceTierDraft = {
  id: number
  threshold: string
  rates: Partial<Record<PriceKey, string>>
}
export type PriceRow = {
  id: number
  model: string
  rates: Partial<Record<PriceKey, string>>
  isNew?: boolean
  tiers?: PriceTierDraft[]
  multipliers?: RateMultiplier[]
  multipliersEnabled?: boolean
}

export type PriceOverridesModelProps = {
  initialModel?: string
  models: readonly string[]
  unpricedModels?: ReadonlySet<string>
  windowModelTokens?: ReadonlyMap<string, number>
  seenModelTokens?: Readonly<Record<string, number>>
}

/** The settings window's prices page tracks unsaved edits through this. */
export type PriceOverridesPanelStatus = { changed: boolean; saving: boolean }

function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

function formatUsd(value: number): string {
  return `$${Number(value.toPrecision(6))}`
}

function peakPriceLine(preset: PricePreset, factor: number): string {
  const fields: [string, number | undefined][] = [
    ['入', preset.inputCostPerMillionTokens],
    ['出', preset.outputCostPerMillionTokens],
    ['读', preset.cacheReadCostPerMillionTokens],
    ['创', preset.cacheWriteCostPerMillionTokens]
  ]
  return fields.flatMap(([label, value]) => typeof value === 'number'
    ? [`${label} ${formatUsd(value * factor)}`] : []).join(' · ')
}

type PeakTipEntry = {
  heading: string
  schedule: string
  prices: string
}

function presetPeakEntries(preset: PricePreset, timeZone: string): PeakTipEntry[] {
  return describePeakSchedules(preset.multipliers, timeZone).map(({ schedule, factor }) => ({
    heading: peakScheduleHeading(factor),
    schedule,
    prices: peakPriceLine(preset, factor)
  }))
}

function rowPeakPriceLine(row: PriceRow, factor: number): string {
  const fields: [string, PriceKey][] = [
    ['入', 'inputCostPerMillionTokens'],
    ['出', 'outputCostPerMillionTokens'],
    ['读', 'cacheReadCostPerMillionTokens'],
    ['创', 'cacheWriteCostPerMillionTokens']
  ]
  return fields.flatMap(([label, key]) => {
    const raw = row.rates[key]?.trim()
    const value = raw ? Number(raw) : NaN
    return Number.isFinite(value) ? [`${label} ${formatUsd(value * factor)}`] : []
  }).join(' · ')
}

const EFFORT_SUFFIX = /-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator)$/
const SNAPSHOT_SUFFIX = /-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|\d{4})$/
const FREE_SUFFIX = /-free$/i

function stripVariantSuffix(name: string): string {
  let current = name
  for (;;) {
    const next = current.replace(EFFORT_SUFFIX, '').replace(SNAPSHOT_SUFFIX, '').replace(FREE_SUFFIX, '')
    if (next === current) return current
    current = next
  }
}

function lastSegment(id: string): string {
  const slash = id.lastIndexOf('/')
  return slash >= 0 ? id.slice(slash + 1) : id
}

function presetProviderId(preset: PricePreset): string {
  return (preset.providerId ?? preset.modelId.slice(0, preset.modelId.indexOf('/'))).toLowerCase()
}

function presetNames(preset: PricePreset): string[] {
  return [preset.modelId, preset.canonicalId, ...(preset.aliases ?? [])]
    .filter((name): name is string => typeof name === 'string' && name !== '')
    .map((name) => name.toLowerCase())
}

function presetPopularity(preset: PricePreset): number {
  return preset.popularity ?? 0
}

function presetRank(preset: PricePreset): number {
  return preset.providerRank ?? 999
}

// Separator-insensitive matching lets "opus 5.5" / "opus55" / "glm53" hit hyphenated ids.
const compact = (value: string): string => value.toLowerCase().replace(/[-_./\s]+/g, '')

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function indexPreset(preset: PricePreset) {
  const providerId = presetProviderId(preset)
  const lowerFull = preset.modelId.toLowerCase()
  const forms = presetNameForms(preset)
  const fields = [
    preset.modelId, providerId, preset.providerLabel,
    preset.canonicalId, ...(preset.aliases ?? [])
  ].filter((value): value is string => typeof value === 'string' && value !== '')
    .map((value) => value.toLowerCase())
  return {
    preset, providerId, lowerFull, lowerBare: lastSegment(lowerFull), ...forms,
    nameText: forms.names.join(' '),
    nameCompact: forms.names.map(compact).join(' '),
    haystack: fields.join(' '),
    compactHaystack: fields.map(compact).join(' ')
  }
}

type IndexedPreset = ReturnType<typeof indexPreset>
const searchIndexes = new WeakMap<readonly PricePreset[], IndexedPreset[]>()

function getSearchIndex(presets: readonly PricePreset[]): IndexedPreset[] {
  const cached = searchIndexes.get(presets)
  if (cached) return cached
  const indexed = presets.map(indexPreset)
  searchIndexes.set(presets, indexed)
  return indexed
}

function tokenMatches(token: string, haystack: string, compactHaystack: string): boolean {
  if (haystack.includes(token)) return true
  const squeezed = compact(token)
  return squeezed.length >= 2 && compactHaystack.includes(squeezed)
}

function matchesTokens({ haystack, compactHaystack }: IndexedPreset, tokens: readonly string[]): boolean {
  return tokens.every((token) => tokenMatches(token, haystack, compactHaystack))
}

function scoreSearch(normalizedQuery: string, tokens: readonly string[]) {
  const boundaries = tokens.map(token => new RegExp(`(^|[-_./])${escapeRegExp(token)}`))
  return ({ lowerFull: full, lowerBare: bare, haystack, compactHaystack }: IndexedPreset): number => {
    if (full === normalizedQuery || bare === normalizedQuery) return 4
    if (bare.startsWith(normalizedQuery) || full.startsWith(normalizedQuery)) return 3
    if (boundaries.every(pattern => pattern.test(full))) return 3
    if (tokens.every((token) => haystack.includes(token))) return 2
    if (tokens.every((token) => tokenMatches(token, haystack, compactHaystack))) return 1
    return 0
  }
}

function presetNameForms(preset: PricePreset): { names: string[]; bareNames: string[]; baseNames: string[] } {
  const names = presetNames(preset)
  const bareNames = [...new Set(names.flatMap((name) => [name, lastSegment(name)]))]
  const baseNames = [...new Set(bareNames.map(stripVariantSuffix))]
  return { names, bareNames, baseNames }
}

const byGroupOrder = (a: PricePreset, b: PricePreset) =>
  Number(Boolean(a.derived)) - Number(Boolean(b.derived)) ||
  presetPopularity(b) - presetPopularity(a) ||
  a.modelId.localeCompare(b.modelId)

const bySearch = ({ preset: a, relevance: scoreA }: ScoredPreset, { preset: b, relevance: scoreB }: ScoredPreset) => (
    Number(b.primary !== false) - Number(a.primary !== false) ||
    scoreB - scoreA ||
    Number(Boolean(a.derived)) - Number(Boolean(b.derived)) ||
    presetPopularity(b) - presetPopularity(a) ||
    presetRank(a) - presetRank(b) ||
    a.modelId.localeCompare(b.modelId)
  )

type ScoredPreset = { preset: PricePreset; relevance: number }

// Empty-row browsing: spotlight the first two non-derived flagships of each
// headline vendor, then append the rest vendor by vendor.
function defaultBrowsePresets(presets: readonly PricePreset[], limit: number): PricePreset[] {
  const groups = new Map<number, PricePreset[]>()
  for (const preset of presets) {
    if (preset.primary === false) continue
    const rank = presetRank(preset)
    const list = groups.get(rank) ?? []
    list.push(preset)
    groups.set(rank, list)
  }
  const ordered = [...groups.entries()].sort(([a], [b]) => a - b)
  for (const [, list] of ordered) list.sort(byGroupOrder)

  const headline = ordered.filter(([rank]) => rank < 10)
  const spotlight = headline.length > 0 ? headline : ordered
  const picked = new Set<PricePreset>()
  const result: PricePreset[] = []
  for (let round = 0; round < 2; round++) {
    for (const [, list] of spotlight) {
      const candidate = list.filter((preset) => !preset.derived)[round]
      if (!candidate || picked.has(candidate)) continue
      picked.add(candidate)
      result.push(candidate)
    }
  }
  for (const [, list] of ordered) {
    for (const preset of list) {
      if (!picked.has(preset)) result.push(preset)
    }
  }
  return result.slice(0, limit)
}

// A single `<provider>/<model>` query recalls by the model name (ignoring an
// unknown channel prefix) and scores same-channel hits first.
function filterQualifiedPresets(
  presets: readonly IndexedPreset[],
  normalizedQuery: string,
  limit: number
): PricePreset[] {
  const slash = normalizedQuery.indexOf('/')
  const queryProvider = normalizedQuery.slice(0, slash)
  const queryBare = lastSegment(normalizedQuery)
  const queryBase = stripVariantSuffix(queryBare)
  const relevance = scoreSearch(queryBare, [queryBare])
  const wholeTokens = [normalizedQuery]
  const scored: (ScoredPreset & { score: number })[] = []
  for (const entry of presets) {
    const { preset, providerId, names, bareNames, baseNames, nameText, nameCompact } = entry
    const wholeHit = matchesTokens(entry, wholeTokens)
    const bareHit = queryBare.length >= 2 && tokenMatches(queryBare, nameText, nameCompact)
    const baseHit = queryBase !== queryBare && queryBase.length >= 2 &&
      tokenMatches(queryBase, nameText, nameCompact)
    if (!wholeHit && !bareHit && !baseHit) continue
    const sameProvider = providerId === queryProvider
    const exact = names.includes(normalizedQuery) ||
      (queryBare !== '' && (names.includes(queryBare) || bareNames.includes(queryBare)))
    const baseExact = queryBase.length >= 2 && baseNames.includes(queryBase)
    const score = sameProvider && exact ? 6
      : sameProvider && baseExact ? 5
        : sameProvider && wholeHit ? 4
          : exact ? 3
            : baseExact ? 2
              : 1
    scored.push({ preset, score, relevance: relevance(entry) })
  }
  return scored
    .sort((a, b) =>
      b.score - a.score ||
      Number(b.preset.primary !== false) - Number(a.preset.primary !== false) ||
      b.relevance - a.relevance ||
      Number(Boolean(a.preset.derived)) - Number(Boolean(b.preset.derived)) ||
      presetRank(a.preset) - presetRank(b.preset) ||
      presetPopularity(b.preset) - presetPopularity(a.preset) ||
      a.preset.modelId.localeCompare(b.preset.modelId))
    .slice(0, limit)
    .map(({ preset }) => preset)
}

export function filterPricePresets(
  presets: readonly PricePreset[],
  query: string,
  limit = 80
): PricePreset[] {
  const normalizedQuery = query.trim().toLowerCase()
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean)

  if (tokens.length === 0) return defaultBrowsePresets(presets, limit)
  const indexed = getSearchIndex(presets)
  if (tokens.length === 1 && normalizedQuery.includes('/')) {
    return filterQualifiedPresets(indexed, normalizedQuery, limit)
  }

  const relevance = scoreSearch(normalizedQuery, tokens)
  return indexed.filter(entry => matchesTokens(entry, tokens))
    .map(entry => ({ preset: entry.preset, relevance: relevance(entry) }))
    .sort(bySearch).slice(0, limit).map(({ preset }) => preset)
}

// Model-id autocomplete shares the preset matcher, so "opus 5.5", "opus55" and
// "opus_5.5" all recall the same hyphenated ids while staying case-insensitive.
function availableModels(models: readonly string[]): string[] {
  const unique = new Map<string, string>()
  for (const entry of models) {
    const model = entry.trim()
    if (!model) continue
    const key = model.toLowerCase()
    if (!unique.has(key)) unique.set(key, model)
  }
  return [...unique.values()]
}

function matchesModel(model: string, normalized: string, tokens: readonly string[]): boolean {
  const haystack = model.toLowerCase()
  const compactHaystack = compact(haystack)
  return tokens.every((token) => tokenMatches(token, haystack, compactHaystack))
}

// Only models that actually appeared in the retained usage window are offered:
// the ids are deduped case-insensitively (first spelling wins) and models that
// another row already claims stay out of this row's list.
export function filterModelCandidates(
  models: readonly string[],
  rows: readonly { id: number; model: string }[],
  rowId: number | null,
  query: string,
  unpricedModels: ReadonlySet<string> = new Set(),
  windowModelTokens: ReadonlyMap<string, number> = new Map(),
  seenModelTokens: Readonly<Record<string, number>> = {}
): string[] {
  const taken = new Set(rows
    .filter((row) => row.id !== rowId)
    .map((row) => row.model.trim().toLowerCase())
    .filter(Boolean))
  const available = availableModels(models).filter((model) => !taken.has(model.toLowerCase()))
  // Keys arrive lowercased, but lookups stay case-insensitive so both window
  // and 92-day totals survive any caller spelling drift.
  const windowTokens = lowerTokenMap(windowModelTokens)
  const seenTokens = lowerTokenMap(new Map(Object.entries(seenModelTokens)))
  const normalized = query.trim().toLowerCase()
  const tokens = normalized.split(/\s+/).filter(Boolean)
  const matching = tokens.length === 0
    ? available
    : available.filter((model) => matchesModel(model, normalized, tokens))
  return matching.sort((a, b) => {
    const rankA = candidateRank(a, unpricedModels, windowTokens, seenTokens)
    const rankB = candidateRank(b, unpricedModels, windowTokens, seenTokens)
    return rankB.inWindow - rankA.inWindow ||
      rankB.unpriced - rankA.unpriced ||
      rankB.tokens - rankA.tokens ||
      a.localeCompare(b)
  })
}

function lowerTokenMap<T extends ReadonlyMap<string, number> | Readonly<Record<string, number>>>(source: T) {
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source)
  const map = new Map<string, number>()
  for (const [name, value] of entries) {
    const key = name.toLowerCase()
    map.set(key, (map.get(key) ?? 0) + value)
  }
  return map
}

function candidateRank(
  model: string,
  unpricedModels: ReadonlySet<string>,
  windowTokens: ReadonlyMap<string, number>,
  seenTokens: ReadonlyMap<string, number>
) {
  const key = model.toLowerCase()
  const windowTokensUsed = windowTokens.get(key)
  const inWindow = windowTokensUsed !== undefined
  return {
    inWindow: inWindow ? 1 : 0,
    unpriced: unpricedModels.has(key) ? 1 : 0,
    tokens: inWindow ? windowTokensUsed : seenTokens.get(key) ?? 0
  }
}

// Lowercase id → the canonical spelling seen in the usage records.
function allowedModelNames(models: readonly string[]): Map<string, string> {
  return new Map(availableModels(models).map((model) => [model.toLowerCase(), model]))
}

const PRICE_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i

/** Saved and preset ladders are edited lowest-first, one draft per band. */
function tierDrafts(tiers: readonly UsageModelPriceTier[] | undefined): PriceTierDraft[] | undefined {
  if (!tiers?.length) return undefined
  return [...tiers]
    .sort((a, b) => a.threshold - b.threshold)
    .map((tier, id) => ({
      id,
      threshold: String(tier.threshold),
      rates: Object.fromEntries(priceFields.flatMap(([key]) =>
        tier[key] === undefined ? [] : [[key, String(tier[key])]]))
    }))
}

function nextTierId(tiers: readonly PriceTierDraft[] | undefined): number {
  return (tiers ?? []).reduce((max, tier) => Math.max(max, tier.id), 0) + 1
}

function tierHasContent(tier: PriceTierDraft): boolean {
  return tier.threshold.trim() !== '' || priceFields.some(([key]) => (tier.rates[key] ?? '').trim() !== '')
}

function initialRows(settings: PricingSettings, initialModel?: string): PriceRow[] {
  const models = Object.keys(settings.priceOverrides).sort()
  const rows: PriceRow[] = models.map((model, id) => {
    const saved = settings.priceOverrides[model]
    const peaks = timeScheduleMultipliers(saved?.multipliers)
    const tiers = tierDrafts(saved?.tiers)
    return {
      id,
      model,
      rates: Object.fromEntries(priceFields.flatMap(([key]) =>
        saved?.[key] === undefined ? [] : [[key, String(saved[key])]])),
      ...(tiers ? { tiers } : {}),
      ...(peaks.length
        ? { multipliers: peaks, multipliersEnabled: saved?.multipliersEnabled !== false }
        : {})
    }
  })
  const initial = initialModel?.trim()
  if (initial && !models.some((model) => model.toLowerCase() === initial.toLowerCase())) {
    rows.push({ id: rows.length, model: initial, rates: {}, isNew: true })
  }
  return rows
}

function cloneRows(rows: readonly PriceRow[]): PriceRow[] {
  return rows.map((row) => ({
    ...row,
    rates: { ...row.rates },
    ...(row.tiers
      ? { tiers: row.tiers.map((tier) => ({ ...tier, rates: { ...tier.rates } })) } : {}),
    ...(row.multipliers ? { multipliers: row.multipliers.map((entry) => ({ ...entry })) } : {})
  }))
}

type ParsedTiers =
  | { tiers: NonNullable<PriceOverrides[string]['tiers']>; error?: never }
  | { error: string; tiers?: never }

/** One draft per context band; a wholly blank draft is just an unfinished row. */
function parseTierDrafts(drafts: readonly PriceTierDraft[] | undefined, model: string): ParsedTiers {
  const tiers: NonNullable<PriceOverrides[string]['tiers']> = []
  const seen = new Set<number>()
  for (const draft of drafts ?? []) {
    if (!tierHasContent(draft)) continue
    const raw = draft.threshold.trim()
    const threshold = Number(raw)
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(threshold)) {
      return { error: `${model} 的阶梯阈值必须是正整数。` }
    }
    if (seen.has(threshold)) return { error: `${model} 的阶梯阈值 ${threshold} 重复。` }
    seen.add(threshold)
    const rates: Partial<Record<PriceKey, number>> = {}
    for (const [key, label] of priceFields) {
      const value = draft.rates[key]?.trim()
      if (!value) continue
      if (!PRICE_PATTERN.test(value) || !Number.isFinite(Number(value))) {
        return { error: `${model} 的阶梯${label}单价必须是非负数字。` }
      }
      rates[key] = Number(value)
    }
    if (rates.inputCostPerMillionTokens === undefined || rates.outputCostPerMillionTokens === undefined) {
      return { error: `请为 ${model} 的阶梯同时填写输入和输出单价。` }
    }
    tiers.push({
      ...rates,
      threshold,
      inputCostPerMillionTokens: rates.inputCostPerMillionTokens,
      outputCostPerMillionTokens: rates.outputCostPerMillionTokens
    })
  }
  return { tiers: tiers.sort((a, b) => a.threshold - b.threshold) }
}

export function parseRows(
  rows: readonly PriceRow[],
  models: readonly string[] = []
): { settings: PricingSettings; error?: never } | { error: string; settings?: never } {
  const overrides = new Map<string, PriceOverrides[string]>()
  // One row per model id, compared case-insensitively: the override keys are the
  // recorded ids and storing both spellings would price the same model twice.
  const seen = new Set<string>()
  const allowed = allowedModelNames(models)
  for (const row of rows) {
    const typed = row.model.trim()
    const hasRates = Object.values(row.rates).some((value) => (value ?? '').trim() !== '')
    const hasTiers = (row.tiers ?? []).some(tierHasContent)
    if (!hasRates && !hasTiers && !typed) continue
    if (!typed) return { error: '请输入模型 ID。' }
    if (typed === '__proto__') return { error: '模型 ID 无效。' }
    // A brand-new row may only price a model the usage records show; saved rows
    // stay editable even after 90 days of silence. Saving also canonicalizes the
    // spelling so the override always keys off the recorded model id.
    const model = row.isNew ? allowed.get(typed.toLowerCase()) : typed
    if (!model) return { error: `模型 ${typed} 未在用量记录中出现，请从下拉列表选择。` }
    if (seen.has(model.toLowerCase())) return { error: `模型 ${model} 重复。` }
    seen.add(model.toLowerCase())
    if (!hasRates && !hasTiers) continue
    const rates: Partial<Record<PriceKey, number>> = {}
    for (const [key, label] of priceFields) {
      const raw = row.rates[key]?.trim()
      if (!raw) continue
      if (!PRICE_PATTERN.test(raw) || !Number.isFinite(Number(raw))) {
        return { error: `${model} 的${label}单价必须是非负数字。` }
      }
      rates[key] = Number(raw)
    }
    if (rates.inputCostPerMillionTokens === undefined || rates.outputCostPerMillionTokens === undefined) {
      return { error: `请为 ${model} 同时填写输入和输出单价。` }
    }
    const parsedTiers = parseTierDrafts(row.tiers, model)
    if (parsedTiers.error !== undefined) return { error: parsedTiers.error }
    const multipliers = row.multipliers ?? []
    overrides.set(model, {
      ...rates,
      inputCostPerMillionTokens: rates.inputCostPerMillionTokens,
      outputCostPerMillionTokens: rates.outputCostPerMillionTokens,
      ...(parsedTiers.tiers.length ? { tiers: parsedTiers.tiers } : {}),
      ...(multipliers.length
        ? { multipliers, multipliersEnabled: row.multipliersEnabled !== false }
        : {})
    })
  }
  return { settings: { priceOverrides: Object.fromEntries(overrides) } }
}

export function applyPresetToRow(row: PriceRow, preset: PricePreset): PriceRow {
  const next: PriceRow = {
    ...row,
    model: row.model,
    rates: {
      inputCostPerMillionTokens: String(preset.inputCostPerMillionTokens),
      outputCostPerMillionTokens: String(preset.outputCostPerMillionTokens),
      cacheReadCostPerMillionTokens: preset.cacheReadCostPerMillionTokens === undefined
        ? '' : String(preset.cacheReadCostPerMillionTokens),
      cacheWriteCostPerMillionTokens: preset.cacheWriteCostPerMillionTokens === undefined
        ? '' : String(preset.cacheWriteCostPerMillionTokens)
    }
  }
  const tiers = tierDrafts(preset.tiers)
  // A flat preset replaces the whole ladder, exactly like a flat peak schedule.
  if (tiers) next.tiers = tiers
  else delete next.tiers
  const peaks = timeScheduleMultipliers(preset.multipliers)
  if (peaks.length) {
    next.multipliers = peaks
    next.multipliersEnabled = true
  } else {
    delete next.multipliers
    delete next.multipliersEnabled
  }
  return next
}

function formatPresetRate(value: number): string {
  return `$${Number(value.toPrecision(6))}`
}

type MenuPlacement = {
  width: number
  align: 'left' | 'right'
  chromeHeight: number
  rowHeight: number
  rowGap: number
  maxRows: number
  minRows: number
  listSelector: string
}

// Preset-panel placement: it hangs under the trigger, clamps inside the
// viewport and slides up as far as the minimum height needs when the space
// below is too tight. The search field keeps it usable even when it overlaps.
function placeMenu(panel: HTMLDivElement, anchor: HTMLElement, placement: MenuPlacement) {
  const rect = anchor.getBoundingClientRect()
  const edge = 8
  const gap = 4
  const width = Math.min(placement.width, Math.max(0, window.innerWidth - edge * 2))
  const { chromeHeight, rowHeight, rowGap, maxRows, minRows } = placement
  const minMenuHeight = chromeHeight + minRows * rowHeight + (minRows - 1) * rowGap
  const below = rect.bottom + gap
  const top = Math.max(edge, Math.min(below, window.innerHeight - minMenuHeight - edge))
  const available = window.innerHeight - top - edge
  const rowsFit = Math.max(minRows, Math.min(maxRows,
    Math.floor((available - chromeHeight + rowGap) / (rowHeight + rowGap))))
  const listHeight = rowsFit * rowHeight + (rowsFit - 1) * rowGap
  const left = placement.align === 'right'
    ? Math.max(edge, Math.min(rect.right - width, window.innerWidth - width - edge))
    : Math.max(edge, Math.min(rect.left, window.innerWidth - width - edge))
  const menuMaxHeight = Math.min(chromeHeight + listHeight, Math.max(0, window.innerHeight - edge * 2))
  const listMaxHeight = Math.max(0, menuMaxHeight - chromeHeight)
  const list = panel.querySelector?.<HTMLElement>(placement.listSelector)
  if (list) list.style.maxHeight = `${listMaxHeight}px`
  panel.style.width = `${width}px`
  panel.style.maxHeight = `${menuMaxHeight}px`
  panel.style.left = `${left}px`
  panel.style.top = `${top}px`
}

function placePresetMenu(panel: HTMLDivElement, anchor: HTMLElement) {
  placeMenu(panel, anchor, {
    width: 560, align: 'right', chromeHeight: 56, rowHeight: 30, rowGap: 2,
    maxRows: 9, minRows: 3, listSelector: '.preset-picker-list'
  })
}

// The model menu hugs its combobox, keeps eight whole option rows at most, and
// steps to the other side of the field rather than covering the caret.
const MODEL_MENU_CHROME = 10
const MODEL_MENU_ROW = 30
const MODEL_MENU_ROW_GAP = 2
const MODEL_MENU_ROWS = 8
const MODEL_MENU_MIN_ROWS = 3

function modelMenuRows(space: number): number {
  return Math.max(0, Math.min(MODEL_MENU_ROWS,
    Math.floor((space - MODEL_MENU_CHROME + MODEL_MENU_ROW_GAP) / (MODEL_MENU_ROW + MODEL_MENU_ROW_GAP))))
}

function placeModelMenu(panel: HTMLDivElement, anchor: HTMLElement) {
  const rect = anchor.getBoundingClientRect()
  const edge = 8
  const gap = 4
  const width = Math.min(
    Math.max(Number.isFinite(rect.width) ? rect.width : 0, 220),
    Math.max(0, window.innerWidth - edge * 2)
  )
  const spaceBelow = window.innerHeight - rect.bottom - gap - edge
  const spaceAbove = rect.top - gap - edge
  const usable = MODEL_MENU_CHROME + MODEL_MENU_MIN_ROWS * MODEL_MENU_ROW +
    (MODEL_MENU_MIN_ROWS - 1) * MODEL_MENU_ROW_GAP
  // Below by default; above when only that side fits a usable list, or when
  // neither side does and the room above is the larger one.
  const below = spaceBelow >= usable || (spaceAbove < usable && spaceBelow >= spaceAbove)
  const rows = Math.max(1, modelMenuRows(below ? spaceBelow : spaceAbove))
  const listHeight = rows * MODEL_MENU_ROW + (rows - 1) * MODEL_MENU_ROW_GAP
  const maxHeight = Math.min(MODEL_MENU_CHROME + listHeight, Math.max(0, window.innerHeight - edge * 2))
  const list = panel.querySelector?.<HTMLElement>('.model-picker-list')
  if (list) list.style.maxHeight = `${Math.max(0, maxHeight - MODEL_MENU_CHROME)}px`
  panel.style.width = `${width}px`
  panel.style.maxHeight = `${maxHeight}px`
  panel.style.left = `${Math.max(edge, Math.min(rect.left, window.innerWidth - width - edge))}px`
  // Measured so an above-flip sits flush against the field even when the list
  // is shorter than its cap.
  const height = Math.min(maxHeight, panel.offsetHeight || maxHeight)
  const top = below ? rect.bottom + gap : rect.top - gap - height
  panel.style.top = `${Math.max(edge, Math.min(top, Math.max(edge, window.innerHeight - height - edge)))}px`
}

function placeTip(
  tip: HTMLElement,
  rect: { left: number; top: number; bottom: number },
  offset: number
): { left: number; top: number; below: boolean } {
  const left = Math.round(Math.min(
    Math.max(8, rect.left),
    Math.max(8, window.innerWidth - tip.offsetWidth - 8)
  ))
  const below = rect.top - tip.offsetHeight - offset < 8
  const top = Math.round(below ? rect.bottom + offset : rect.top - tip.offsetHeight - offset)
  return { left, top, below }
}

// Pickers are fixed-positioned, so they follow whichever box actually scrolls:
// the dialog body in the standalone window, the settings page in the embedded one.
function bodyScrollParent(node: HTMLElement | null | undefined): HTMLElement | null {
  if (!node) return null
  return node.closest<HTMLElement>('.settings-content') ?? node
}

type PresetTip = {
  key: string
  kind: 'name' | 'peak'
  text?: string
  entries?: PeakTipEntry[]
  rect: { left: number; top: number; bottom: number }
  below: boolean
  left?: number
  top?: number
}

type PeakTip = {
  rowId: number
  entries: PeakTipEntry[]
  rect: { left: number; top: number; bottom: number }
  below: boolean
  left?: number
  top?: number
}

export function PriceOverridesPanel({ initialModel, models, unpricedModels, windowModelTokens, seenModelTokens,
  onSaved, footerTarget, onStatusChange }: PriceOverridesModelProps & {
  onSaved: () => void | Promise<void>
  footerTarget: HTMLElement | null
  onStatusChange?: (status: PriceOverridesPanelStatus) => void
}) {
  return PriceOverridesView({ initialModel, models, unpricedModels, windowModelTokens, seenModelTokens,
    onSaved, footerTarget, onStatusChange, shell: 'embedded' })
}

export function PriceOverridesDialog({ initialModel, models, unpricedModels, windowModelTokens, seenModelTokens,
  onClose, stacked, onSaved }: PriceOverridesModelProps & {
  onClose: () => void; stacked?: boolean; onSaved: () => void | Promise<void>
}) {
  return PriceOverridesView({ initialModel, models, unpricedModels, windowModelTokens, seenModelTokens,
    onClose, stacked, onSaved, shell: 'dialog' })
}

function PriceOverridesView({ initialModel, models, unpricedModels, windowModelTokens, seenModelTokens,
  onClose, stacked, onSaved, footerTarget, onStatusChange, shell }: PriceOverridesModelProps & {
  onClose?: () => void; stacked?: boolean; onSaved: () => void | Promise<void>
  footerTarget?: HTMLElement | null; onStatusChange?: (status: PriceOverridesPanelStatus) => void
  shell: 'dialog' | 'embedded'
}) {
  const [rows, setRows] = useState<PriceRow[] | null>(null)
  const [presets, setPresets] = useState<PricePreset[]>([])
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [loadFailed, setLoadFailed] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [changed, setChanged] = useState(false)
  const [savedHint, setSavedHint] = useState(false)
  const [pickerRowId, setPickerRowId] = useState<number | null>(null)
  const [presetQuery, setPresetQuery] = useState('')
  const [activePreset, setActivePreset] = useState(0)
  const [presetTip, setPresetTip] = useState<PresetTip | null>(null)
  const [peakTip, setPeakTip] = useState<PeakTip | null>(null)
  const [modelPicker, setModelPicker] = useState<{ rowId: number } | null>(null)
  const [modelActive, setModelActive] = useState(0)
  const [modelTip, setModelTip] = useState<PresetTip | null>(null)
  const [expandedTierRows, setExpandedTierRows] = useState<readonly number[]>([])
  const nextId = useRef(0)
  const baseline = useRef<{ rows: PriceRow[]; nextId: number } | null>(null)
  const savingRef = useRef(false)
  const focusRow = useRef<number | null>(null)
  const pickerAnchor = useRef<HTMLButtonElement | null>(null)
  const presetMenu = useRef<HTMLDivElement>(null)
  const activePresetOption = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const presetTipRef = useRef<HTMLSpanElement>(null)
  const peakTipRef = useRef<HTMLSpanElement>(null)
  const selectSearchOnOpen = useRef(false)
  const tableWrap = useRef<HTMLDivElement>(null)
  const dialogBody = useRef<HTMLDivElement>(null)
  const presetMenuId = useId()
  const modelMenuId = useId()
  const modelListId = useId()
  const modelMenu = useRef<HTMLDivElement>(null)
  const modelAnchor = useRef<HTMLElement | null>(null)
  const modelInputs = useRef(new Map<number, HTMLInputElement>())
  const activeModelOption = useRef<HTMLButtonElement>(null)
  const modelTipRef = useRef<HTMLSpanElement>(null)
  const caretRow = useRef<number | null>(null)
  const restoringModelFocus = useRef(false)

  useEffect(() => {
    let active = true
    const api = typeof window !== 'undefined' ? window.usageApi : undefined
    if (!api) return
    api.getPricingSettings().then((settings) => {
      if (!active) return
      const next = initialRows(settings, initialModel)
      nextId.current = next.length
      baseline.current = { rows: cloneRows(next), nextId: next.length }
      if (initialModel) {
        focusRow.current = next.find((row) =>
          row.model.toLowerCase() === initialModel.trim().toLowerCase())?.id ?? null
      }
      setRows(next)
      setChanged(false)
      setSavedHint(false)
    }).catch(() => { if (active) setLoadFailed(true) })
    setPresets([])
    api.getPricePresets?.().then((loadedPresets) => {
      if (active) setPresets(loadedPresets)
    }).catch(() => { /* Manual pricing remains available without presets. */ })
    return () => { active = false }
  }, [initialModel, loadAttempt])

  // The settings window drives its own navigation guard from this status.
  useLayoutEffect(() => {
    onStatusChange?.({ changed, saving })
  }, [changed, onStatusChange, saving])

  const filteredPresets = useMemo(
    () => filterPricePresets(presets, presetQuery),
    [presets, presetQuery]
  )

  const pickerModelRow = modelPicker === null ? undefined : rows?.find((row) => row.id === modelPicker.rowId)
  const modelQuery = pickerModelRow?.model ?? ''
  const modelCandidates = modelPicker === null
    ? []
    : filterModelCandidates(models, rows ?? [], modelPicker.rowId, modelQuery, unpricedModels,
      windowModelTokens, seenModelTokens)
  const activeModelIndex = Math.min(modelActive, Math.max(0, modelCandidates.length - 1))
  const modelOptionId = (index: number) => `${modelMenuId}-option-${index}`

  useEffect(() => {
    setActivePreset(0)
  }, [presetQuery, pickerRowId])

  const closePicker = useCallback((restoreFocus = true) => {
    if (presetMenu.current?.matches(':popover-open')) {
      presetMenu.current.hidePopover()
    }
    setPickerRowId(null)
    setPresetQuery('')
    setPresetTip(null)
    setPeakTip(null)
    if (restoreFocus) pickerAnchor.current?.focus()
  }, [])

  function hideModelPicker() {
    setModelPicker(null)
    setModelTip(null)
    if (modelMenu.current?.matches(':popover-open')) modelMenu.current.hidePopover()
  }

  const focusModelInput = useCallback((input: HTMLInputElement, caretToEnd = false) => {
    // focus() dispatches onFocus synchronously. Only user focus should open
    // the filtered list; an explicit browse or restore keeps its own state.
    restoringModelFocus.current = true
    try {
      if (input.ownerDocument.activeElement !== input) input.focus()
      if (caretToEnd) input.setSelectionRange(input.value.length, input.value.length)
    } finally {
      restoringModelFocus.current = false
    }
  }, [])

  function closeModelPicker(restoreFocus = true) {
    const rowId = modelPicker?.rowId
    hideModelPicker()
    const input = restoreFocus && rowId !== undefined ? modelInputs.current.get(rowId) : undefined
    if (input) focusModelInput(input)
  }

  // Only the preset menu or the model menu may be in the top layer at once.
  function openModelPicker(row: PriceRow) {
    closePicker(false)
    modelAnchor.current = modelInputs.current.get(row.id) ?? modelAnchor.current
    setModelPicker({ rowId: row.id })
    setModelActive(0)
    setModelTip(null)
  }

  function selectModel(row: PriceRow, model: string) {
    edit(row.id, (item) => ({ ...item, model }))
    caretRow.current = row.id
    hideModelPicker()
  }

  function changeModel(row: PriceRow, value: string) {
    edit(row.id, (item) => ({ ...item, model: value }))
    if (modelPicker?.rowId === row.id) {
      setModelActive(0)
      setModelTip(null)
      return
    }
    openModelPicker(row)
  }

  function blurModelRow(row: PriceRow) {
    if (modelPicker?.rowId === row.id) closeModelPicker(false)
    if (!row.isNew) return
    const typed = row.model.trim()
    if (!typed) return
    const canonical = allowedModelNames(models).get(typed.toLowerCase())
    if (!canonical) {
      setError(`模型 ${typed} 未在用量记录中出现，请从下拉列表选择。`)
      return
    }
    const taken = new Set((rows ?? [])
      .filter((item) => item.id !== row.id)
      .map((item) => item.model.trim().toLowerCase())
      .filter(Boolean))
    if (taken.has(typed.toLowerCase())) {
      setError(`模型 ${typed} 已在其他行中使用，请选择其他模型。`)
      return
    }
    if (canonical !== row.model) {
      setRows((list) => list?.map((item) => item.id === row.id ? { ...item, model: canonical } : item) ?? null)
      setChanged(true)
    }
    setError('')
  }

  const dismissModelPickerOutside = useEffectEvent((event: PointerEvent) => {
    if (!pickerModelRow) return
    const path = event.composedPath()
    const combobox = modelInputs.current.get(pickerModelRow.id)?.closest('.price-model-combobox')
    if ((combobox && path.includes(combobox)) || (modelMenu.current && path.includes(modelMenu.current))) return
    blurModelRow(pickerModelRow)
  })

  const modelPickerOpen = modelPicker !== null
  useLayoutEffect(() => {
    if (!modelPickerOpen) return
    const onPointerDown = (event: PointerEvent) => dismissModelPickerOutside(event)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [modelPickerOpen])

  function onModelKeyDown(event: ReactKeyboardEvent<HTMLInputElement>, row: PriceRow) {
    if (event.nativeEvent?.isComposing) return
    const open = modelPicker?.rowId === row.id
    if (event.key === 'Escape') {
      if (!open) return
      event.preventDefault()
      event.stopPropagation()
      closeModelPicker()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) { openModelPicker(row); return }
      if (modelCandidates.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setModelActive((index) => (index + step + modelCandidates.length) % modelCandidates.length)
      setModelTip(null)
      return
    }
    // Enter belongs to the picker or to the 保存 button, never to an implicit
    // submit right after a selection.
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!open) return
      const chosen = modelCandidates[activeModelIndex]
      if (chosen) selectModel(row, chosen)
    }
  }

  useLayoutEffect(() => {
    const panel = presetMenu.current
    const anchor = pickerAnchor.current
    if (pickerRowId === null || !panel || !anchor) return
    if (!panel.matches(':popover-open')) panel.showPopover()
    placePresetMenu(panel, anchor)
    searchInput.current?.focus()
    if (selectSearchOnOpen.current) {
      selectSearchOnOpen.current = false
      searchInput.current?.select()
    }
    const clearTip = () => setPresetTip(null)
    const reposition = () => {
      clearTip()
      if (!panel.matches(':popover-open') || !pickerAnchor.current) return
      placePresetMenu(panel, pickerAnchor.current)
    }
    const scroller = tableWrap.current
    const bodyScroller = bodyScrollParent(dialogBody.current)
    window.addEventListener('resize', reposition)
    window.addEventListener('blur', clearTip)
    scroller?.addEventListener('scroll', reposition, { passive: true })
    bodyScroller?.addEventListener('scroll', reposition, { passive: true })
    return () => {
      window.removeEventListener('resize', reposition)
      window.removeEventListener('blur', clearTip)
      scroller?.removeEventListener('scroll', reposition)
      bodyScroller?.removeEventListener('scroll', reposition)
    }
  }, [pickerRowId])

  useLayoutEffect(() => {
    if (pickerRowId !== null) activePresetOption.current?.scrollIntoView({ block: 'nearest' })
  }, [activePreset, pickerRowId, filteredPresets])

  useLayoutEffect(() => {
    const panel = modelMenu.current
    const anchor = modelAnchor.current
    if (modelPicker === null || !panel || !anchor) return
    if (!panel.matches(':popover-open')) panel.showPopover()
    placeModelMenu(panel, anchor)
    const clearTip = () => setModelTip(null)
    const reposition = () => {
      clearTip()
      if (!panel.matches(':popover-open') || !modelAnchor.current) return
      placeModelMenu(panel, modelAnchor.current)
    }
    const scroller = tableWrap.current
    const bodyScroller = bodyScrollParent(dialogBody.current)
    window.addEventListener('resize', reposition)
    window.addEventListener('blur', clearTip)
    scroller?.addEventListener('scroll', reposition, { passive: true })
    bodyScroller?.addEventListener('scroll', reposition, { passive: true })
    return () => {
      window.removeEventListener('resize', reposition)
      window.removeEventListener('blur', clearTip)
      scroller?.removeEventListener('scroll', reposition)
      bodyScroller?.removeEventListener('scroll', reposition)
    }
  }, [modelPicker])

  useLayoutEffect(() => {
    if (modelPicker !== null) activeModelOption.current?.scrollIntoView({ block: 'nearest' })
  }, [activeModelIndex, modelPicker, modelCandidates.length])

  // Filtering changes how tall the list is, so an above-flip has to be measured
  // again: otherwise it keeps the position of the previous row count and either
  // floats away from the field or creeps over it.
  useLayoutEffect(() => {
    if (modelPicker === null) return
    const panel = modelMenu.current
    const anchor = modelAnchor.current
    if (!panel || !anchor || !panel.matches(':popover-open')) return
    placeModelMenu(panel, anchor)
  }, [modelPicker, modelCandidates.length])

  useLayoutEffect(() => {
    const tip = presetTipRef.current
    if (!presetTip || !tip) return
    const { left, top, below } = placeTip(tip, presetTip.rect, 4)
    if (presetTip.left !== left || presetTip.top !== top || presetTip.below !== below) {
      setPresetTip((current) => current?.key === presetTip.key && current.kind === presetTip.kind
        ? { ...current, left, top, below } : current)
    }
  }, [presetTip])

  useLayoutEffect(() => {
    const tip = modelTipRef.current
    if (!modelTip || !tip) return
    const { left, top, below } = placeTip(tip, modelTip.rect, 4)
    if (modelTip.left !== left || modelTip.top !== top || modelTip.below !== below) {
      setModelTip((current) => current?.key === modelTip.key ? { ...current, left, top, below } : current)
    }
  }, [modelTip])

  // A picked model keeps focus and the caret at the end of the input, so the
  // user can keep typing instead of being thrown into the rate fields.
  useEffect(() => {
    const rowId = caretRow.current
    if (rowId === null) return
    caretRow.current = null
    const input = modelInputs.current.get(rowId)
    if (input) focusModelInput(input, true)
  }, [focusModelInput, rows])

  useLayoutEffect(() => {
    const tip = peakTipRef.current
    if (!peakTip || !tip) return
    const { left, top, below } = placeTip(tip, peakTip.rect, 6)
    if (peakTip.left !== left || peakTip.top !== top || peakTip.below !== below) {
      setPeakTip((current) => current?.rowId === peakTip.rowId
        ? { ...current, left, top, below } : current)
    }
  }, [peakTip])

  // Escape only dismisses this floating bubble, never the whole dialog.
  useEffect(() => {
    if (!peakTip) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setPeakTip(null)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [peakTip])

  const peakTipOpen = peakTip !== null
  useEffect(() => {
    if (!peakTipOpen) return
    const clear = () => setPeakTip(null)
    const scroller = tableWrap.current
    const bodyScroller = bodyScrollParent(dialogBody.current)
    window.addEventListener('resize', clear)
    window.addEventListener('blur', clear)
    scroller?.addEventListener('scroll', clear, { passive: true })
    bodyScroller?.addEventListener('scroll', clear, { passive: true })
    return () => {
      window.removeEventListener('resize', clear)
      window.removeEventListener('blur', clear)
      scroller?.removeEventListener('scroll', clear)
      bodyScroller?.removeEventListener('scroll', clear)
    }
  }, [peakTipOpen])

  function edit(id: number, update: (row: PriceRow) => PriceRow) {
    setRows((list) => list?.map((row) => row.id === id ? update(row) : row) ?? null)
    setChanged(true)
    setSavedHint(false)
    setError('')
  }
  function addRow() {
    const id = nextId.current++
    focusRow.current = id
    setSavedHint(false)
    setRows((list) => [...(list ?? []), { id, model: '', rates: {}, isNew: true }])
  }
  function removeRow(row: PriceRow) {
    if (pickerRowId === row.id) closePicker(false)
    if (modelPicker?.rowId === row.id) hideModelPicker()
    if (peakTip?.rowId === row.id) setPeakTip(null)
    setExpandedTierRows((ids) => ids.filter((id) => id !== row.id))
    setSavedHint(false)
    setRows((list) => list?.filter(({ id }) => row.id !== id) ?? null)
    if (!row.isNew) setChanged(true)
    setError('')
  }
  function toggleTiers(row: PriceRow) {
    setExpandedTierRows((ids) => ids.includes(row.id)
      ? ids.filter((id) => id !== row.id)
      : [...ids, row.id])
  }
  function addTier(row: PriceRow) {
    edit(row.id, (item) => {
      const tiers = item.tiers ?? []
      return {
        ...item,
        // A first band defaults to the usual long-context break point; later ones stay blank.
        tiers: [...tiers, { id: nextTierId(tiers), threshold: tiers.length ? '' : '200000', rates: {} }]
      }
    })
  }
  function editTier(rowId: number, tierId: number, update: (tier: PriceTierDraft) => PriceTierDraft) {
    edit(rowId, (item) => ({
      ...item,
      tiers: (item.tiers ?? []).map((tier) => tier.id === tierId ? update(tier) : tier)
    }))
  }
  function removeTier(row: PriceRow, tierId: number) {
    edit(row.id, (item) => ({ ...item, tiers: (item.tiers ?? []).filter((tier) => tier.id !== tierId) }))
  }
  function togglePeak(row: PriceRow, button: HTMLButtonElement) {
    edit(row.id, (item) => ({ ...item, multipliersEnabled: item.multipliersEnabled === false }))
    const next = { ...row, multipliersEnabled: row.multipliersEnabled === false }
    const tip = rowPeakTip(next, button.getBoundingClientRect())
    setPeakTip(tip)
  }
  function rowPeakTip(
    row: PriceRow,
    rect: { left: number; top: number; bottom: number }
  ): PeakTip | null {
    const entries = describePeakSchedules(row.multipliers, localTimeZone()).map(({ schedule, factor }) => ({
      heading: peakScheduleHeading(factor),
      schedule,
      prices: rowPeakPriceLine(row, factor),
    }))
    if (!entries.length) return null
    return {
      rowId: row.id,
      entries,
      rect,
      below: false,
    }
  }
  function showRowPeakTip(row: PriceRow, button: HTMLButtonElement) {
    setPeakTip(rowPeakTip(row, button.getBoundingClientRect()))
  }
  function openPicker(row: PriceRow, button: HTMLButtonElement) {
    if (pickerRowId === row.id && presetMenu.current?.matches(':popover-open')) {
      closePicker()
      return
    }
    const initialQuery = row.model.trim()
    pickerAnchor.current = button
    selectSearchOnOpen.current = initialQuery !== ''
    setPresetTip(null)
    setPeakTip(null)
    if (modelPicker !== null) hideModelPicker()
    setPresetQuery(initialQuery)
    setActivePreset(0)
    setPickerRowId(row.id)
  }
  function selectPreset(preset: PricePreset) {
    if (pickerRowId === null) return
    edit(pickerRowId, (row) => applyPresetToRow(row, preset))
    closePicker()
  }
  function onPresetKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closePicker()
      return
    }
    if (event.key === 'Enter') event.preventDefault()
    if (filteredPresets.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActivePreset((index) => (index + 1) % filteredPresets.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActivePreset((index) => (index + filteredPresets.length - 1) % filteredPresets.length)
    } else if (event.key === 'Enter') {
      const chosen = filteredPresets[activePreset] ?? filteredPresets[0]
      if (chosen) selectPreset(chosen)
    }
  }

  function resetChanges() {
    const saved = baseline.current
    if (rows === null || saving || savingRef.current || !changed || !saved) return
    closePicker(false)
    hideModelPicker()
    setPeakTip(null)
    nextId.current = saved.nextId
    setRows(cloneRows(saved.rows))
    setChanged(false)
    setSavedHint(false)
    setError('')
  }

  async function submit() {
    if (rows === null || savingRef.current || !changed) return
    const result = parseRows(rows, models)
    if (result.error !== undefined) { setError(result.error); return }
    savingRef.current = true
    setSaving(true)
    setSavedHint(false)
    setError('')
    try {
      await window.usageApi.savePricingSettings(result.settings)
    } catch {
      savingRef.current = false
      setSaving(false)
      setError('保存失败，请重试。')
      return
    }
    // The saved settings become the new baseline so a later 重置改动 returns here.
    const savedRows = initialRows(result.settings)
    nextId.current = savedRows.length
    baseline.current = { rows: cloneRows(savedRows), nextId: savedRows.length }
    if (shell === 'embedded') {
      // Keep `saving` true through the reprice so the settings window cannot
      // leave while usage costs are still being recalculated.
      try {
        await onSaved()
      } catch {
        setError('价格已保存，费用刷新失败。')
      }
      savingRef.current = false
      setRows(savedRows)
      setChanged(false)
      setSaving(false)
      setSavedHint(true)
      return
    }
    // The standalone dialog still closes after saving; keep it busy meanwhile.
    void onSaved()
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  const form = (
    <form className={shell === 'dialog' ? 'dialog-form' : 'price-panel-form'} onSubmit={save} aria-busy={saving}
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape') return
        if (presetMenu.current?.matches(':popover-open')) {
          event.preventDefault()
          event.stopPropagation()
          closePicker()
          return
        }
        // The model menu lives in the top layer, so Escape must only collapse
        // it: the dialog's own cancel step is handled after it is gone.
        if (modelMenu.current?.matches(':popover-open')) {
          event.preventDefault()
          event.stopPropagation()
          closeModelPicker()
        }
      }}>
      <div className="dialog-body price-dialog-body" ref={dialogBody}>
          {rows === null ? (
            <div className="price-placeholder">
              {loadFailed ? <><span role="alert">无法读取模型价格设置。</span><button className="action-button" type="button"
                onClick={() => { setLoadFailed(false); setLoadAttempt((n) => n + 1) }}>重试</button></>
                : <span role="status">正在读取设置…</span>}
            </div>
          ) : (
            <>
              <div className="price-table-toolbar">
                <button type="button" className="action-button" disabled={saving} onClick={addRow}>
                  <Plus size={14} aria-hidden="true" />添加模型
                </button>
                <span>美元 / 百万 token</span>
              </div>
              <div className="price-table-wrap" ref={tableWrap}>
                <table className="price-table" aria-label="自定义模型价格">
                  <colgroup>
                    <col className="price-model-col" />
                    {priceFields.map(([key]) => <col key={key} />)}
                    <col className="price-preset-col" />
                    <col className="price-delete-col" />
                  </colgroup>
                  <thead><tr>
                    <th scope="col">模型 ID</th>
                    {priceFields.map(([key, label]) => <th key={key} scope="col">{label}</th>)}
                    <th scope="col">预设</th>
                    <th scope="col"><span className="sr-only">移除模型</span></th>
                  </tr></thead>
                  <tbody>
                    {rows.length === 0 && <tr><td className="empty-cell" colSpan={7}>暂无自定义模型价格</td></tr>}
                    {rows.map((row) => {
                      const model = row.model || '新模型'
                      const pickingHere = pickerRowId === row.id
                      const pickingModelHere = modelPicker?.rowId === row.id
                      const enabled = row.multipliersEnabled !== false
                      const peaks = timeScheduleMultipliers(row.multipliers)
                      const tiers = row.tiers ?? []
                      const tiersOpen = expandedTierRows.includes(row.id)
                      return (
                        <Fragment key={row.id}>
                          <tr>
                            <td>
                              <div className="price-model-line">
                                {row.isNew ? (
                                  <div className="price-model-combobox" onBlur={(event) => {
                                    const next = event.relatedTarget as Node | null
                                    if (next && (event.currentTarget.contains(next) ||
                                        modelMenu.current?.contains(next))) return
                                    blurModelRow(row)
                                  }}>
                                    <input className="price-field price-model-input" aria-label="模型 ID"
                                      role="combobox" aria-autocomplete="list" aria-expanded={pickingModelHere}
                                      aria-controls={modelListId}
                                      aria-activedescendant={pickingModelHere && modelCandidates.length > 0
                                        ? modelOptionId(activeModelIndex) : undefined}
                                      autoComplete="off"
                                      placeholder="模型 ID" value={row.model} spellCheck={false} disabled={saving}
                                      ref={(node) => {
                                        if (node) modelInputs.current.set(row.id, node)
                                        else modelInputs.current.delete(row.id)
                                        if (node && focusRow.current === row.id && !row.model) { node.focus(); focusRow.current = null }
                                      }}
                                      onFocus={() => {
                                        if (!restoringModelFocus.current && modelPicker?.rowId !== row.id) openModelPicker(row)
                                      }}
                                      onChange={(event) => changeModel(row, event.target.value)}
                                      onKeyDown={(event) => onModelKeyDown(event, row)} />
                                  </div>
                                ) : (
                                  <span className="price-model-name wrap-anywhere">{row.model}</span>
                                )}
                                <button type="button" className="price-tier-pill" aria-expanded={tiersOpen}
                                  disabled={saving} onClick={() => toggleTiers(row)}>
                                  {tiers.length ? `阶梯 ${tiers.length}` : '阶梯'}
                                </button>
                                {peaks.length ? (
                                  <button type="button" role="switch" aria-checked={enabled}
                                    className="price-peak-pill" disabled={saving}
                                    onPointerEnter={(event) => showRowPeakTip(row, event.currentTarget)}
                                    onPointerLeave={() => setPeakTip(null)}
                                    onFocus={(event) => showRowPeakTip(row, event.currentTarget)}
                                    onBlur={() => setPeakTip(null)}
                                    onClick={(event) => togglePeak(row, event.currentTarget)}>
                                    <Clock size={11} aria-hidden="true" />峰谷
                                  </button>
                                ) : null}
                              </div>
                            </td>
                            {priceFields.map(([key, label], index) => (
                              <td key={key}><input className="price-field" aria-label={`${model} ${label}单价`}
                                placeholder={index < 2 ? '—' : '可选'} inputMode="decimal" disabled={saving} value={row.rates[key] ?? ''}
                                ref={(node) => { if (node && index === 0 && focusRow.current === row.id) { node.focus(); focusRow.current = null } }}
                                onChange={(event) => edit(row.id, (item) => ({ ...item, rates: { ...item.rates, [key]: event.target.value } }))} /></td>
                            ))}
                            <td>
                              <button type="button" className="price-preset-trigger" disabled={saving || presets.length === 0}
                                aria-haspopup="listbox" aria-controls={presetMenuId} aria-expanded={pickingHere}
                                onClick={(event) => openPicker(row, event.currentTarget)}>
                                <span>选择预设</span>
                                <ChevronDown size={13} aria-hidden="true" />
                              </button>
                            </td>
                            <td><button type="button" className="icon-button" aria-label={`移除 ${model}`} title={`移除 ${model}`}
                              disabled={saving} onClick={() => removeRow(row)}><X size={15} aria-hidden="true" /></button></td>
                          </tr>
                          {tiersOpen && (
                            <tr className="price-tier-subrow">
                              <td colSpan={7}>
                                <div className="price-tier-list">
                                  {tiers.map((tier) => (
                                    <div className="price-tier-line" key={tier.id}>
                                      <label className="price-tier-threshold">
                                        <span className="price-tier-prefix" aria-hidden="true">&gt;</span>
                                        <input className="price-field" aria-label={`${model} 阶梯阈值`}
                                          placeholder="200000" inputMode="numeric" autoComplete="off" spellCheck={false}
                                          disabled={saving} value={tier.threshold}
                                          onChange={(event) => editTier(row.id, tier.id,
                                            (draft) => ({ ...draft, threshold: event.target.value }))} />
                                      </label>
                                      {priceFields.map(([key, label]) => (
                                        <input className="price-field" key={key} aria-label={`${model} 阶梯${label}单价`}
                                          placeholder={label} inputMode="decimal" disabled={saving}
                                          value={tier.rates[key] ?? ''}
                                          onChange={(event) => editTier(row.id, tier.id, (draft) => ({
                                            ...draft, rates: { ...draft.rates, [key]: event.target.value }
                                          }))} />
                                      ))}
                                      <button type="button" className="icon-button" aria-label={`移除 ${model} 阶梯`}
                                        title={`移除 ${model} 阶梯`} disabled={saving}
                                        onClick={() => removeTier(row, tier.id)}><X size={15} aria-hidden="true" /></button>
                                    </div>
                                  ))}
                                </div>
                                <button type="button" className="price-tier-add" disabled={saving} onClick={() => addTier(row)}>
                                  <Plus size={12} aria-hidden="true" />添加阶梯
                                </button>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <div ref={presetMenu} id={presetMenuId} popover="auto" className="preset-picker-menu"
                role="dialog" aria-label="选择模型价格预设"
                onKeyDown={onPresetKeyDown}
                onToggle={(event) => {
                  if (!event.currentTarget.matches(':popover-open')) {
                    setPickerRowId(null)
                    setPresetQuery('')
                    setPresetTip(null)
                    setPeakTip(null)
                  }
                }}>
                <div className="preset-picker-search-wrap">
                  <input ref={searchInput} type="search" className="price-field preset-picker-search"
                    aria-label="搜索预设模型" placeholder="搜索模型或厂商，如 deepseek / opus / qwen…"
                    value={presetQuery} spellCheck={false}
                    onChange={(event) => { setPresetTip(null); setPresetQuery(event.target.value) }} />
                  {presetQuery !== '' && (
                    <button type="button" className="preset-picker-clear" aria-label="清空搜索" tabIndex={-1}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => { setPresetTip(null); setPresetQuery(''); searchInput.current?.focus() }}>
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="preset-picker-list" role="listbox" aria-label="预设价格列表"
                  onScroll={() => { setPresetTip(null); setPeakTip(null) }}
                  onPointerLeave={() => { setPresetTip(null); setPeakTip(null) }}>
                  {filteredPresets.length === 0 ? (
                    <p className="preset-picker-empty">未找到匹配的模型预设</p>
                  ) : filteredPresets.map((preset, index) => {
                    const rateSummary = [
                      `入 ${formatPresetRate(preset.inputCostPerMillionTokens)}`,
                      `出 ${formatPresetRate(preset.outputCostPerMillionTokens)}`,
                      ...(preset.cacheReadCostPerMillionTokens === undefined ? [] : [`读 ${formatPresetRate(preset.cacheReadCostPerMillionTokens)}`]),
                      ...(preset.cacheWriteCostPerMillionTokens === undefined ? [] : [`创 ${formatPresetRate(preset.cacheWriteCostPerMillionTokens)}`])
                    ].join(' · ')
                    const peakEntries = presetPeakEntries(preset, localTimeZone())
                    return (
                      <button key={preset.id} type="button" role="option" aria-selected={index === activePreset}
                        tabIndex={-1} ref={index === activePreset ? activePresetOption : undefined}
                        className="preset-picker-option" data-active={index === activePreset}
                        onPointerEnter={(event) => {
                          setActivePreset(index)
                          setPeakTip(null)
                          if ((event.target as HTMLElement | null)?.closest?.('.preset-peak-mark')) return
                          const strong = event.currentTarget.querySelector<HTMLElement>('.preset-option-main strong')
                          if (!strong || strong.scrollWidth <= strong.clientWidth) {
                            setPresetTip(null)
                            return
                          }
                          setPresetTip({
                            key: preset.id,
                            text: preset.modelId,
                            kind: 'name',
                            rect: event.currentTarget.getBoundingClientRect(),
                            below: false
                          })
                        }}
                        onPointerLeave={() => setPresetTip(null)}
                        onClick={() => selectPreset(preset)}>
                        <span className="preset-option-main">
                          <strong>{preset.modelId}</strong>
                        </span>
                        <span className="preset-option-rates">
                          {peakEntries.length > 0 && (
                            <span className="preset-peak-mark"
                              onPointerEnter={(event) => {
                                event.stopPropagation()
                                setActivePreset(index)
                                setPresetTip({
                                  key: preset.id,
                                  entries: peakEntries,
                                  kind: 'peak',
                                  rect: event.currentTarget.getBoundingClientRect(),
                                  below: false
                                })
                              }}
                              onPointerLeave={() => setPresetTip(null)}>
                              <Clock size={12} aria-hidden="true" />
                            </span>
                          )}
                          <span>{rateSummary}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>
                {presetTip && (
                  <span ref={presetTipRef} className="preset-picker-tip" role="tooltip"
                    data-placement={presetTip.below ? 'below' : 'above'}
                    data-kind={presetTip.kind}
                    style={{
                      left: presetTip.left ?? Math.max(8, presetTip.rect.left),
                      top: presetTip.top ?? Math.max(8, presetTip.rect.top),
                      visibility: presetTip.left === undefined ? 'hidden' : 'visible'
                    }}>
                    {presetTip.kind === 'peak' ? presetTip.entries?.map((entry, index) => (
                      <span className="price-peak-tip-entry" key={index}>
                        <span className="price-peak-tip-heading">{entry.heading}</span>
                        {entry.prices && <span className="price-peak-tip-prices">{entry.prices}</span>}
                        <span className="price-peak-tip-schedule">{entry.schedule}</span>
                      </span>
                    )) : presetTip.text}
                  </span>
                )}
              </div>
              <div ref={modelMenu} id={modelMenuId} popover="manual" className="model-picker-menu"
                role="dialog" aria-label="选择已出现的模型"
                onPointerDown={(event) => event.preventDefault()}>
                <div id={modelListId} className="model-picker-list" role="listbox" aria-label="已出现模型列表"
                  onScroll={() => setModelTip(null)}
                  onPointerLeave={() => setModelTip(null)}>
                  {modelCandidates.length === 0 ? (
                    <p className="model-picker-empty">未找到已出现的模型</p>
                  ) : modelCandidates.map((candidate, index) => {
                    const active = index === activeModelIndex
                    return (
                      <button key={candidate} type="button" role="option" aria-selected={active}
                        id={modelOptionId(index)}
                        tabIndex={-1} ref={active ? activeModelOption : undefined}
                        className="model-picker-option" data-active={active}
                        onPointerDown={(event) => event.preventDefault()}
                        onPointerEnter={(event) => {
                          setModelActive(index)
                          const name = event.currentTarget.querySelector?.<HTMLElement>('.model-picker-name')
                          if (!name || name.scrollWidth <= name.clientWidth) {
                            setModelTip(null)
                            return
                          }
                          setModelTip({
                            key: candidate,
                            text: candidate,
                            kind: 'name',
                            rect: event.currentTarget.getBoundingClientRect(),
                            below: false
                          })
                        }}
                        onPointerLeave={() => setModelTip(null)}
                        onClick={() => { if (pickerModelRow) selectModel(pickerModelRow, candidate) }}>
                        <span className="model-picker-name">{candidate}</span>
                        {unpricedModels?.has(candidate.toLowerCase()) && (
                          <span className="model-picker-badge">未定价</span>
                        )}
                      </button>
                    )
                  })}
                </div>
                {modelTip && (
                  <span ref={modelTipRef} className="preset-picker-tip" role="tooltip"
                    data-placement={modelTip.below ? 'below' : 'above'}
                    style={{
                      left: modelTip.left ?? Math.max(8, modelTip.rect.left),
                      top: modelTip.top ?? Math.max(8, modelTip.rect.top),
                      visibility: modelTip.left === undefined ? 'hidden' : 'visible'
                    }}>
                    {modelTip.text}
                  </span>
                )}
              </div>
              {peakTip && (
                <span ref={peakTipRef} className="price-peak-tip" role="tooltip"
                  data-placement={peakTip.below ? 'below' : 'above'}
                  style={{
                    left: peakTip.left ?? Math.max(8, peakTip.rect.left),
                    top: peakTip.top ?? Math.max(8, peakTip.rect.top),
                    visibility: peakTip.left === undefined ? 'hidden' : 'visible'
                  }}>
                  {peakTip.entries.map((entry, index) => (
                    <span className="price-peak-tip-entry" key={index}>
                      <span className="price-peak-tip-heading">{entry.heading}</span>
                      {entry.prices && <span className="price-peak-tip-prices">{entry.prices}</span>}
                      <span className="price-peak-tip-schedule">{entry.schedule}</span>
                    </span>
                  ))}
                </span>
              )}
              {error && <p role="alert" className="text-sm text-error">{error}</p>}
            </>
          )}
        </div>
        {shell === 'dialog' && (
          <footer className="dialog-footer">
            <button type="button" className="action-button" disabled={saving}
              onClick={onClose}>取消</button>
            <button type="submit" className="action-button primary-action" disabled={saving || rows === null || !changed}>
              {saving ? '正在保存…' : '保存'}
            </button>
          </footer>
        )}
    </form>
  )

  if (shell === 'dialog') {
    return (
      <UsageDialog title="自定义模型价格" wide stacked={stacked} busy={saving} onClose={onClose!}>
        {form}
      </UsageDialog>
    )
  }

  // The settings page keeps its fixed bottom bar outside the scroll box, so the
  // save/reset controls are portalled into it instead of sitting in the content.
  return (
    <>
      {form}
      {footerTarget ? createPortal(
        <div className="price-panel-footer">
          {savedHint && <span className="price-panel-hint" role="status">已保存</span>}
          <button type="button" className="action-button" disabled={saving || !changed}
            onClick={resetChanges}>重置改动</button>
          <button type="button" className="action-button primary-action"
            disabled={saving || rows === null || !changed} onClick={() => void submit()}>
            {saving ? '正在保存…' : '保存'}
          </button>
        </div>,
        footerTarget
      ) : null}
    </>
  )
}
