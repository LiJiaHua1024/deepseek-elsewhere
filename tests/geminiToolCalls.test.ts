import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runClientToolLoop } from '../src/elsewhere/tools/loop.js'
import type { ClientToolDefinition, ToolExecutionContext } from '../src/elsewhere/tools/types.js'
import { customMessagesRequest, serializeOfficialAnthropicBody } from '../src/services/api/client.js'
import {
  createOpenAIStreamAdapter,
  openAIRequest,
  readOpenAIFrame,
} from '../src/services/api/openaiChat.js'
import type { ClientToolUseBlockParam, CreateMessageRequest } from '../src/services/api/types.js'
import type { AssistantMessage } from '../src/services/chat/types.js'

const thoughtSignature = { google: { thought_signature: 'opaque-signature' } }

const makeReply = (): AssistantMessage => ({
  id: 'reply-gemini',
  role: 'assistant',
  createdAt: 1000,
  model: 'gemini-3-pro',
  thinking: false,
  search: false,
  prefix: false,
  status: 'pending',
  blocks: [],
})

const makeBaseBody = (): CreateMessageRequest => ({
  model: 'gemini-3-pro',
  max_tokens: 4096,
  system: '',
  messages: [{ role: 'user', content: 'Look up status' }],
  thinking: { type: 'disabled' },
})

const toolContext: ToolExecutionContext = {
  signal: new AbortController().signal,
  searchConfig: {
    engine: 'deepseek',
    officialApiKey: '',
    apiKeys: {},
    searxngUrl: '',
    webFetchMode: 'auto',
    useExternalOnOfficial: false,
  },
}

