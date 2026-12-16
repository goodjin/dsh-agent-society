import { describe, expect, it } from 'vitest'

import {
  buildCarriedContext,
  CLONE_CHAR_BUDGET,
  CLONE_MESSAGE_MAX,
  CLONE_RECENT_TURNS,
} from '../src/society/clone-context.ts'
import type { SurfaceEvent } from '../src/society/session-lifecycle.ts'

function user(seq: number, text: string): SurfaceEvent {
  return {
    seq,
    type: 'user/message',
    data: { id: `u${seq}`, role: 'user', source: 'user', content: [{ type: 'text', text }] },
  }
}

function assistant(seq: number, text: string): SurfaceEvent {
  return {
    seq,
    type: 'assistant/message',
    data: { message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }] } },
  }
}

function toolResult(seq: number, text: string): SurfaceEvent {
  return {
    seq,
    type: 'tool/result',
    data: { message: { id: `t${seq}`, role: 'tool', content: [{ type: 'text', text }] } },
  }
}

/** 一个完整回合：收到一条消息，回一条带文本的回复。pad 用来把消息撑到指定长度。 */
function turn(index: number, pad = ''): SurfaceEvent[] {
  return [user(index * 2 - 1, `第${index}轮交办${pad}`), assistant(index * 2, `第${index}轮回复${pad}`)]
}

describe('buildCarriedContext（clone 选段）', () => {
  it('只带完整回合的 user/assistant 文本；工具调用、工具结果、没结束的回合都不带', () => {
    const events: SurfaceEvent[] = [
      {
        seq: 1,
        type: 'system/message',
        data: { message: { id: 's', role: 'system', content: [{ type: 'text', text: '系统提示不该出现' }] } },
      },
      ...turn(1),
      user(3, '第2轮交办'),
      {
        seq: 4,
        type: 'assistant/message',
        data: { message: { id: 'a4', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'bash', input: {} }] } },
      },
      toolResult(5, '工具结果不该出现'),
    ]
    const { text, summary } = buildCarriedContext('t1-coder-1', events)

    expect(summary).toMatchObject({
      sourceAgentId: 't1-coder-1',
      completeTurns: 1,
      carriedTurnSeqs: [1],
      openingIncluded: false,
      droppedTurns: 0,
      truncated: false,
    })
    expect(summary.note).toContain('非等价克隆')
    expect(summary.characters).toBe(text.length)
    expect(text).toContain('非等价克隆')
    expect(text).toContain('第1轮交办')
    expect(text).toContain('第1轮回复')
    expect(text).not.toContain('第2轮交办')
    expect(text).not.toContain('工具结果不该出现')
    expect(text).not.toContain('系统提示不该出现')
  })

  it(`超过 ${CLONE_RECENT_TURNS} 轮：带最近 K 个完整回合 + 开头目标段（首轮只带收到的那条）`, () => {
    const events: SurfaceEvent[] = []
    for (let index = 1; index <= 8; index += 1) events.push(...turn(index))
    const { text, summary } = buildCarriedContext('src', events)

    expect(summary.completeTurns).toBe(8)
    expect(summary.carriedTurnSeqs).toEqual([3, 4, 5, 6, 7, 8])
    expect(summary.openingIncluded).toBe(true)
    expect(summary.droppedTurns).toBe(2)
    expect(text).toContain('源会话开头（目标段')
    expect(text).toContain('第1轮交办')
    expect(text).not.toContain('第1轮回复')
    expect(text).not.toContain('第2轮交办')
    expect(text).toContain('第3轮交办')
    expect(text).toContain('第8轮回复')
  })

  it('单条消息超长：截断到单条上限并标记 truncated', () => {
    const long = '字'.repeat(CLONE_MESSAGE_MAX + 100)
    const { text, summary } = buildCarriedContext('src', [user(1, long), assistant(2, '好')])

    expect(summary.truncated).toBe(true)
    expect(text).toContain('…（已截断）')
    expect(text).not.toContain(long)
  })

  it('预算：最新一轮无条件带，装不下的旧回合不带', () => {
    // 每轮两条消息都顶到单条上限，一轮约 2×上限；总预算只够一两轮。
    const events: SurfaceEvent[] = []
    for (let index = 1; index <= 4; index += 1) events.push(...turn(index, '字'.repeat(CLONE_MESSAGE_MAX)))
    const { text, summary } = buildCarriedContext('src', events)

    expect(summary.completeTurns).toBe(4)
    expect(summary.carriedTurnSeqs.at(-1)).toBe(4)
    expect(summary.carriedTurnSeqs).not.toContain(1)
    expect(summary.droppedTurns).toBeGreaterThanOrEqual(2)
    expect(text).toContain('第4轮交办')
    expect(text).not.toContain('第1轮交办')
    expect(summary.characters).toBeLessThan(CLONE_CHAR_BUDGET + 2 * CLONE_MESSAGE_MAX + 1_000)
  })

  it('没有完整回合：text 为空串（工具层据此拒绝 clone）', () => {
    const { text, summary } = buildCarriedContext('src', [user(1, '在吗'), toolResult(2, '工具输出')])

    expect(text).toBe('')
    expect(summary).toMatchObject({
      completeTurns: 0,
      carriedTurnSeqs: [],
      openingIncluded: false,
      droppedTurns: 0,
      characters: 0,
    })
    expect(buildCarriedContext('src', []).text).toBe('')
  })

  it('正文里的反引号不会提前关掉围栏', () => {
    const { text } = buildCarriedContext('src', [user(1, '看这段 ```js\ncode\n```'), assistant(2, '好')])

    expect(text).toContain('````')
    expect(text).toContain('```js')
  })

  it('一条消息里的多个文本块拼起来，非文本块跳过', () => {
    const events: SurfaceEvent[] = [
      {
        seq: 1,
        type: 'user/message',
        data: {
          id: 'u1',
          role: 'user',
          content: [
            { type: 'text', text: '第一段' },
            { type: 'image', url: 'x' },
            { type: 'text', text: '第二段' },
          ],
        },
      },
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          message: {
            id: 'a2',
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: '思考不该出现' },
              { type: 'text', text: '好的' },
            ],
          },
        },
      },
    ]
    const { text, summary } = buildCarriedContext('src', events)

    expect(summary.completeTurns).toBe(1)
    expect(text).toContain('第一段\n第二段')
    expect(text).toContain('好的')
    expect(text).not.toContain('思考不该出现')
  })
})
