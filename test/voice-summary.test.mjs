import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSpeechSummaryPrompt, summarizeSpeech } from '../lib/voice-summary.js'

test('长回复语音精炼：用默认模型做一次口播摘要，输出去 Markdown 的短文本', async () => {
  let captured = null
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: '**完成了**，结果是 42。\n详情已写入文件。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const summary = await summarizeSpeech({
    text: '这是一段很长的原始回复。'.repeat(30),
    llm,
    defaultSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
  })
  assert.equal(summary, '完成了，结果是 42。 详情已写入文件。')
  assert.equal(captured.provider, 'deepseek-account')
  assert.equal(captured.model, 'deepseek-flash')
  assert.equal(captured.temperature, 0.2)
  assert.match(captured.messages[0].content[0].text, /最多 120 个汉字/)
  assert.match(buildSpeechSummaryPrompt('原文'), /语音播报编辑/)
})

test('语音精炼失败/超时/无模型返回 null，由调用方本地截断兜底', async () => {
  assert.equal(await summarizeSpeech({ text: '原文', llm: null, defaultSelection: () => ({ provider: 'p', model: 'm' }) }), null)
  const failed = {
    stream() {
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error' } }
      })()
    },
  }
  assert.equal(await summarizeSpeech({ text: '原文', llm: failed, defaultSelection: () => ({ provider: 'p', model: 'm' }) }), null)
})
