import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { localeLabels } from '../src/i18n/localeLabels.js'
import type { Locale } from '../src/i18n/locale.js'
import { supportsDeepSeekExtensions } from '../src/services/api/chatConfig.js'
import {
  ApiError,
  stripDeepSeekExtensions,
  withDeepSeekExtensionsFallback,
} from '../src/services/api/client.js'
import type { CreateMessageRequest } from '../src/services/api/types.js'
import { createLatestReminder } from '../src/services/chat/latestReminder.js'
import { toRequestMessages } from '../src/services/chat/reply.js'
import type { Message, UserMessage } from '../src/services/chat/types.js'

const OFFICIAL_REMINDER_LANGUAGES = new Set([
  'Afrikaans',
  'አማርኛ',
  'العربية',
  'Azərbaycanca',
  'беларуская',
  'български',
  'বাংলা',
  'català',
  'čeština',
  'dansk',
  'Deutsch',
  'Ελληνικά',
  'English',
  'español',
  'eesti',
  'euskara',
  'فارسی',
  'suomi',
  'Filipino',
  'français',
  'galego',
  'ગુજરાતી',
  'עברית',
  'हिन्दी',
  'hrvatski',
  'magyar',
  'հայերեն',
  'Indonesia',
  'íslenska',
  'italiano',
  '日本語',
  'ქართული',
  'қазақтілі',
  'ខ្មែរ',
  'ಕನ್ನಡ',
  '한국어',
  'кыргызча',
  'ລາວ',
  'lietuvių',
  'latviešu',
  'македонски',
  'മലയാളം',
  'монгол',
  'मराठी',
  'Melayu',
  'မြန်မာ',
  'नेपाली',
  'Nederlands',
  'ਪੰਜਾਬੀ',
  'polski',
  'português',
  'română',
  'русский',
  'සිංහල',
  'slovenčina',
  'slovenščina',
  'shqip',
  'српски',
  'svenska',
  'Kiswahili',
  'தமிழ்',
  'తెలుగు',
  'ไทย',
  'Türkçe',
  'українська',
  'اردو',
  'TiếngViệt',
  '中文',
  '中文繁體',
  '中文香港',
  'isiZulu',
])

describe('latest_reminder language names', () => {
  const monday = new Date(2026, 10, 9, 12, 0, 0)

  it('maps every app locale to a language accepted by DeepSeek latest_reminder', () => {
    const locales = Object.keys(localeLabels) as Locale[]
    assert.equal(locales.length, 61)
    for (const locale of locales) {
      const reminder = createLatestReminder({ locale, location: null }, monday)
      const language = reminder.split(',').at(-1) ?? ''
      assert.equal(
        OFFICIAL_REMINDER_LANGUAGES.has(language),
        true,
        `Locale ${locale} produced unsupported language ${JSON.stringify(language)}`
      )
    }
  })

  it('uses exact DeepSeek language names for Chinese, Vietnamese, Kazakh, Azerbaijani, and regional variants', () => {
    assert.equal(
      createLatestReminder({ locale: 'zh-CN', location: null }, monday),
      '2026-11-09,星期一,,Web,中文'
    )
    assert.equal(
      createLatestReminder({ locale: 'zh-Hant', location: null }, monday),
      '2026-11-09,星期一,,Web,中文繁體'
    )
    assert.equal(
      createLatestReminder({ locale: 'zh-HK', location: null }, monday),
      '2026-11-09,星期一,,Web,中文香港'
    )
    assert.equal(
      createLatestReminder({ locale: 'vi', location: null }, monday).split(',').at(-1),
      'TiếngViệt'
    )
    assert.equal(
      createLatestReminder({ locale: 'kk', location: null }, monday).split(',').at(-1),
      'қазақтілі'
    )
    assert.equal(
      createLatestReminder({ locale: 'az', location: null }, monday).split(',').at(-1),
      'Azərbaycanca'
    )
    assert.equal(
      createLatestReminder({ locale: 'fr-CA', location: null }, monday),
      '2026-11-09,lundi,,Web,français'
    )
    assert.equal(
      createLatestReminder({ locale: 'pt-BR', location: null }, monday),
      '2026-11-09,segunda-feira,,Web,português'
    )
    assert.equal(
      createLatestReminder({ locale: 'pt-PT', location: null }, monday),
      '2026-11-09,segunda-feira,,Web,português'
    )
    assert.equal(
      createLatestReminder({ locale: 'es-419', location: null }, monday),
      '2026-11-09,lunes,,Web,español'
    )
    assert.equal(
      createLatestReminder({ locale: 'es-US', location: null }, monday),
      '2026-11-09,lunes,,Web,español'
    )
  })

  it('aligns weekday and location locale when nb falls back to English', () => {
    assert.equal(
      createLatestReminder({ locale: 'nb', location: { region: 'NO' } }, monday),
      '2026-11-09,Monday,Norway,Web,English'
    )
  })
})

describe('DeepSeek extension capability detection', () => {
  it('allows Flash and non-Pro models while ignoring tag false positives', () => {
    for (const model of [
      '',
      'deepseek-flash',
      'deepseek-v4-flash',
      'deepseek-flash:free',
      'deepseek-repro',
      'deepseek-v4-preview',
      'claude-sonnet-4-6',
    ]) {
      assert.equal(supportsDeepSeekExtensions(model), true, `Expected true for ${model}`)
    }
  })

  it('disables extensions for Pro models with provider prefixes, tags, and separators', () => {
    for (const model of [
      'deepseek-pro',
      'deepseek-v4-pro',
      'deepseek-v4pro',
      'deepseek/deepseek-v4-pro',
      'deepseek/deepseek-v4-pro:free',
      'deepseek-v4-pro:latest',
      'deepseek:deepseek-v4-pro',
      'deepseek/deepseek-v4-pro/',
      'DeepSeek V4 Pro',
      'deepseek_v4_pro',
      'deepseek-v4-pro-0813',
      'deepseek-v4-pro.1',
      'claude-opus-4-6',
      'anthropic/claude-opus-4-5:thinking',
    ]) {
      assert.equal(supportsDeepSeekExtensions(model), false, `Expected false for ${model}`)
    }
  })
})

