import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createOpenAIStreamAdapter,
  readOpenAIFrame,
} from '../src/services/api/openaiChat.js'

describe('parallel tool calls sharing one index', () => {
  it('keeps every tool call separate when a provider reuses index 0', () => {
    const calls = ['a', 'b', 'c'].map((query, index) => ({
      index: 0,
      id: `call_${index + 1}`,
      type: 'function',
      function: { name: 'web_search', arguments: JSON.stringify({ query }) },
    }))
    const frame = readOpenAIFrame('chat', {
      choices: [{ delta: { tool_calls: calls } }],
    })
    const adapter = createOpenAIStreamAdapter()
    const events = adapter.push(frame)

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

    const stopIndexes = events
      .filter((event) => event.type === 'content_block_stop')
      .map((event) => (event.type === 'content_block_stop' ? event.index : -1))
    assert.equal(new Set(stopIndexes).size, stopIndexes.length)
  })
})
