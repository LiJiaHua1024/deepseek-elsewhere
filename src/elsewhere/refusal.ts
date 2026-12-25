import type { AssistantMessage } from '../services/chat/types.js'

/** 判断拒答回复中是否保留了非模板的思考或正文内容。 */
export const hasRefusedContent = (reply: Pick<AssistantMessage, 'blocks'>): boolean =>
  reply.blocks.some(
    (block) =>
      (block.type === 'thinking' && Boolean(block.thinking.trim())) ||
      (block.type === 'text' && !block.isTemplate && Boolean(block.text.trim()))
  )

/** 提取服务端在拒答详情里附带的说明（例如被拦截图片的位置）。 */
export const getRefusalExplanation = (
  reply: Pick<AssistantMessage, 'stopDetails'>
): string | undefined => {
  const explanation = reply.stopDetails?.explanation
  return typeof explanation === 'string' && explanation.trim() ? explanation.trim() : undefined
}
