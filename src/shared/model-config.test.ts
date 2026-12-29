import { describe, expect, it } from 'vitest'
import {
  buildModelCatalog,
  DEFAULT_MODEL_PROFILE_SETTINGS,
  normalizeModelProfileSettings,
  readTopLevelTomlString,
  resolveEffortOptions,
  resolvePresetForAccount,
  updateCodexConfigToml
} from './model-config'

describe('model-config', () => {
  it('normalizes invalid model profile settings to defaults', () => {
    expect(normalizeModelProfileSettings(null)).toEqual(DEFAULT_MODEL_PROFILE_SETTINGS)
    expect(
      normalizeModelProfileSettings({
        enabled: false,
        paid: { model: ' gpt-6.3-astra ', reasoningEffort: ' xhigh ' },
        free: { model: 'gpt-5.6-luna', reasoningEffort: 'medium' }
      })
    ).toEqual({
      enabled: false,
      paid: { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
      free: { model: 'gpt-5.6-luna', reasoningEffort: 'medium' }
    })
  })

  it('selects free preset for FREE plans and paid preset otherwise', () => {
    expect(resolvePresetForAccount('free', DEFAULT_MODEL_PROFILE_SETTINGS)).toEqual(
      DEFAULT_MODEL_PROFILE_SETTINGS.free
    )
    expect(resolvePresetForAccount('plus', DEFAULT_MODEL_PROFILE_SETTINGS)).toEqual(
      DEFAULT_MODEL_PROFILE_SETTINGS.paid
    )
    expect(resolvePresetForAccount('team', DEFAULT_MODEL_PROFILE_SETTINGS)).toEqual(
      DEFAULT_MODEL_PROFILE_SETTINGS.paid
    )
  })

  it('updates top-level model and reasoning effort idempotently without disturbing sections', () => {
    const raw = [
      'sandbox_mode = "danger-full-access"',
      'model = "gpt-6.3-astra"',
      'model_reasoning_effort = "ultra"',
      '',
      '[desktop]',
      'model = "should-stay-untouched"',
      "path = 'C:\\test\\dir'",
      ''
    ].join('\n')

    const once = updateCodexConfigToml(raw, { model: 'gpt-6-luna', reasoningEffort: 'high' })
    const twice = updateCodexConfigToml(once, { model: 'gpt-6-luna', reasoningEffort: 'high' })

    expect(once).toBe(twice)
    expect(readTopLevelTomlString(once, 'model')).toBe('gpt-6-luna')
    expect(readTopLevelTomlString(once, 'model_reasoning_effort')).toBe('high')
    expect(once).toContain('model = "should-stay-untouched"')
    expect(once).toContain("path = 'C:\\test\\dir'")
  })

  it('inserts missing top-level keys before the first section', () => {
    const raw = 'sandbox_mode = "danger-full-access"\n\n[desktop]\nfoo = "bar"\n'
    const updated = updateCodexConfigToml(raw, { model: 'gpt-6-luna', reasoningEffort: 'medium' })
    expect(updated.indexOf('model = "gpt-6-luna"')).toBeLessThan(updated.indexOf('[desktop]'))
    expect(updated.indexOf('model_reasoning_effort = "medium"')).toBeLessThan(updated.indexOf('[desktop]'))
    expect(updateCodexConfigToml(updated, { model: 'gpt-6-luna', reasoningEffort: 'medium' })).toBe(updated)
  })

  it('builds dynamic model catalog without hidden models or hardcoded lock-in', () => {
    const catalog = buildModelCatalog({
      cacheModels: [
        { slug: 'hidden-model', visibility: 'hide', supported_reasoning_levels: [{ effort: 'low' }] },
        {
          slug: 'gpt-7-nova',
          visibility: 'list',
          supported_reasoning_levels: [{ effort: 'minimal' }, { effort: 'deep' }, { effort: 'deep' }]
        },
        { slug: 'gpt-7-lite', visibility: 'list', supported_reasoning_levels: ['fast', 'deep'] }
      ],
      configModel: 'custom-model-x',
      configEffort: 'turbo',
      savedProfiles: {
        enabled: true,
        paid: { model: 'custom-paid-model', reasoningEffort: 'extreme' },
        free: { model: 'gpt-7-lite', reasoningEffort: 'fast' }
      }
    })

    expect(catalog.models).toEqual([
      { slug: 'gpt-7-nova', reasoningEfforts: ['minimal', 'deep'] },
      { slug: 'gpt-7-lite', reasoningEfforts: ['fast', 'deep'] },
      { slug: 'custom-model-x', reasoningEfforts: [] },
      { slug: 'custom-paid-model', reasoningEfforts: [] }
    ])
    expect(catalog.reasoningEfforts).toEqual(['minimal', 'deep', 'fast', 'turbo', 'extreme'])
    expect(resolveEffortOptions(catalog, 'gpt-7-nova')).toEqual(['minimal', 'deep'])
    expect(resolveEffortOptions(catalog, 'custom-paid-model')).toEqual([
      'minimal',
      'deep',
      'fast',
      'turbo',
      'extreme'
    ])
    expect(resolveEffortOptions({ models: [], reasoningEfforts: [] }, 'anything')).toEqual([])
  })
})
