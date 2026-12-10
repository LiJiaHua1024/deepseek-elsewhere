import type { Locale } from '../../i18n/locale.js'
import type { ClientToolStep, ReplyView } from '../../services/chat/view.js'
import { formatText, resolveLocale } from '../text.js'

export const getClientToolsAreaTitle = (
  view: ReplyView,
  streaming: boolean,
  now: number,
  hasResponse: boolean,
  localeOrZh: Locale | boolean
): string => {
  const locale = resolveLocale(localeOrZh)
  const tx = (zhText: string, enText: string, params?: Record<string, string | number>) =>
    formatText(locale, zhText, enText, params)

  const toolSteps = view.steps.filter(
    (step): step is ClientToolStep =>
      step.type === 'client_tool' && step.block.status !== 'aborted_loop'
  )

  let runningStep: ClientToolStep | undefined
  let confirmingStep: ClientToolStep | undefined
  for (let i = toolSteps.length - 1; i >= 0; i--) {
    const status = toolSteps[i].block.status
    if (!confirmingStep && status === 'awaiting_confirmation') {
      confirmingStep = toolSteps[i]
    }
    if (!runningStep && status === 'running') {
      runningStep = toolSteps[i]
    }
    if (confirmingStep && runningStep) {
      break
    }
  }

  let hasActiveThinking = false
  for (const step of view.steps) {
    if (step.type === 'thinking') {
      const last = step.blocks[step.blocks.length - 1]
      if (last && last.startedAt !== undefined && last.endedAt === undefined) {
        hasActiveThinking = true
      }
    }
  }

  if (streaming && (!hasResponse || Boolean(runningStep) || Boolean(confirmingStep))) {
    if (confirmingStep) {
      return tx('等待确认工具调用 · 第 {step} 步', 'Awaiting confirmation · Step {step}', {
        step: confirmingStep.stepNumber,
      })
    }
    if (runningStep) {
      const n = runningStep.stepNumber
      if (runningStep.block.name === 'web_search') {
        return tx('正在搜索网页 · 第 {step} 步', 'Searching web · Step {step}', { step: n })
      }
      if (runningStep.block.name === 'web_fetch') {
        return tx('正在读取网页 · 第 {step} 步', 'Reading page · Step {step}', { step: n })
      }
      if (runningStep.block.name === 'run_python') {
        return tx('正在运行 Python · 第 {step} 步', 'Running Python · Step {step}', { step: n })
      }
      if (runningStep.block.name === 'search_history') {
        return tx('正在搜索历史对话 · 第 {step} 步', 'Searching history · Step {step}', {
          step: n,
        })
      }
      if (runningStep.block.name === 'memory_read') {
        return tx('正在读取记忆 · 第 {step} 步', 'Reading memory · Step {step}', { step: n })
      }
      if (runningStep.block.name === 'memory_search') {
        return tx('正在检索记忆 · 第 {step} 步', 'Searching memory · Step {step}', { step: n })
      }
      if (runningStep.block.name === 'memory_write') {
        return tx('正在更新记忆 · 第 {step} 步', 'Updating memory · Step {step}', { step: n })
      }
      const label = runningStep.block.displayName || runningStep.block.name
      return tx('正在调用 {label} · 第 {step} 步', 'Running {label} · Step {step}', {
        label,
        step: n,
      })
    }
    if (hasActiveThinking) {
      return tx('正在思考 · 第 {step} 步', 'Thinking · Step {step}', {
        step: toolSteps.length + 1,
      })
    }
    if (toolSteps.length > 0) {
      return tx('正在处理 · 第 {step} 步', 'Working · Step {step}', {
        step: toolSteps[toolSteps.length - 1].stepNumber,
      })
    }
    return tx('正在处理', 'Working')
  }

  const stepCount = toolSteps.length
  const hasThinking = view.steps.some((step) => step.type === 'thinking')
  const memoryNames = new Set(['memory_read', 'memory_search', 'memory_write'])
  const hasOnlyMemoryTools =
    toolSteps.length > 0 && toolSteps.every((step) => memoryNames.has(step.block.name))
  const hasOnlySearchTools =
    toolSteps.length > 0 &&
    toolSteps.every(
      (step) => step.block.name === 'web_search' || step.block.name === 'web_fetch'
    )

  if (!streaming && !hasResponse) {
    if (hasOnlySearchTools) {
      return tx(
        '已停止检索（{count} 步）',
        `Search stopped ({count} ${stepCount === 1 ? 'step' : 'steps'})`,
        { count: stepCount }
      )
    }
    return tx(
      '已停止（{count} 步）',
      `Stopped ({count} ${stepCount === 1 ? 'step' : 'steps'})`,
      { count: stepCount }
    )
  }

  const intervals: Array<[number, number]> = []
  let fallbackMs = 0
  for (const step of view.steps) {
    if (step.type === 'thinking') {
      for (const block of step.blocks) {
        if (block.startedAt !== undefined) {
          intervals.push([block.startedAt, block.endedAt ?? now])
        } else if (block.elapsedSeconds !== undefined) {
          fallbackMs += block.elapsedSeconds * 1000
        }
      }
    } else if (step.type === 'client_tool' && step.block.status !== 'aborted_loop') {
      intervals.push([step.block.startedAt, step.block.endedAt ?? now])
    }
  }

  let totalMs = fallbackMs
  if (intervals.length > 0) {
    intervals.sort((a, b) => a[0] - b[0])
    let [curStart, curEnd] = intervals[0]
    for (let i = 1; i < intervals.length; i++) {
      const [start, end] = intervals[i]
      if (start <= curEnd) {
        curEnd = Math.max(curEnd, end)
      } else {
        totalMs += Math.max(0, curEnd - curStart)
        curStart = start
        curEnd = end
      }
    }
    totalMs += Math.max(0, curEnd - curStart)
  }

  const seconds = Math.max(1, Math.round(totalMs / 1000))
  if (hasOnlyMemoryTools && !hasThinking) {
    const hasWrite = toolSteps.some((step) => step.block.name === 'memory_write')
    const hasRead = toolSteps.some((step) => step.block.name !== 'memory_write')
    if (hasWrite && hasRead) {
      return tx(
        '已读取并更新记忆（用时 {seconds} 秒）',
        'Read & updated memory ({seconds}s)',
        { seconds }
      )
    }
    if (hasWrite) {
      return tx('已更新记忆（用时 {seconds} 秒）', 'Updated memory ({seconds}s)', { seconds })
    }
    return tx('已读取记忆（用时 {seconds} 秒）', 'Read memory ({seconds}s)', { seconds })
  }
  if (hasOnlySearchTools) {
    if (hasThinking) {
      return tx(
        '已思考与检索（用时 {seconds} 秒 · {count} 步）',
        `Thought & searched ({seconds}s · {count} ${stepCount === 1 ? 'step' : 'steps'})`,
        { seconds, count: stepCount }
      )
    }
    return tx(
      '已检索（用时 {seconds} 秒 · {count} 步）',
      `Searched ({seconds}s · {count} ${stepCount === 1 ? 'step' : 'steps'})`,
      { seconds, count: stepCount }
    )
  }
  if (hasThinking) {
    return tx(
      '已思考并完成（用时 {seconds} 秒 · {count} 步）',
      `Thought & used tools ({seconds}s · {count} ${stepCount === 1 ? 'step' : 'steps'})`,
      { seconds, count: stepCount }
    )
  }
  return tx(
    '已使用工具（用时 {seconds} 秒 · {count} 步）',
    `Used tools ({seconds}s · {count} ${stepCount === 1 ? 'step' : 'steps'})`,
    { seconds, count: stepCount }
  )
}
