import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { describe, expect, it } from 'vitest'
import { AiSdkProvider, type Message } from '../src/index'

// Feed the installed OpenRouter SDK a stream, round-trip the reply through
// JSON like a stored run, and inspect what the SDK sends on the next call.
const user: Message = { id: 'u', role: 'user', parts: [{ kind: 'text', text: 'Look up' }] }
const tool = {
  tool_calls: [
    { index: 0, id: 'call', type: 'function', function: { name: 'lookup', arguments: '{}' } },
  ],
}
const result: Message = {
  id: 't',
  role: 'tool',
  parts: [{ kind: 'tool_result', callId: 'call', name: 'lookup', content: 'ok' }],
}

async function replay(model: string, deltas: object[]) {
  const calls: { messages: { role: string; reasoning_details?: unknown[] }[] }[] = []
  const router = createOpenRouter({
    apiKey: 'fixture',
    fetch: async (_, init) => {
      calls.push(JSON.parse(String(init?.body)))
      const chunks = calls.length === 1 ? deltas : [{ content: 'done' }]
      const finish = chunks.includes(tool) ? 'tool_calls' : 'stop'
      const body = [...chunks, {}].map((delta, i) => {
        const choice = { index: 0, delta, finish_reason: i === chunks.length ? finish : null }
        return `data: ${JSON.stringify({ choices: [choice] })}\n\n`
      })
      return new Response(`${body.join('')}data: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })
  const provider = new AiSdkProvider(router(model))
  const messages = [user]
  for await (const event of provider.stream(messages, [], {})) {
    if (event.kind === 'Reply') messages.push(JSON.parse(JSON.stringify(event.message)))
  }
  messages.push(deltas.includes(tool) ? result : user)
  for await (const _ of provider.stream(messages, [], {})) {
    // Drain the follow-up.
  }
  return calls[1]?.messages.find((m) => m.role === 'assistant')
}

describe('OpenRouter reasoning replay', () => {
  it.each(['anthropic-claude-v1', 'google-gemini-v1'])(
    'keeps a late %s signature',
    async (format) => {
      const block = { type: 'reasoning.text', format, text: 'thought', index: 0 }
      const sent = await replay(
        format.startsWith('google') ? 'google/gemini' : 'anthropic/claude',
        [
          { reasoning_details: [block] },
          { content: 'Looking' },
          tool,
          { reasoning_details: [{ ...block, text: '', signature: 'signed' }] },
        ],
      )
      expect(sent?.reasoning_details).toEqual([{ ...block, signature: 'signed' }])
    },
  )

  const encrypted = {
    type: 'reasoning.encrypted',
    format: 'openai-responses-v1',
    data: 'opaque',
    id: 'rs_1',
  }
  it('keeps encrypted reasoning even without a reasoning delta or tool call', async () => {
    const sent = await replay('openai/gpt', [
      { reasoning_details: [encrypted] },
      { content: 'Answer' },
    ])
    expect(sent).toMatchObject({ content: 'Answer', reasoning_details: [encrypted] })
  })

  it('replaces a partial snapshot with the final list in order', async () => {
    const summary = {
      type: 'reasoning.summary',
      summary: 'summary',
      format: encrypted.format,
      id: encrypted.id,
    }
    const sent = await replay('openai/gpt', [
      { reasoning_details: [summary] },
      tool,
      { reasoning_details: [encrypted] },
    ])
    expect(sent?.reasoning_details).toEqual([summary, encrypted])
  })
})