describe('toRequestMessages includeLatestReminder option', () => {
  const history: Message[] = [
    { id: 'u1', role: 'user', content: 'Hi', files: [], createdAt: 1 },
    {
      id: 'a1',
      role: 'assistant',
      createdAt: 2,
      model: 'deepseek-v4-pro',
      prefix: true,
      status: 'done',
      latestReminder: '2026-11-09,星期一,,Web,中文',
      blocks: [{ type: 'text', text: 'Hello' }],
    },
  ]
  const question: UserMessage = {
    id: 'u2',
    role: 'user',
    content: 'Next',
    files: [],
    createdAt: 3,
  }

  it('includes latest_reminder messages by default and omits them when disabled', () => {
    const withReminder = toRequestMessages(
      history,
      question,
      undefined,
      false,
      '2026-11-10,星期二,,Web,中文'
    )
    assert.equal(
      withReminder.filter((message) => message.role === 'latest_reminder').length,
      2
    )

    const withoutReminder = toRequestMessages(
      history,
      question,
      undefined,
      false,
      '2026-11-10,星期二,,Web,中文',
      undefined,
      true,
      false
    )
    assert.equal(
      withoutReminder.some((message) => message.role === 'latest_reminder'),
      false
    )
    assert.deepEqual(
      withoutReminder.map((message) => message.role),
      ['user', 'assistant', 'user']
    )
  })
})

describe('withDeepSeekExtensionsFallback', () => {
  const makeBody = (withExtensions = true): CreateMessageRequest => ({
    model: 'deepseek-v5-pro',
    max_tokens: 4096,
    system: 'Static',
    thinking: { type: 'enabled' },
    ...(withExtensions
      ? {
          tools: [{ type: 'deepseek_web_search' }],
          safety_check: { level: 'low' },
          title: { enabled: true },
        }
      : {}),
    clientTools: [{ name: 'calc', description: 'calc', inputSchema: { type: 'object' } }],
    messages: [
      { role: 'latest_reminder', content: '2026-11-09,Monday,,Web,English' },
      { role: 'user', content: 'Hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig' },
          { type: 'tool_use', id: 'call_1', name: 'calc', input: {} },
          { type: 'text', text: 'Done' },
        ],
      },
      { role: 'user', content: 'Follow up' },
    ],
  })

  it('strips latest_reminder and server extensions when latest_reminder is rejected with 400', async () => {
    const attempts: CreateMessageRequest[] = []
    let fallbackCalled = 0
    const res = await withDeepSeekExtensionsFallback(
      makeBody(false),
      async (req) => {
        attempts.push(req)
        if (attempts.length === 1) {
          throw new ApiError(
            'http',
            'The latest_reminder message is unavailable for model deepseek-v5-pro. Please use deepseek-flash instead.',
            400
          )
        }
        return new Response('ok', { status: 200 })
      },
      () => {
        fallbackCalled += 1
      }
    )

    assert.equal(res.status, 200)
    assert.equal(fallbackCalled, 1)
    assert.equal(attempts.length, 2)
    assert.equal(
      attempts[1]?.messages.some((message) => message.role === 'latest_reminder'),
      false
    )
  })

  it('strips tools and clientTools on 32K extension overflow while keeping latest_reminder', async () => {
    const attempts: CreateMessageRequest[] = []
    await withDeepSeekExtensionsFallback(makeBody(true), async (req) => {
      attempts.push(req)
      if (attempts.length === 1) {
        throw new ApiError(
          'http',
          'user input too long, 40000 tokens exceeds max 32768 tokens',
          400
        )
      }
      return new Response('ok', { status: 200 })
    })

    assert.equal(attempts.length, 2)
    assert.equal(attempts[1]?.tools, undefined)
    assert.equal(attempts[1]?.clientTools, undefined)
    assert.equal(attempts[1]?.safety_check, undefined)
    assert.equal(attempts[1]?.title, undefined)
    assert.equal(
      attempts[1]?.messages.some((message) => message.role === 'latest_reminder'),
      true
    )
    const assistant = attempts[1]?.messages.find((message) => message.role === 'assistant')
    assert.ok(assistant && assistant.role === 'assistant')
    assert.equal(
      assistant.content.some((block) => block.type === 'tool_use'),
      false
    )
  })

  it('rethrows unrelated errors without retrying', async () => {
    let calls = 0
    await assert.rejects(
      () =>
        withDeepSeekExtensionsFallback(makeBody(true), async () => {
          calls += 1
          throw new ApiError('http', 'Invalid request', 400)
        }),
      (err: unknown) => err instanceof ApiError && err.message === 'Invalid request'
    )
    assert.equal(calls, 1)

    const stripped = stripDeepSeekExtensions(makeBody(true), {
      stripClientTools: false,
      stripLatestReminder: true,
    })
    assert.equal(stripped.clientTools?.length, 1)
    assert.equal(
      stripped.messages.some((message) => message.role === 'latest_reminder'),
      false
    )
  })
})
