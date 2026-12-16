import { describe, expect, it } from 'vitest'

import {
  composeActivationPrompt,
  composeFollowUp,
  INDIVIDUAL_MARK,
  renderIndividualContext,
  renderSharedContext,
  roleDutySummary,
  SHARED_MARK,
} from '../src/society/prompt.ts'
import type { RoleTemplate, SocietyTask } from '../src/society/types.ts'

const task: SocietyTask = {
  id: 'task-1',
  title: '实现登录接口',
  goal: '登录接口可用且有测试',
  status: 'open',
  createdAt: 1_700_000_000_000,
  contextVersion: 1,
  workspace: '/data/tasks/task-1/workspace',
  artifacts: [],
}

const role: RoleTemplate = {
  id: 'coder-abc123',
  name: '编码员',
  description: '按规格写代码并自测',
  promptBody: '按任务说明实现。\n\n写完自测，报告先说结论。',
}

describe('prompt 装配', () => {
  it('公共段：两次渲染逐字节一致，且不含 childId / 时间戳', () => {
    const first = renderSharedContext(task, '接口契约：POST /login')
    const second = renderSharedContext({ ...task }, '接口契约：POST /login')

    expect(second).toBe(first)
    expect(first).toContain('task-1')
    expect(first).toContain('实现登录接口')
    expect(first).toContain('/data/tasks/task-1/workspace')
    expect(first).toContain('接口契约：POST /login')
    // 公共段里不许出现每个成员不同或每次渲染不同的内容。
    expect(first).not.toMatch(/t[0-9a-f]{6,}-/)
    expect(first).not.toContain(String(task.createdAt))
    expect(first).not.toContain('parent-session')
  })

  it('没有模板时公共段照样成立；有模板时只裁首尾空行', () => {
    expect(renderSharedContext(task, undefined)).toBe(renderSharedContext(task, ''))
    expect(renderSharedContext(task, '\n\n要点\n\n')).toContain('## 任务上下文\n要点')
  })

  it('个体段：角色名 + 摘要 + 职责正文 + 本次交办，职责正文原样保留', () => {
    const individual = renderIndividualContext(role, '先写接口，再补测试')

    expect(individual).toContain('# 你的角色：编码员')
    expect(individual).toContain('按规格写代码并自测')
    expect(individual).toContain(role.promptBody)
    expect(individual).toContain('## 本次交办\n先写接口，再补测试')
    expect(renderIndividualContext(role, undefined)).not.toContain('本次交办')
  })

  it('启动 prompt：公共段在前、个体段在后，只有一个文本块', () => {
    const prompt = composeActivationPrompt(renderSharedContext(task, undefined), renderIndividualContext(role, '开工'))

    expect(prompt.startsWith(`${SHARED_MARK}\n`)).toBe(true)
    expect(prompt.indexOf(SHARED_MARK)).toBeLessThan(prompt.indexOf(INDIVIDUAL_MARK))
    expect(prompt.endsWith('\n')).toBe(true)
  })

  it('续投消息：原文之后附一行任务上下文 + 职责要点', () => {
    const message = composeFollowUp('把接口文档也补一下。', task, role)

    expect(message.startsWith('把接口文档也补一下。\n\n')).toBe(true)
    const lines = message.trimEnd().split('\n')
    expect(lines.at(-1)).toBe(`[上下文] 任务：实现登录接口（task-1）；你的职责：编码员——按任务说明实现。`)
  })

  it('职责要点：取第一段压成一行，超长截断', () => {
    expect(roleDutySummary(role)).toBe('按任务说明实现。')
    const long = roleDutySummary({ promptBody: '字'.repeat(500) })
    expect(long).toHaveLength(161)
    expect(long.endsWith('…')).toBe(true)
  })
})
