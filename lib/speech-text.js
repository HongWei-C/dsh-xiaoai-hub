/** 语音播报文本：取本轮最后一条 assistant 文本，并去掉不适合朗读的 Markdown/代码。 */

export const DEFAULT_SPEECH_MAX_CHARS = 200

const CJK_SPACE_BEFORE = /\s+(?=[\u3400-\u9FFF\uF900-\uFAFF])/g
const CJK_SPACE_AFTER = /(?<=[\u3400-\u9FFF\uF900-\uFAFF])\s+/g
const SENTENCE_END = /[。！？!?；;…][”’」』）)\]]?$/
const PAUSE_END = /[。！？!?；;，,：:…][”’」』）)\]]?$/

/** Markdown 链接转口播时：来源/引用类标签不朗读，其它保留链接文字。 */
function speechLinkLabel(label) {
  const text = String(label ?? '').trim()
  if (!text) return ''
  if (/^(?:来源|参考来源|参考资料|参考链接|参考|引用|出处|原文|查看原文|网页|链接)$/u.test(text)) return ''
  if (/^\[\d+\]$/.test(text) || /^\d+$/.test(text)) return ''
  return label
}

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
    .replace(/\[([^\]]+)\]\([^)]*\)/g, (_match, label) => speechLinkLabel(label))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.、)]\s+/gm, '')
    .replace(/[*_~]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
  // 换行/列表项之间给 TTS 一个句读，否则压成空格后会连读。
  text = text.replace(/[ \t]*\n(?:[ \t]*\n)*[ \t]*/g, function (match, offset, source) {
    const before = source.slice(0, offset).trimEnd()
    const after = source.slice(offset + match.length).trimStart()
    if (!before || !after) return ''
    if (PAUSE_END.test(before)) return ''
    if (/^[。！？!?；;，,：:…]/u.test(after)) return ''
    return '。'
  })
  text = text
    .replace(/\s+/g, ' ')
    // 中文/数字相邻处不保留 Markdown 清理后残留的半角空格（TTS 会在这里乱停顿）。
    .replace(CJK_SPACE_BEFORE, '')
    .replace(CJK_SPACE_AFTER, '')
    .trim()
  if (!text) return hadCode ? '回复里有代码或长内容，请到会话里查看。' : ''
  const limit = Math.max(50, Number(maxChars) || DEFAULT_SPEECH_MAX_CHARS)
  if (text.length > limit) {
    const suffix = '完整内容请到会话里查看。'
    if (limit <= suffix.length) return text.slice(0, limit)
    let head = text.slice(0, limit - suffix.length).trimEnd()
    // 截断优先落在句末标点上，别把词/数字拦腰切开。
    const ends = [...head.matchAll(/[。！？!?；;…][”’」』）)\]]?/g)]
    if (ends.length) {
      const last = ends[ends.length - 1]
      head = head.slice(0, last.index + last[0].length)
    } else {
      head = head.replace(/[，,、：:\s]+$/u, '')
    }
    const joiner = SENTENCE_END.test(head) ? '' : '。'
    if (head.length + joiner.length + suffix.length > limit) {
      head = head.slice(0, Math.max(0, limit - suffix.length - joiner.length)).trimEnd()
    }
    text = head + joiner + suffix
  }
  return text
}
