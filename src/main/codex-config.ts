import fs from 'fs'
import path from 'path'
import {
  buildModelCatalog,
  readTopLevelTomlString,
  resolvePresetForAccount,
  updateCodexConfigToml
} from '@shared/model-config'
import type { ModelCatalogSnapshot, ModelProfileSettings } from '@shared/types'
import { atomicWriteFile } from './auth-atomic'
import { getCodexDir } from './paths'

export function getCodexConfigPath(): string {
  return path.join(getCodexDir(), 'config.toml')
}

export function applyModelPresetToCodexConfig(
  planType: string | null | undefined,
  settings: ModelProfileSettings
): boolean {
  if (!settings.enabled) return false
  const preset = resolvePresetForAccount(planType, settings)
  if (!preset.model.trim() && !preset.reasoningEffort.trim()) return false

  const configPath = getCodexConfigPath()
  let current = ''
  try {
    if (fs.existsSync(configPath)) {
      current = fs.readFileSync(configPath, 'utf8')
    }
  } catch {
    return false
  }
  const next = updateCodexConfigToml(current, preset)
  if (next === current) return false
  try {
    atomicWriteFile(configPath, next)
    return true
  } catch {
    return false
  }
}

export function readModelCatalog(savedProfiles?: ModelProfileSettings | null): ModelCatalogSnapshot {
  const codexDir = getCodexDir()
  let configModel: string | null = null
  let configEffort: string | null = null
  let cacheModels: unknown = null

  try {
    const configPath = path.join(codexDir, 'config.toml')
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf8')
      configModel = readTopLevelTomlString(content, 'model')
      configEffort = readTopLevelTomlString(content, 'model_reasoning_effort')
    }
  } catch {
    void 0
  }

  try {
    const cachePath = path.join(codexDir, 'models_cache.json')
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as { models?: unknown }
      cacheModels = parsed.models
    }
  } catch {
    void 0
  }

  return buildModelCatalog({ cacheModels, configModel, configEffort, savedProfiles })
}
