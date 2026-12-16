import { describe, expect, it } from 'vitest'

import { formatChildId } from '../src/society/agent-registry.ts'
import { INDIVIDUAL_MARK, SHARED_MARK } from '../src/society/prompt.ts'
import type { AgentBinding } from '../src/society/types.ts'
import { createHarness, seedTaskAndRole, type Harness } from './helpers/harness.ts'
import { gateFirstRead, MemoryFs } from './helpers/memory-fs.ts'

function indexAgents(h: Harness): Record<string, AgentBinding> {
  return (h.fs.json(h.indexPath) as { agents: Record<string, AgentBinding> }).agents
}

function shardOf(h: Harness, taskId: string): {
  sequences: Record<string, number>
  agents: Record<string, AgentBinding>
} {
  return h.fs.json(h.shardPath(taskId)) as { sequences: Record<string, number>; agents: Record<string, AgentBinding> }
}

describe('工具清单', () => {
  it('恰好八条，全部带 society_ 前缀（与宿主原生工具不重名）', () => {
    const h = createHarness()
    expect(h.tools.map((tool) => tool.name)).toEqual([
      'society_create_task',
      'society_close_task',
      'society_create_role',
      'society_delete_role',
      'society_list_roles',
      'society_create_agent',
      'society_send_message',
      'society_list_agents',
    ])
    for (const tool of h.tools) {
      expect(tool.name.startsWith('society_')).toBe(true)
      expect(tool.description.length).toBeGreaterThan(0)
      expect(tool.parameters).toMatchObject({ type: 'object' })
      expect(tool.output.schema).toMatchObject({ type: 'object' })
    }
    // 宿主原生自带 send_message、list_agents：裸名一条都不能再注册，否则被静默遮蔽。
    expect(h.tools.some((tool) => tool.name === 'send_message' || tool.name === 'list_agents')).toBe(false)
  })
})

