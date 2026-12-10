import { pickText } from '../../elsewhere/text.js'
import { isTranslationKey, translate } from '../../i18n/index.js'
import { classifyStatus } from '../api/errors.js'
import { useSettings } from '../settings.js'
import type { AssistantMessage } from './types.js'

export type Notice = {
  text: string
  /** 模板答复使用正文样式；其余统一为红色错误提示。 */
  presentation?: 'response'
  /** 需要用户处理的问题附带的操作 */
  action?: 'apiKey' | 'topUp'
  /** 错误或诊断提示不应被复制按钮当作助手正文复制。 */
  copyable?: boolean
}

const getTemplateText = (reply: AssistantMessage) =>
  reply.blocks
    .map((block) => (block.type === 'text' && block.isTemplate ? block.text : ''))
    .join('')

/** 回复出错或未正常结束时展示的提示 */
export const describeReply = (reply: AssistantMessage): Notice | null => {
  if (reply.status === 'error' && reply.error) {
    const { kind, status, localMessage } = reply.error
    // 导入的历史可能来自不同版本；不识别的文案沿用保存时的原文。
    const message =
      localMessage && isTranslationKey(localMessage.key)
        ? translate(localMessage.key, localMessage.params)
        : reply.error.message
    // 历史补传错误刷新后仍需说明原因，恢复沿用附件卡片或重新生成。
    if (kind === 'upload') {
      return { text: message || translate('uploadFileStatusFailed') }
    }
    if (kind === 'network') {
      return { text: translate('commonNetworkErrorToast') }
    }
    switch (classifyStatus(status)) {
      case 'unauthorized':
        return { text: translate('replyInvalidApiKey'), action: 'apiKey' }
      case 'insufficientBalance':
        return { text: translate('replyInsufficientBalance'), action: 'topUp' }
      case 'rateLimited':
        return { text: translate('replyRateLimited') }
      case 'serverBusy':
        return { text: translate('completionServerErrorToast') }
      default:
        return message ? { text: message } : null
    }
  }
  const template = getTemplateText(reply)
  // 归档不带结构化错误，错误文案保存在模板中，仍按错误提示展示。
  if (reply.status === 'error' && template) {
    return { text: template }
  }
  if (reply.stopReason === 'refusal') {
    // 导入的拒绝回复优先展示归档中的模板，普通正文仍不可展示。
    return { text: template || translate('replyRefused'), presentation: 'response' }
  }
  if (template) {
    return { text: template, presentation: 'response' }
  }
  const hasText = reply.blocks.some(
    (block) => block.type === 'text' && block.text.trim() && !block.isTemplate
  )
  const hasThinking = reply.blocks.some(
    (block) => block.type === 'thinking' && block.thinking.trim()
  )
  const hasActiveTool = reply.blocks.some(
    (block) =>
      block.type === 'client_tool_call' &&
      (block.status === 'running' || block.status === 'awaiting_confirmation')
  )
  if (reply.status === 'done' && hasThinking && !hasText && !hasActiveTool) {
    const { locale } = useSettings.getState()
    return {
      text:
        reply.stopReason === 'max_tokens'
          ? pickText(
              locale,
              '模型在思考阶段用尽输出上限，没有生成正文，可尝试关闭深度思考或降低思考强度后重试。',
              'The model reached the output limit while thinking and produced no answer. Try disabling thinking or lowering the reasoning effort.'
            )
          : pickText(
              locale,
              '模型只返回了思考内容，没有生成正文。',
              'The model returned thinking only and produced no answer.'
            ),
      copyable: false,
    }
  }
  return null
}
