import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hasRefusedContent } from '../src/elsewhere/refusal.js'
import { searchSessionContent } from '../src/services/chat/contentSearch.js'
import { describeReply } from '../src/services/chat/describe.js'
import { mergeSessions } from '../src/services/chat/history/mergeSessions.js'
import { readSessionFile } from '../src/services/chat/history/schema.js'
import { toSessionFile } from '../src/services/chat/history/toArchive.js'
import { toLocalSession } from '../src/services/chat/history/toLocal.js'
import {
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from '../src/services/chat/reply.js'
import { isShareableAssistant } from '../src/services/chat/shareImage.js'
import type { AssistantMessage, Session, UserMessage } from '../src/services/chat/types.js'
import { useSettings } from '../src/services/settings.js'

const makeUser = (id: string, content: string, createdAt = 1000): UserMessage => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt,
})

const makeRefusedReply = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  id: 'a1',
  role: 'assistant',
  createdAt: 2000,
  model: 'deepseek-flash',
  thinking: true,
  search: false,
  prefix: true,
  status: 'streaming',
  stopReason: 'refusal',
  stopDetails: { type: 'refusal', category: null, explanation: null },
  blocks: [
    { type: 'thinking', thinking: 'internal chain of thought', startedAt: 1500 },
    { type: 'text', text: 'partial answer before refusal' },
    {
      type: 'client_tool_call',
      id: 'tool-1',
      name: 'web_search',
      source: 'builtin',
      input: { query: 'test' },
      status: 'running',
      startedAt: 1600,
    },
  ],
  ...overrides,
})

const makeSession = (id: string, user: UserMessage, reply: AssistantMessage): Session => ({
  id,
  title: 'Test',
  createdAt: 1000,
  updatedAt: 2000,
  rootMessageId: user.id,
  messages: [
    { ...user, parentId: null, selectedChildId: reply.id },
    { ...reply, parentId: user.id },
  ],
})

describe('refusal content retention', () => {
  it('keeps thinking, text, and tool blocks in settleReply while closing pending items', () => {
    const settled = settleReply(makeRefusedReply(), 'done', 3000)

    assert.equal(settled.status, 'done')
    assert.equal(settled.stopReason, 'refusal')
    assert.equal(settled.blocks.length, 3)

    const [thinking, text, tool] = settled.blocks
    assert.equal(thinking?.type, 'thinking')
    assert.equal(thinking.thinking, 'internal chain of thought')
    assert.equal(thinking.endedAt, 3000)

    assert.equal(text?.type, 'text')
    assert.equal(text.text, 'partial answer before refusal')

    assert.equal(tool?.type, 'client_tool_call')
    assert.equal(tool.status, 'stopped')
    assert.equal(tool.endedAt, 3000)
  })

  it('still excludes refused replies from request context and continuation', () => {
    const user = makeUser('u1', 'question')
    const settled = settleReply(makeRefusedReply(), 'done', 3000)

    assert.equal(canContinueReply(settled), false)
    assert.deepEqual(getContextRounds([user, settled]), [])

    const followUp = makeUser('u2', 'next question', 4000)
    const reqMessages = toRequestMessages([user, settled], followUp)
    assert.deepEqual(reqMessages, [{ role: 'user', content: 'next question' }])
  })

  it('describes kept refusals with a muted non-copyable notice and preserves empty fallback', () => {
    const prevLocale = useSettings.getState().locale
    try {
      useSettings.setState({ locale: 'zh-CN' })

      const withContent = settleReply(makeRefusedReply(), 'done', 3000)
      assert.equal(hasRefusedContent(withContent), true)
      const contentNotice = describeReply(withContent)
      assert.equal(contentNotice?.tone, 'muted')
      assert.equal(contentNotice?.copyable, false)
      assert.equal(contentNotice?.presentation, undefined)
      assert.equal(contentNotice?.text, '输出已因内容审核中止')

      const withExplanation = settleReply(
        makeRefusedReply({
          stopDetails: {
            type: 'refusal',
            category: null,
            explanation: 'Blocked image: messages.0.content.0',
          },
          blocks: [],
        }),
        'done',
        3000
      )
      assert.equal(hasRefusedContent(withExplanation), false)
      const emptyNotice = describeReply(withExplanation)
      assert.equal(emptyNotice?.presentation, 'response')
      assert.ok(emptyNotice?.text.includes('Blocked image: messages.0.content.0'))
    } finally {
      useSettings.setState({ locale: prevLocale })
    }
  })

  it('round-trips kept refusal content through archive export and import without bogus templates', () => {
    const user = makeUser('u1', 'question')
    const settled = settleReply(makeRefusedReply({ blocks: makeRefusedReply().blocks.slice(0, 2) }), 'done', 3000)
    const session = makeSession('s1', user, settled)

    const exported = toSessionFile(session, () => null)
    const assistantMsg = exported.messages.find((msg) => msg.role === 'ASSISTANT')
    assert.ok(assistantMsg)
    assert.equal(assistantMsg.status, 'CONTENT_FILTER')
    assert.equal(
      assistantMsg.fragments.some((fragment) => fragment.type === 'TEMPLATE_RESPONSE'),
      false
    )

    const imported = toLocalSession(readSessionFile(exported)).session
    const importedReply = imported.messages.find(
      (msg): msg is AssistantMessage => msg.role === 'assistant'
    )
    assert.ok(importedReply)
    assert.equal(importedReply.stopReason, 'refusal')
    assert.equal(hasRefusedContent(importedReply), true)
    assert.deepEqual(
      importedReply.blocks.map((block) => block.type),
      ['thinking', 'text']
    )

    const merged = mergeSessions(session, imported)
    assert.equal(merged.changed, false)
    assert.equal(merged.addedMessages, 0)
  })

  it('appends a template for empty refusals on export and distinguishes different kept refusals in merge', () => {
    const user = makeUser('u1', 'question')
    const emptyReply = settleReply(makeRefusedReply({ blocks: [] }), 'done', 3000)
    const emptySession = makeSession('s-empty', user, emptyReply)
    const exportedEmpty = toSessionFile(emptySession, () => null)
    const assistantEmpty = exportedEmpty.messages.find((msg) => msg.role === 'ASSISTANT')
    assert.ok(assistantEmpty)
    assert.equal(
      assistantEmpty.fragments.some((fragment) => fragment.type === 'TEMPLATE_RESPONSE'),
      true
    )

    const a = makeSession('s-merge', user, settleReply(makeRefusedReply({ id: 'a1', blocks: [{ type: 'text', text: 'first draft' }] }), 'done', 3000))
    const b = makeSession('s-merge', user, settleReply(makeRefusedReply({ id: 'a2', blocks: [{ type: 'text', text: 'second draft' }] }), 'done', 3000))
    const merged = mergeSessions(a, b)
    assert.equal(merged.addedMessages, 1)
    assert.equal(merged.session.messages.length, 3)
  })

  it('keeps refused text and thinking searchable and shareable when content exists', () => {
    const user = makeUser('u1', 'question')
    const withContent = settleReply(
      makeRefusedReply({ blocks: makeRefusedReply().blocks.slice(0, 2) }),
      'done',
      3000
    )
    const emptyRefused = settleReply(makeRefusedReply({ blocks: [] }), 'done', 3000)

    const session = makeSession('s-search', user, withContent)
    assert.equal(searchSessionContent(session, 'partial answer').length, 1)
    assert.equal(searchSessionContent(session, 'chain of thought').length, 1)

    assert.equal(isShareableAssistant(withContent), true)
    assert.equal(isShareableAssistant(emptyRefused), false)
  })
})
