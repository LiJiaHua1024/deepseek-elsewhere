const contextOverflow =
  /\b(?:maximum context length|context (?:window|length)(?: (?:is|was))? exceeded|exceeds? (?:the |this model.s )?(?:maximum |max )?context (?:window|length)|input[-_ ]tokens? exceed(?:s|ed)? the limit|user input too long, \d+ tokens exceeds max \d+ tokens)\b/i
const attachmentOverflow =
  /\b(?:too many|at most \d+) (?:documents|images)\b|\b(?:document|image) (?:count|tokens|text size|total size) (?:limit exceeded|exceeds?)\b/i

/** 判断报错码或报错文本是否属于上下文窗口/附件容量超限。 */
export const matchesContextOverflow = (code: string | null | undefined, message: string): boolean =>
  code === 'context_length_exceeded' ||
  code === 'context_window_exceeded' ||
  contextOverflow.test(message) ||
  attachmentOverflow.test(message)
