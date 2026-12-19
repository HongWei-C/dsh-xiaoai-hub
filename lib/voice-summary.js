/**
 * 长回复的语音精炼：只在文本超出播报阈值时，用默认 DSH 模型做一次
 * “口播摘要”请求，避免把整篇工作结果一字不差念出来。失败/超时返回 null，
 * 调用方继续使用本地 200 字截断兜底，不阻断最终语音。
 */
import { toSpeechText } from './speech-text.js'

export const SPEECH_SUMMARY_THRESHOLD = 120
export const SPEECH_SUMMARY_TARGET = 120

export function buildSpeechSummaryPrompt(text) {
  return [
    '你是小爱音箱的语音播报编辑。把下面这段较长的助手回复压缩成适合口播的中文摘要。',
    '要求：保留结论、关键数字、下一步或需要用户确认的事项；删掉重复解释、寒暄、过程细节和大段原文/代码/表格。',
    '用 1 到 3 句自然口语，最多 120 个汉字；不添加原文没有的信息，不复述这些要求，不要 Markdown、标题、列表、表情。只输出播报文本。',
    '原文：',
    String(text ?? ''),
  ].join('\n')
}

export async function summarizeSpeech({ text, llm, defaultSelection, timeoutMs = 18000, modelSelection = null }) {
  let selection = modelSelection
  if (!selection && typeof defaultSelection === 'function') {
    try { selection = defaultSelection() } catch { selection = null }
  }
  if (!llm || typeof llm.stream !== 'function' || !selection || !selection.provider || !selection.model) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 18000))
  let raw = ''
  let finish = null
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: buildSpeechSummaryPrompt(text) }] }],
      temperature: 0.2,
      maxTokens: 600,
      signal: controller.signal,
    })) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason || null
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
  if (finish && finish.kind && finish.kind !== 'stop') return null
  const cleaned = toSpeechText(raw, 1000)
  return cleaned || null
}