describe('society_create_agent（四条铁律）', () => {
  it('启动请求带 label（字符串，角色名·任务 ID）：宿主写子会话档案时必须', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h, { name: '验证员' })
    await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)

    expect(h.host.activations).toHaveLength(1)
    const spec = h.host.activations[0]!
    expect(typeof spec.label).toBe('string')
    expect(spec.label).toBe(`验证员·${taskId}`)
  })

  it('铁律① + ②：启动前两处已落盘预分配的 childId（reserved），启动后才变 active', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    let atStart: { index?: unknown; shard?: unknown; specChildId?: string } = {}

    h.host.onStart = (spec) => {
      atStart = { index: h.fs.json(h.indexPath), shard: h.fs.json(h.shardPath(taskId)), specChildId: spec.childId }
    }
    const result = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string; phase: string }

    const expected = formatChildId(taskId, roleId, 1)
    expect(result.childId).toBe(expected)
    expect(result.phase).toBe('active')
    expect(atStart.specChildId).toBe(expected)
    // 启动那一刻：索引与分片都有这一行，阶段是 reserved，childId 就是传给宿主的那个。
    expect((atStart.index as { agents: Record<string, AgentBinding> }).agents[expected]).toMatchObject({
      childId: expected,
      taskId,
      roleId,
      phase: 'reserved',
      seq: 1,
    })
    expect((atStart.shard as { agents: Record<string, AgentBinding> }).agents[expected]).toMatchObject({
      phase: 'reserved',
      seq: 1,
    })
    // 启动之后：两处都是 active。
    expect(indexAgents(h)[expected].phase).toBe('active')
    expect(shardOf(h, taskId).agents[expected].phase).toBe('active')
  })

  it('铁律④：启动失败只撤销本次预留行，其余行原样，序号不回退', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const first = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string }
    const second = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string }

    h.host.startError = new Error('宿主说不行')
    await expect(h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)).rejects.toMatchObject({
      code: 'HOST_ERROR',
    })

    expect(Object.keys(indexAgents(h)).sort()).toEqual([first.childId, second.childId].sort())
    expect(Object.keys(shardOf(h, taskId).agents).sort()).toEqual([first.childId, second.childId].sort())
    expect(shardOf(h, taskId).sequences[roleId]).toBe(3)

    // 序号不回退：下一个是 4，被撤销的 3 不会被二次使用。
    h.host.startError = undefined
    const fourth = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string; seq: number }
    expect(fourth.seq).toBe(4)
    expect(fourth.childId).toBe(formatChildId(taskId, roleId, 4))
  })

  it('回执 childId 与预分配不一致：按失败处理并撤销预留', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    h.host.echoChildId = () => 'someone-else'

    await expect(h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)).rejects.toMatchObject({
      code: 'HOST_ERROR',
    })
    expect(indexAgents(h)).toEqual({})
    expect(shardOf(h, taskId).agents).toEqual({})
  })

  it('调用方缺失：先拒绝，不留任何预留行', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)

    await expect(h.tool('society_create_agent').execute({ taskId, roleId }, {})).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    expect(h.fs.files.has(h.indexPath)).toBe(false)
    expect(h.host.activations).toHaveLength(0)
  })

  it('任务已关闭 / 角色不存在：拒绝，且不预留', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    await h.tool('society_close_task').execute({ taskId }, h.exec)

    await expect(h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await expect(h.tool('society_create_agent').execute({ taskId: 'task-9999', roleId }, h.exec)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(h.fs.files.has(h.indexPath)).toBe(false)
    expect(h.host.activations).toHaveLength(0)
  })

  it('启动 prompt：单个文本块，公共段在前，不含 childId，个体段含角色职责与交办', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h, { promptBody: '先读任务说明，再动手。' })
    await h.tasks.writeContextTemplate(taskId, '接口契约：POST /login')

    const result = (await h.tool('society_create_agent').execute(
      { taskId, roleId, briefing: '先把接口写出来' },
      h.exec,
    )) as { childId: string }

    expect(h.host.activations).toHaveLength(1)
    const spec = h.host.activations[0]!
    expect(spec).toMatchObject({
      provider: 'spawn',
      delivery: 'parent',
      parent: h.exec.agent,
      label: `编码员·${taskId}`,
    })
    expect(spec.prompt).toHaveLength(1)
    const text = spec.prompt[0]!.text
    expect(text.indexOf(SHARED_MARK)).toBeLessThan(text.indexOf(INDIVIDUAL_MARK))
    expect(text).toContain('接口契约：POST /login')
    expect(text).toContain('先读任务说明，再动手。')
    expect(text).toContain('先把接口写出来')
    expect(text).not.toContain(result.childId)
  })

  it('同任务的两个成员：公共段逐字节一致，只有个体段不同', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const other = await h.roles.create({ name: '评审员', description: '只读评审', promptBody: '逐条核对。' })
    await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)
    await h.tool('society_create_agent').execute({ taskId, roleId: other.id }, h.exec)

    const [a, b] = h.host.activations.map((spec) => spec.prompt[0]!.text)
    const sharedOf = (text: string): string => text.slice(0, text.indexOf(INDIVIDUAL_MARK))
    expect(sharedOf(a!)).toBe(sharedOf(b!))
    expect(a).not.toBe(b)
  })

  it('成员已启动但阶段更新失败：不回滚，如实带回 phaseError', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    // 启动之后那次 markStarted 写索引时失败（分片已写、索引没写）。
    h.fs.failRename = (_from, to) => to === h.indexPath && h.host.activations.length === 1

    const result = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as {
      phase: string
      phaseError?: string
    }
    expect(result.phase).toBe('reserved')
    expect(result.phaseError).toContain('阶段更新失败')
    expect(indexAgents(h)[formatChildId(taskId, roleId, 1)]).toMatchObject({ phase: 'reserved' })
    expect(h.host.activations).toHaveLength(1)
  })
})