describe('Gemini thought_signature and OpenAI compatible tool calls', () => {
  it('reads first-frame extra_content and serializes it back on chat requests', () => {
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
    const events = [...adapter.push(frame), ...adapter.finish()]
    const start = events.find(
      (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use'
    )
    assert.ok(start && start.type === 'content_block_start' && start.content_block.type === 'tool_use')
    assert.deepEqual(start.content_block.extraContent, thoughtSignature)

    const request = openAIRequest(
      'chat',
      {
        ...makeBaseBody(),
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
      },
      false
    ) as {
      messages: { tool_calls?: { extra_content?: Record<string, unknown> }[] }[]
    }
    assert.deepEqual(request.messages[0]?.tool_calls?.[0]?.extra_content, thoughtSignature)
  })

  it('propagates delayed extra_content across chunks and client tool loop including circuit breaker wrap-up', async () => {
    const requests: CreateMessageRequest[] = []
    let step = 0
    const echoTool: ClientToolDefinition = {
      name: 'echo_tool',
      description: 'Echo',
      inputSchema: { type: 'object' },
      execute: async () => ({ content: 'same-result' }),
    }

    const result = await runClientToolLoop({
      baseBody: makeBaseBody(),
      tools: [echoTool],
      toolContext,
      initialReply: makeReply(),
      onReplyUpdate: () => {},
      signal: new AbortController().signal,
      streamStep: async function* (body) {
        requests.push(body)
        step += 1
        if (step <= 3) {
          const adapter = createOpenAIStreamAdapter()
          const callId = `call_step_${step}`
          const sig = { google: { thought_signature: `sig-${step}` } }
          const frames = [
            readOpenAIFrame('chat', {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: callId, function: { name: 'echo_tool', arguments: '' } }],
                  },
                },
              ],
            }),
            readOpenAIFrame('chat', {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        function: { arguments: '{"k":"same"}' },
                        extra_content: sig,
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            }),
          ]
          for (const frame of frames) {
            for (const event of adapter.push(frame)) {
              yield event
            }
          }
          for (const event of adapter.finish()) {
            yield event
          }
          return
        }

        const adapter = createOpenAIStreamAdapter()
        for (const event of adapter.push(
          readOpenAIFrame('chat', { choices: [{ delta: { content: 'Wrapped up' }, finish_reason: 'stop' }] })
        )) {
          yield event
        }
        for (const event of adapter.finish()) {
          yield event
        }
      },
    })

    assert.equal(step, 4)
    assert.equal(result.reply.blocks.some((b) => b.type === 'text' && b.text === 'Wrapped up'), true)

    // Step 2 carries step 1's delayed extra_content; step 4 (circuit-breaker wrap-up) carries step 3's extra_content.
    const step2Assistant = requests[1]?.messages.find((m) => m.role === 'assistant')
    assert.ok(step2Assistant && step2Assistant.role === 'assistant')
    const step2Tool = step2Assistant.content[0] as ClientToolUseBlockParam
    assert.deepEqual(step2Tool.extraContent, { google: { thought_signature: 'sig-1' } })

    const wrapUpAssistants = requests[3]?.messages.filter((m) => m.role === 'assistant') ?? []
    assert.equal(wrapUpAssistants.length, 3)
    const lastTool = wrapUpAssistants[2]?.content[0] as ClientToolUseBlockParam
    assert.equal(lastTool.id, 'call_step_3')
    assert.deepEqual(lastTool.extraContent, { google: { thought_signature: 'sig-3' } })
  })

  it('captures extra_content from Responses output_item.done and serializes it on function_call', () => {
    const adapter = createOpenAIStreamAdapter()
    const events = [
      ...adapter.push(
        readOpenAIFrame('responses', {
          type: 'response.output_item.added',
          output_index: 0,
          item: { id: 'fc_1', call_id: 'call_resp_1', type: 'function_call', name: 'lookup', arguments: '' },
        })
      ),
      ...adapter.push(
        readOpenAIFrame('responses', {
          type: 'response.function_call_arguments.delta',
          output_index: 0,
          item_id: 'fc_1',
          delta: '{"q":"hi"}',
        })
      ),
      ...adapter.push(
        readOpenAIFrame('responses', {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'fc_1',
            call_id: 'call_resp_1',
            type: 'function_call',
            name: 'lookup',
            arguments: '{"q":"hi"}',
            extra_content: thoughtSignature,
          },
        })
      ),
      ...adapter.push(
        readOpenAIFrame('responses', {
          type: 'response.completed',
          response: { output: [{ type: 'function_call' }] },
        })
      ),
      ...adapter.finish(),
    ]

    const metaDelta = events.find(
      (event) => event.type === 'content_block_delta' && event.delta.type === 'tool_use_meta_delta'
    )
    assert.ok(metaDelta && metaDelta.type === 'content_block_delta' && metaDelta.delta.type === 'tool_use_meta_delta')
    assert.deepEqual(metaDelta.delta.extraContent, thoughtSignature)

    const outbound = openAIRequest(
      'responses',
      {
        ...makeBaseBody(),
        messages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_resp_1',
                name: 'lookup',
                input: { q: 'hi' },
                extraContent: thoughtSignature,
              },
            ],
          },
        ],
      },
      false
    ) as { input: { type?: string; extra_content?: Record<string, unknown> }[] }

    assert.deepEqual(outbound.input[0]?.extra_content, thoughtSignature)
  })

  it('keeps parallel tool calls separate when sharing index 0, preserves each argument JSON, and completes finish()', () => {
    const adapter = createOpenAIStreamAdapter()
    const calls = ['alpha', 'beta', 'gamma'].map((query, i) => ({
      index: 0,
      id: `call_${i + 1}`,
      type: 'function',
      function: { name: 'web_search', arguments: JSON.stringify({ query }) },
      extra_content: { google: { thought_signature: `sig_${i + 1}` } },
    }))
    const events = [
      ...adapter.push(readOpenAIFrame('chat', { choices: [{ delta: { tool_calls: calls } }] })),
      ...adapter.finish(),
    ]

    const starts = events.filter(
      (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use'
    )
    assert.equal(starts.length, 3)
    assert.deepEqual(
      starts.map((event) =>
        event.type === 'content_block_start' && event.content_block.type === 'tool_use'
          ? event.content_block.id
          : null
      ),
      ['call_1', 'call_2', 'call_3']
    )

    const argsByBlock = new Map<number, string>()
    for (const event of events) {
      if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') {
        argsByBlock.set(event.index, (argsByBlock.get(event.index) ?? '') + event.delta.partial_json)
      }
    }
    assert.deepEqual(
      starts.map((event) =>
        event.type === 'content_block_start' ? JSON.parse(argsByBlock.get(event.index) ?? '') : null
      ),
      [{ query: 'alpha' }, { query: 'beta' }, { query: 'gamma' }]
    )

    const stopIndexes = events
      .filter((event) => event.type === 'content_block_stop')
      .map((event) => (event.type === 'content_block_stop' ? event.index : -1))
    assert.equal(stopIndexes.length, 3)
    assert.equal(new Set(stopIndexes).size, 3)

    const messageDelta = events.find((event) => event.type === 'message_delta')
    assert.ok(messageDelta && messageDelta.type === 'message_delta')
    assert.equal(messageDelta.delta.stop_reason, 'tool_use')
  })

  it('propagates delayed tool call ids to loop.ts without clobbering existing states', async () => {
    const requests: CreateMessageRequest[] = []
    const tool: ClientToolDefinition = {
      name: 'lookup',
      description: 'Lookup',
      inputSchema: { type: 'object' },
      execute: async () => ({ content: 'ok' }),
    }
    let step = 0
    await runClientToolLoop({
      baseBody: makeBaseBody(),
      tools: [tool],
      toolContext,
      initialReply: makeReply(),
      onReplyUpdate: () => {},
      signal: new AbortController().signal,
      streamStep: async function* (body) {
        requests.push(body)
        step += 1
        if (step === 1) {
          const adapter = createOpenAIStreamAdapter()
          const f1 = readOpenAIFrame('chat', {
            choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{"q":' } }] } }],
          })
          const f2 = readOpenAIFrame('chat', {
            choices: [
              {
                delta: { tool_calls: [{ index: 0, id: 'call_real_99', function: { arguments: '"v"}' } }] },
                finish_reason: 'tool_calls',
              },
            ],
          })
          for (const event of [...adapter.push(f1), ...adapter.push(f2), ...adapter.finish()]) {
            yield event
          }
          return
        }
        const adapter = createOpenAIStreamAdapter()
        for (const event of [
          ...adapter.push(readOpenAIFrame('chat', { choices: [{ delta: { content: 'Done' }, finish_reason: 'stop' }] })),
          ...adapter.finish(),
        ]) {
          yield event
        }
      },
    })

    const assistantMsg = requests[1]?.messages.find((m) => m.role === 'assistant')
    assert.ok(assistantMsg && assistantMsg.role === 'assistant')
    assert.equal((assistantMsg.content[0] as ClientToolUseBlockParam).id, 'call_real_99')
    const userMsg = requests[1]?.messages.find(
      (m) => m.role === 'user' && Array.isArray(m.content) && m.content[0]?.type === 'tool_result'
    )
    assert.ok(userMsg && userMsg.role === 'user' && Array.isArray(userMsg.content))
    assert.equal(
      userMsg.content[0]?.type === 'tool_result' ? userMsg.content[0].tool_use_id : undefined,
      'call_real_99'
    )

    // Ensure migrating an un-id'd entry never overwrites an existing entry with the same id.
    const adapter = createOpenAIStreamAdapter()
    const e1 = adapter.push(
      readOpenAIFrame('chat', {
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_dup', function: { name: 'a', arguments: '{"x":1}' } }] } }],
      })
    )
    const e2 = adapter.push(
      readOpenAIFrame('chat', {
        choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'b', arguments: '{"y":' } }] } }],
      })
    )
    const e3 = adapter.push(
      readOpenAIFrame('chat', {
        choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_dup', function: { arguments: '2}' } }] } }],
      })
    )
    const allEvents = [...e1, ...e2, ...e3, ...adapter.finish()]
    const stops = allEvents.filter((event) => event.type === 'content_block_stop')
    assert.equal(stops.length, 2)
  })

  it('handles missing index, array payloads, incomplete extra_content frames, and Anthropic whitelisting', () => {
    // Missing tc.index does not pollute indexKeys, and array tool call entries are ignored safely.
    const noIndexFrame = readOpenAIFrame('chat', {
      choices: [
        {
          delta: {
            tool_calls: [
              ['not-an-object'],
              { id: 'call_noidx_1', function: { name: 't1', arguments: '{"a":1}' } },
              { id: 'call_noidx_2', function: { name: 't2', arguments: '{"b":2}' } },
            ],
          },
        },
      ],
    })
    assert.equal(noIndexFrame.toolCalls?.length, 2)
    assert.equal(noIndexFrame.toolCalls?.[0]?.index, undefined)
    const noIdxAdapter = createOpenAIStreamAdapter()
    const noIdxEvents = [...noIdxAdapter.push(noIndexFrame), ...noIdxAdapter.finish()]
    assert.equal(
      noIdxEvents.filter((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use').length,
      2
    )

    // Frame containing only extra_content without name must not force stop_reason: 'tool_use'.
    const danglingAdapter = createOpenAIStreamAdapter()
    const danglingEvents = [
      ...danglingAdapter.push(
        readOpenAIFrame('chat', {
          choices: [{ delta: { content: 'Hello', tool_calls: [{ index: 0, extra_content: thoughtSignature }] } }],
        })
      ),
      ...danglingAdapter.finish(),
    ]
    const msgDelta = danglingEvents.find((e) => e.type === 'message_delta')
    assert.ok(msgDelta && msgDelta.type === 'message_delta')
    assert.equal(msgDelta.delta.stop_reason, 'end_turn')

    // Anthropic serializers must strip extraContent from tool_use blocks.
    const bodyWithExtra: CreateMessageRequest = {
      ...makeBaseBody(),
      clientTools: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }],
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_1',
              name: 'search',
              input: { q: 'hi' },
              extraContent: thoughtSignature,
            },
          ],
        },
      ],
    }
    const customPayload = customMessagesRequest(bodyWithExtra) as {
      messages: { content: Record<string, unknown>[] }[]
    }
    assert.equal('extraContent' in (customPayload.messages[0]?.content[0] ?? {}), false)

    const officialPayload = JSON.parse(serializeOfficialAnthropicBody(bodyWithExtra)) as {
      messages: { content: Record<string, unknown>[] }[]
    }
    assert.equal('extraContent' in (officialPayload.messages[0]?.content[0] ?? {}), false)
  })
})
