import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createOpenAIStreamAdapter,
  openAIRequest,
  readOpenAIFrame,
} from '../src/services/api/openaiChat.js'
import type { CreateMessageRequest } from '../src/services/api/types.js'

const thoughtSignature = { google: { thought_signature: 'opaque-signature' } }

describe('Gemini thought signatures on tool calls', () => {
  it('reads and forwards extra_content from a streaming chat tool call', () => {
    const frame = readOpenAIFrame('chat', {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'web_search', arguments: '{"query":"test"}' },
                extra_content: thoughtSignature,
              },
            ],
          },
        },
      ],
    })
    assert.deepEqual(frame.toolCalls?.[0]?.extraContent, thoughtSignature)

    const adapter = createOpenAIStreamAdapter()
    const start = adapter
      .push(frame)
      .find((event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use')
    assert.ok(start && start.type === 'content_block_start')
    const block = start.content_block
    assert.ok(block.type === 'tool_use')
    assert.deepEqual(block.extraContent, thoughtSignature)
  })

  it('serializes extra_content back on assistant tool calls', () => {
    const body: CreateMessageRequest = {
      model: 'gemini-test',
      max_tokens: 4096,
      system: '',
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_1',
              name: 'web_search',
              input: { query: 'test' },
              extraContent: thoughtSignature,
            },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'result' }],
        },
      ],
      thinking: { type: 'disabled' },
    }
    const request = openAIRequest('chat', body, false) as {
      messages: { tool_calls?: { extra_content?: Record<string, unknown> }[] }[]
    }
    assert.deepEqual(request.messages[0]?.tool_calls?.[0]?.extra_content, thoughtSignature)
  })
})
