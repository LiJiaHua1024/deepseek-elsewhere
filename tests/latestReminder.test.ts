import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLatestReminder } from '../src/services/chat/latestReminder.js'

describe('latest_reminder language names', () => {
  const monday = new Date(2026, 10, 9, 12, 0, 0)

  it('uses the exact DeepSeek names for Traditional Chinese variants', () => {
    assert.equal(
      createLatestReminder({ locale: 'zh-Hant', location: null }, monday),
      '2026-11-09,星期一,,Web,中文繁體'
    )
    assert.equal(
      createLatestReminder({ locale: 'zh-HK', location: null }, monday),
      '2026-11-09,星期一,,Web,中文香港'
    )
    assert.equal(
      createLatestReminder({ locale: 'zh-CN', location: null }, monday),
      '2026-11-09,星期一,,Web,中文'
    )
  })

  it('drops regional qualifiers that the reminder endpoint does not accept', () => {
    assert.equal(
      createLatestReminder({ locale: 'fr-CA', location: null }, monday),
      '2026-11-09,lundi,,Web,français'
    )
    assert.equal(
      createLatestReminder({ locale: 'pt-BR', location: null }, monday),
      '2026-11-09,segunda-feira,,Web,português'
    )
    assert.equal(
      createLatestReminder({ locale: 'es-US', location: null }, monday),
      '2026-11-09,lunes,,Web,español'
    )
  })

  it('falls back to a supported language for locales missing from the list', () => {
    assert.equal(
      createLatestReminder({ locale: 'nb', location: null }, monday),
      '2026-11-09,mandag,,Web,English'
    )
  })
})
