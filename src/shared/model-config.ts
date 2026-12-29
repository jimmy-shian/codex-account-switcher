import { isFreePlanType } from './quota-summary'
import type {
  CodexModelPreset,
  ModelCatalogEntry,
  ModelCatalogSnapshot,
  ModelProfileSettings
} from './types'

export const EMPTY_MODEL_CATALOG: ModelCatalogSnapshot = {
  models: [],
  reasoningEfforts: []
}

export const DEFAULT_PAID_MODEL_PRESET: CodexModelPreset = {
  model: 'gpt-6.3-astra',
  reasoningEffort: 'ultra'
}

export const DEFAULT_FREE_MODEL_PRESET: CodexModelPreset = {
  model: 'gpt-6-luna',
  reasoningEffort: 'high'
}

export const DEFAULT_MODEL_PROFILE_SETTINGS: ModelProfileSettings = {
  enabled: true,
  paid: { ...DEFAULT_PAID_MODEL_PRESET },
  free: { ...DEFAULT_FREE_MODEL_PRESET }
}

function normalizePreset(value: unknown, fallback: CodexModelPreset): CodexModelPreset {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...fallback }
  }
  const obj = value as { model?: unknown; reasoningEffort?: unknown }
  const model = typeof obj.model === 'string' ? obj.model.trim() : fallback.model
  const reasoningEffort =
    typeof obj.reasoningEffort === 'string' ? obj.reasoningEffort.trim() : fallback.reasoningEffort
  return { model, reasoningEffort }
}

export function normalizeModelProfileSettings(value: unknown): ModelProfileSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      enabled: DEFAULT_MODEL_PROFILE_SETTINGS.enabled,
      paid: { ...DEFAULT_PAID_MODEL_PRESET },
      free: { ...DEFAULT_FREE_MODEL_PRESET }
    }
  }
  const obj = value as { enabled?: unknown; paid?: unknown; free?: unknown }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_MODEL_PROFILE_SETTINGS.enabled,
    paid: normalizePreset(obj.paid, DEFAULT_PAID_MODEL_PRESET),
    free: normalizePreset(obj.free, DEFAULT_FREE_MODEL_PRESET)
  }
}

export function resolvePresetForAccount(
  planType: string | null | undefined,
  settings: ModelProfileSettings
): CodexModelPreset {
  return isFreePlanType(planType) ? settings.free : settings.paid
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function updateCodexConfigToml(content: string, preset: CodexModelPreset): string {
  const model = preset.model.trim()
  const effort = preset.reasoningEffort.trim()
  if (!model && !effort) return content

  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.length > 0 ? content.split(/\r?\n/) : []
  let firstSectionIdx = lines.findIndex((line) => /^\s*\[/.test(line))
  if (firstSectionIdx < 0) firstSectionIdx = lines.length

  const replaceOrInsertTopLevel = (key: string, value: string): void => {
    if (!value) return
    const assignment = `${key} = "${escapeTomlString(value)}"`
    const keyRe = new RegExp(`^\\s*${key}\\s*=`)
    const existingIdx = lines.findIndex((line, idx) => idx < firstSectionIdx && keyRe.test(line))
    if (existingIdx >= 0) {
      lines[existingIdx] = assignment
      return
    }
    const insertAt = Math.max(0, firstSectionIdx)
    if (insertAt > 0 && lines[insertAt - 1].trim() !== '') {
      lines.splice(insertAt, 0, assignment)
      firstSectionIdx += 1
    } else if (insertAt < lines.length && lines[insertAt].trim().startsWith('[')) {
      lines.splice(insertAt, 0, assignment, '')
      firstSectionIdx += 2
    } else {
      lines.splice(insertAt, 0, assignment)
      firstSectionIdx += 1
    }
  }

  replaceOrInsertTopLevel('model', model)
  replaceOrInsertTopLevel('model_reasoning_effort', effort)
  return lines.join(eol)
}

export function readTopLevelTomlString(content: string, key: string): string | null {
  const lines = content.split(/\r?\n/)
  const keyRe = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`)
  for (const line of lines) {
    if (/^\s*\[/.test(line)) break
    const match = line.match(keyRe)
    if (match) return match[1]
  }
  return null
}

function appendUnique(target: string[], value: unknown): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (!trimmed || target.includes(trimmed)) return
  target.push(trimmed)
}

function extractReasoningEfforts(rawLevels: unknown): string[] {
  if (!Array.isArray(rawLevels)) return []
  const efforts: string[] = []
  for (const item of rawLevels) {
    if (typeof item === 'string') {
      appendUnique(efforts, item)
      continue
    }
    if (item && typeof item === 'object' && 'effort' in item) {
      appendUnique(efforts, (item as { effort?: unknown }).effort)
    }
  }
  return efforts
}

export function buildModelCatalog(sources: {
  cacheModels?: unknown
  configModel?: string | null
  configEffort?: string | null
  savedProfiles?: ModelProfileSettings | null
}): ModelCatalogSnapshot {
  const modelMap = new Map<string, string[]>()
  const allEfforts: string[] = []

  const ensureModel = (slugValue: unknown, efforts: string[] = []): void => {
    if (typeof slugValue !== 'string') return
    const slug = slugValue.trim()
    if (!slug) return
    const existing = modelMap.get(slug) ?? []
    for (const effort of efforts) {
      appendUnique(existing, effort)
      appendUnique(allEfforts, effort)
    }
    modelMap.set(slug, existing)
  }

  if (Array.isArray(sources.cacheModels)) {
    for (const item of sources.cacheModels) {
      if (!item || typeof item !== 'object') continue
      const entry = item as {
        slug?: unknown
        visibility?: unknown
        supported_reasoning_levels?: unknown
      }
      if (entry.visibility === 'hide') continue
      ensureModel(entry.slug, extractReasoningEfforts(entry.supported_reasoning_levels))
    }
  }

  ensureModel(sources.configModel)
  ensureModel(sources.savedProfiles?.paid?.model)
  ensureModel(sources.savedProfiles?.free?.model)

  appendUnique(allEfforts, sources.configEffort)
  appendUnique(allEfforts, sources.savedProfiles?.paid?.reasoningEffort)
  appendUnique(allEfforts, sources.savedProfiles?.free?.reasoningEffort)

  const models: ModelCatalogEntry[] = Array.from(modelMap.entries()).map(([slug, reasoningEfforts]) => ({
    slug,
    reasoningEfforts
  }))

  return { models, reasoningEfforts: allEfforts }
}

export function resolveEffortOptions(catalog: ModelCatalogSnapshot, modelSlug: string): string[] {
  const key = modelSlug.trim()
  const matched = catalog.models.find((item) => item.slug === key)
  if (matched && matched.reasoningEfforts.length > 0) {
    return matched.reasoningEfforts
  }
  return catalog.reasoningEfforts
}
