import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ApiError,
  clearMaxTokensFieldCache,
  customMessagesRequest,
  isUnsupportedMaxTokensFieldError,
  isUnsupportedThinkingParamError,
  openCustomChatWithFallback,
  resolveAnthropicThinkingBudget,
  serializeOfficialAnthropicBody,
} from '../src/services/api/client.js'
import { openAIRequest } from '../src/services/api/openaiChat.js'
import type { CreateMessageRequest } from '../src/services/api/types.js'
import { describeReply } from '../src/services/chat/describe.js'
import type { AssistantMessage } from '../src/services/chat/types.js'
import { useSettings } from '../src/services/settings.js'

const baseBody: CreateMessageRequest = {
  model: 'test-model',
  max_tokens: 4096,
  system: 'System rule',
  messages: [{ role: 'user', content: 'Hello' }],
  thinking: { type: 'enabled' },
  reasoningEffort: 'auto',
}

describe('Three-protocol reasoning effort serialization', () => {
  it('serializes Anthropic Messages with budget_tokens and omits temperature/top_p', () => {
    assert.equal(resolveAnthropicThinkingBudget('low'), 2048)
    assert.equal(resolveAnthropicThinkingBudget('medium'), 8192)
    assert.equal(resolveAnthropicThinkingBudget('auto'), 8192)
    assert.equal(resolveAnthropicThinkingBudget('high'), 16384)

    const lowReq = customMessagesRequest({ ...baseBody, reasoningEffort: 'low' }) as Record<
      string,
      unknown
    >
    assert.deepEqual(lowReq.thinking, { type: 'enabled', budget_tokens: 2048 })
    assert.equal(lowReq.max_tokens, 6144)
    assert.equal('temperature' in lowReq, false)
    assert.equal('top_p' in lowReq, false)

    const highReq = customMessagesRequest({ ...baseBody, reasoningEffort: 'high' }) as Record<
      string,
      unknown
    >
    assert.deepEqual(highReq.thinking, { type: 'enabled', budget_tokens: 16384 })
    assert.equal(highReq.max_tokens, 20480)
    assert.equal('temperature' in highReq, false)
    assert.equal('top_p' in highReq, false)

    const disabledReq = customMessagesRequest({
      ...baseBody,
      thinking: { type: 'disabled' },
    }) as Record<string, unknown>
    assert.equal('thinking' in disabledReq, false)
    assert.equal(disabledReq.max_tokens, 4096)
    assert.equal('temperature' in disabledReq, false)
    assert.equal('top_p' in disabledReq, false)
  })

  it('serializes OpenAI Chat Completions reasoning_effort and omits temperature/top_p', () => {
    const enabledAuto = openAIRequest('chat', baseBody, false) as Record<string, unknown>
    assert.equal(enabledAuto.reasoning_effort, 'medium')
    assert.equal('temperature' in enabledAuto, false)
    assert.equal('top_p' in enabledAuto, false)

    const enabledHigh = openAIRequest(
      'chat',
      { ...baseBody, reasoningEffort: 'high' },
      false
    ) as Record<string, unknown>
    assert.equal(enabledHigh.reasoning_effort, 'high')

    const disabled = openAIRequest(
      'chat',
      { ...baseBody, thinking: { type: 'disabled' } },
      false
    ) as Record<string, unknown>
    assert.equal('reasoning_effort' in disabled, false)
    assert.equal('temperature' in disabled, false)
    assert.equal('top_p' in disabled, false)
  })

  it('serializes OpenAI Responses reasoning object and omits temperature/top_p', () => {
    const enabledAuto = openAIRequest('responses', baseBody, false) as Record<string, unknown>
    assert.deepEqual(enabledAuto.reasoning, { effort: 'medium', summary: 'auto' })
    assert.equal('temperature' in enabledAuto, false)
    assert.equal('top_p' in enabledAuto, false)

    const enabledLow = openAIRequest(
      'responses',
      { ...baseBody, reasoningEffort: 'low' },
      false
    ) as Record<string, unknown>
    assert.deepEqual(enabledLow.reasoning, { effort: 'low', summary: 'auto' })

    const disabled = openAIRequest(
      'responses',
      { ...baseBody, thinking: { type: 'disabled' } },
      false
    ) as Record<string, unknown>
    assert.equal('reasoning' in disabled, false)
    assert.equal('temperature' in disabled, false)
    assert.equal('top_p' in disabled, false)
  })

  it('preserves official DeepSeek protocol behavior without emitting temperature/top_p', () => {
    const officialMsgEnabled = JSON.parse(serializeOfficialAnthropicBody(baseBody)) as Record<
      string,
      unknown
    >
    assert.deepEqual(officialMsgEnabled.thinking, { type: 'enabled' })
    assert.equal('reasoningEffort' in officialMsgEnabled, false)
    assert.equal('temperature' in officialMsgEnabled, false)
    assert.equal('top_p' in officialMsgEnabled, false)

    const officialMsgDisabled = JSON.parse(
      serializeOfficialAnthropicBody({ ...baseBody, thinking: { type: 'disabled' } })
    ) as Record<string, unknown>
    assert.equal('temperature' in officialMsgDisabled, false)
    assert.equal('top_p' in officialMsgDisabled, false)

    const officialRespAuto = openAIRequest('responses', baseBody, true) as Record<string, unknown>
    assert.deepEqual(officialRespAuto.reasoning, { effort: 'high' })
    assert.equal('temperature' in officialRespAuto, false)
    assert.equal('top_p' in officialRespAuto, false)

    const officialRespDisabled = openAIRequest(
      'responses',
      { ...baseBody, thinking: { type: 'disabled' } },
      true
    ) as Record<string, unknown>
    assert.deepEqual(officialRespDisabled.reasoning, { effort: 'none' })
    assert.equal('temperature' in officialRespDisabled, false)
    assert.equal('top_p' in officialRespDisabled, false)
  })

  it('detects 400 errors pointing to unsupported thinking/reasoning parameters only', () => {
    assert.equal(
      isUnsupportedThinkingParamError(
        new ApiError('http', 'Unrecognized request argument supplied: reasoning_effort', 400)
      ),
      true
    )
    assert.equal(
      isUnsupportedThinkingParamError(
        new ApiError('http', 'thinking: Extra inputs are not permitted', 400)
      ),
      true
    )
    assert.equal(
      isUnsupportedThinkingParamError(
        new ApiError('http', 'Unsupported parameter: reasoning.effort', 400)
      ),
      true
    )
    assert.equal(
      isUnsupportedThinkingParamError(
        new ApiError('http', 'This model does not support budget_tokens', 400)
      ),
      true
    )
    assert.equal(
      isUnsupportedThinkingParamError(new ApiError('http', 'maximum context length exceeded', 400)),
      false
    )
    assert.equal(
      isUnsupportedThinkingParamError(new ApiError('http', 'reasoning_effort', 500)),
      false
    )
  })

  it('defaults custom chat requests to max_completion_tokens and allows switching to max_tokens', () => {
    const defaultPayload = openAIRequest('chat', baseBody, false) as Record<string, unknown>
    assert.equal(defaultPayload.max_completion_tokens, 4096)
    assert.equal('max_tokens' in defaultPayload, false)

    const fallbackPayload = openAIRequest('chat', baseBody, false, {
      maxTokensField: 'max_tokens',
    }) as Record<string, unknown>
    assert.equal(fallbackPayload.max_tokens, 4096)
    assert.equal('max_completion_tokens' in fallbackPayload, false)
  })

  it('strictly classifies unsupported max token field errors without masking value or overflow errors', () => {
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError('http', 'Unrecognized request argument supplied: max_completion_tokens', 400),
        'max_completion_tokens'
      ),
      true
    )
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError(
          'http',
          "Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead.",
          400
        ),
        'max_completion_tokens'
      ),
      true
    )
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError('http', 'max_completion_tokens: Extra inputs are not permitted', 400),
        'max_completion_tokens'
      ),
      true
    )
    // Reject value bounds, context overflow, mismatched field names, and non-400 errors.
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError('http', "Invalid parameter: 'max_tokens' must be between 1 and 8192", 400),
        'max_tokens'
      ),
      false
    )
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError('http', 'Invalid max_tokens: must be <= 4096', 400),
        'max_tokens'
      ),
      false
    )
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError('http', 'max_tokens (16384) exceeds maximum allowed (8192)', 400),
        'max_tokens'
      ),
      false
    )
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError(
          'http',
          'This model maximum context length is 8192 tokens; max_completion_tokens exceeded',
          400
        ),
        'max_completion_tokens'
      ),
      false
    )
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError('http', 'Unsupported parameter: max_tokens', 400),
        'max_completion_tokens'
      ),
      false
    )
    assert.equal(
      isUnsupportedMaxTokensFieldError(
        new ApiError('http', 'Unsupported parameter: max_completion_tokens', 500),
        'max_completion_tokens'
      ),
      false
    )
  })

  it('caches max_tokens fallback per endpoint and model and chains with thinking fallback', async () => {
    clearMaxTokensFieldCache()
    const signal = new AbortController().signal
    const config = { endpoint: 'https://proxy.example/v1/chat/completions', format: 'chat' as const }

    const firstFields: string[] = []
    await openCustomChatWithFallback({
      config,
      body: { ...baseBody, model: 'custom-deepseek' },
      signal,
      deepSeek: false,
      openAttempt: async (req, field) => {
        firstFields.push(`${field}:${req.thinking.type}`)
        if (field === 'max_completion_tokens') {
          throw new ApiError(
            'http',
            'Unrecognized request argument supplied: max_completion_tokens',
            400
          )
        }
        if (req.thinking.type === 'enabled') {
          throw new ApiError('http', 'Unsupported parameter: reasoning_effort', 400)
        }
        return new Response('ok', { status: 200 })
      },
    })
    assert.deepEqual(firstFields, [
      'max_completion_tokens:enabled',
      'max_tokens:enabled',
      'max_tokens:disabled',
    ])

    // Second request reuses cached max_tokens without hitting another 400 for max_completion_tokens.
    const secondFields: string[] = []
    await openCustomChatWithFallback({
      config,
      body: { ...baseBody, model: 'custom-deepseek', thinking: { type: 'disabled' } },
      signal,
      deepSeek: false,
      openAttempt: async (_req, field) => {
        secondFields.push(field)
        return new Response('ok', { status: 200 })
      },
    })
    assert.deepEqual(secondFields, ['max_tokens'])

    // Context overflow errors are rethrown without swapping fields.
    let overflowAttempts = 0
    await assert.rejects(
      () =>
        openCustomChatWithFallback({
          config: { endpoint: 'https://other.example/v1/chat/completions', format: 'chat' },
          body: { ...baseBody, model: 'gpt-5' },
          signal,
          deepSeek: false,
          openAttempt: async () => {
            overflowAttempts += 1
            throw new ApiError('http', 'maximum context length exceeded with max_completion_tokens', 400)
          },
        }),
      (error: unknown) => error instanceof ApiError && error.status === 400
    )
    assert.equal(overflowAttempts, 1)
  })
})