describe('删角色与预留绑定的并发（TOCTOU）', () => {
  it('角色在「读过之后、预留之前」被删：create_agent 拒绝，不留指向已删角色的绑定', async () => {
    const fs = new MemoryFs()
    const h = createHarness(fs)
    const { taskId, roleId } = await seedTaskAndRole(h)
    // create_agent 读完角色文件后停住；delete_role 完整跑完，再放行。
    const gate = gateFirstRead(fs, `/data/roles/${roleId}.md`)

    const creating = h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)
    await gate.reached
    expect(await h.tool('society_delete_role').execute({ roleId }, h.exec)).toEqual({ roleId, deleted: true })
    gate.release()

    await expect(creating).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(fs.files.has(h.indexPath)).toBe(false)
    expect(h.host.activations).toHaveLength(0)
    await expect(h.roles.read(roleId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('预留进行到一半时删角色：删除等预留落盘后复查占用，被拒；角色与绑定都在', async () => {
    const fs = new MemoryFs()
    const h = createHarness(fs)
    const { taskId, roleId } = await seedTaskAndRole(h)
    // 预留读到成员索引后停住（绑定还没落盘）；此时发起删角色。
    const gate = gateFirstRead(fs, h.indexPath)

    const creating = h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)
    await gate.reached
    const deleting = h.tool('society_delete_role').execute({ roleId }, h.exec)
    await new Promise((resolve) => setTimeout(resolve, 0))
    gate.release()

    await expect(deleting).rejects.toMatchObject({ code: 'CONFLICT' })
    const created = (await creating) as { childId: string; phase: string }
    expect(created.phase).toBe('active')
    expect(Object.keys(indexAgents(h))).toEqual([created.childId])
    expect(await h.roles.read(roleId)).toMatchObject({ id: roleId })
    expect(h.host.activations).toHaveLength(1)
  })
})

describe('society_send_message', () => {
  it('续投：消息末尾自动附一行任务上下文 + 职责要点', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const { childId } = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string }

    const result = (await h.tool('society_send_message').execute(
      { agentId: childId, content: '把接口文档也补一下。' },
      h.exec,
    )) as { agentId: string; messageId: string }

    expect(result).toEqual({ agentId: childId, messageId: 'msg-1' })
    expect(h.host.messages).toHaveLength(1)
    const sent = h.host.messages[0]!
    expect(sent.childId).toBe(childId)
    expect(sent.sender).toBe(h.exec.agent)
    expect(sent.content.startsWith('把接口文档也补一下。\n\n')).toBe(true)
    expect(sent.content.trimEnd().split('\n').at(-1)).toContain('你的职责：编码员——按任务说明实现。')
  })

  it('成员不存在 / 任务已关闭：拒绝，不投消息', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const { childId } = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string }

    await expect(h.tool('society_send_message').execute({ agentId: '查无此人', content: '在吗' }, h.exec)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await h.tool('society_close_task').execute({ taskId }, h.exec)
    await expect(h.tool('society_send_message').execute({ agentId: childId, content: '在吗' }, h.exec)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect(h.host.messages).toHaveLength(0)
  })
})

describe('角色与清单工具', () => {
  it('create_role / list_roles：新建即出现在清单里', async () => {
    const h = createHarness()
    const created = (await h.tool('society_create_role').execute(
      { name: '编码员', description: '写代码', promptBody: '按规格实现。' },
      h.exec,
    )) as { roleId: string; name: string }

    expect(created).toMatchObject({ name: '编码员', description: '写代码' })
    const listed = (await h.tool('society_list_roles').execute({}, h.exec)) as { roles: Array<{ roleId: string }> }
    expect(listed.roles.map((role) => role.roleId)).toEqual([created.roleId])
  })

  it('delete_role：仍被未关闭任务的成员使用时拒绝；任务关闭后可删', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)

    await expect(h.tool('society_delete_role').execute({ roleId }, h.exec)).rejects.toMatchObject({ code: 'CONFLICT' })
    await h.tool('society_close_task').execute({ taskId }, h.exec)
    expect(await h.tool('society_delete_role').execute({ roleId }, h.exec)).toEqual({ roleId, deleted: true })
    await expect(h.tool('society_delete_role').execute({ roleId }, h.exec)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('list_agents：带出角色名与阶段', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const { childId } = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string }

    const listed = (await h.tool('society_list_agents').execute({ taskId }, h.exec)) as {
      taskId: string
      agents: Array<{ childId: string; roleName: string; phase: string; seq: number }>
    }
    expect(listed.taskId).toBe(taskId)
    expect(listed.agents).toEqual([
      expect.objectContaining({ childId, roleName: '编码员', phase: 'active', seq: 1 }),
    ])
  })

  it('create_task / close_task：工具返回值与存储一致', async () => {
    const h = createHarness()
    const created = (await h.tool('society_create_task').execute({ title: '实现登录接口', goal: '可用' }, h.exec)) as {
      taskId: string
      status: string
      workspace: string
    }
    expect(created).toMatchObject({ title: '实现登录接口', status: 'open', contextVersion: 1 })
    expect(created.workspace).toBe(`/data/tasks/${created.taskId}/workspace`)
    expect(await h.tool('society_close_task').execute({ taskId: created.taskId }, h.exec)).toEqual({
      taskId: created.taskId,
      status: 'closed',
    })
  })

  it('参数校验：空标题、空目标、缺字段都报 INVALID_INPUT', async () => {
    const h = createHarness()
    await expect(h.tool('society_create_task').execute({ title: ' ', goal: 'g' }, h.exec)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(h.tool('society_create_task').execute({ title: 't' }, h.exec)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(h.tool('society_create_task').execute('不是对象', h.exec)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('render：输出与返回值一致的 JSON 文本', async () => {
    const h = createHarness()
    const value = { roles: [] }
    const blocks = h.tool('society_list_roles').output.render({}, value)
    expect(blocks).toEqual([{ type: 'text', text: JSON.stringify(value, null, 2) }])
  })
})
