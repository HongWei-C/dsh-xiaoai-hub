/** 语音播报文本：取本轮最后一条 assistant 文本，并去掉不适合朗读的 Markdown/代码。 */

export const DEFAULT_SPEECH_MAX_CHARS = 200

export function extractAssistantReply(agent, sinceSeq = 0) {
  const session = agent && agent.session
  if (!session || typeof session.snapshotEvents !== 'function') return ''
  let events = []
  try {
    events = session.snapshotEvents(Number(sinceSeq) || 0)
  } catch {
    return ''
  }
  let text = ''
  for (const event of events || []) {
    if (!event || event.type !== 'assistant/message') continue
    const content = event.data && event.data.message && event.data.message.content
    if (!Array.isArray(content)) continue
    const current = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (current) text = current
  }
  return text
}

/** 只朗读正文；代码块/超长部分改为提示去会话查看。 */
export function toSpeechText(raw, maxChars = DEFAULT_SPEECH_MAX_CHARS) {
  let text = String(raw ?? '')
  let hadCode = false
  text = text.replace(/```[\s\S]*?```/g, () => {
    hadCode = true
    return ' '
  })
  text = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return hadCode ? '回复里有代码或长内容，请到会话里查看。' : ''
  const limit = Math.max(50, Number(maxChars) || DEFAULT_SPEECH_MAX_CHARS)
  if (text.length > limit) {
    const suffix = '。完整内容请到会话里查看。'
    const head = limit > suffix.length ? text.slice(0, limit - suffix.length).replace(/[。！？.!?;；,，:：\s]+$/u, '') : ''
    text = head + suffix.slice(0, Math.max(0, limit - head.length))
  }
  return text
}