describe('describeReply thinking-only notice', () => {
  const makeReply = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
    id: 'a1',
    role: 'assistant',
    createdAt: 1,
    model: 'test-model',
    prefix: false,
    status: 'done',
    blocks: [{ type: 'thinking', thinking: 'Reasoning steps...' }],
    ...overrides,
  })

  it('returns a non-copyable Simplified Chinese notice when thinking finishes without answer text', () => {
    const prevLocale = useSettings.getState().locale
    useSettings.setState({ locale: 'zh-CN' })
    try {
      const maxTokensNotice = describeReply(makeReply({ stopReason: 'max_tokens' }))
      assert.ok(maxTokensNotice)
      assert.equal(maxTokensNotice.copyable, false)
      assert.match(maxTokensNotice.text, /阶段.*没有生成正文/)
      assert.doesNotMatch(maxTokensNotice.text, /[階沒產請強]/)

      const plainNotice = describeReply(makeReply({ stopReason: 'end_turn' }))
      assert.ok(plainNotice)
      assert.equal(plainNotice.copyable, false)
      assert.match(plainNotice.text, /没有生成正文/)

      // Tool-then-thinking-only final step should still surface the notice once tools are finished.
      const afterToolNotice = describeReply(
        makeReply({
          blocks: [
            {
              type: 'client_tool_call',
              id: 't1',
              name: 'web_search',
              source: 'builtin',
              input: {},
              status: 'done',
              startedAt: 1,
              endedAt: 2,
            },
            { type: 'thinking', thinking: 'Analyzed tool output.' },
          ],
        })
      )
      assert.ok(afterToolNotice)
      assert.equal(afterToolNotice.copyable, false)
    } finally {
      useSettings.setState({ locale: prevLocale })
    }
  })

  it('does not emit thinking-only notice when streaming, stopped, running tools, or answer text exists', () => {
    assert.equal(describeReply(makeReply({ status: 'streaming' })), null)
    assert.equal(describeReply(makeReply({ status: 'stopped' })), null)
    assert.equal(
      describeReply(
        makeReply({
          blocks: [
            { type: 'thinking', thinking: 'Thought' },
            { type: 'text', text: 'Answer' },
          ],
        })
      ),
      null
    )
    assert.equal(
      describeReply(
        makeReply({
          blocks: [
            { type: 'thinking', thinking: 'Thought' },
            {
              type: 'client_tool_call',
              id: 't1',
              name: 'web_search',
              source: 'builtin',
              input: {},
              status: 'running',
              startedAt: 1,
            },
          ],
        })
      ),
      null
    )
  })
})
