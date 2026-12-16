import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { apply as applyEntry, name as entryName, type AgentSocietyService } from '../src/entry.ts'
import { apply as applyTools, inject as toolsInject, name as toolsName } from '../src/tools.ts'
import { apply as applyUi, inject as uiInject, name as uiName } from '../src/ui.ts'
import type { ToolDefinition } from '../src/society/tools.ts'
import { FakeSubagents } from './helpers/harness.ts'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-society-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface FakeRoot {
  provided: Record<string, unknown>
  disposers: Array<() => void>
}

/** 假宿主上下文：根上下文经 Symbol.for('cordis.root') 给出。 */
function fakeCtx() {
  const root: FakeRoot = { provided: {}, disposers: [] }
  const ctx = {
    provide(name: string, value: unknown) {
      root.provided[name] = value
      const dispose = () => {
        delete root.provided[name]
      }
      root.disposers.push(dispose)
      return dispose
    },
    inject() {
      return { dispose() {} }
    },
  }
  Object.defineProperty(ctx, Symbol.for('cordis.root'), { value: root, enumerable: false })
  return { ctx, root }
}

describe('三行入口', () => {
  it('声明：裸包名行 name 等于包名；工具行与 UI 行的 inject 依赖根服务', () => {
    expect(entryName).toBe('@goodjin2/dsh-agent-society')
    expect(toolsName).toBe('agent-society-tools')
    expect(uiName).toBe('agent-society-ui')
    expect(toolsInject).toEqual(['tools', 'agentSociety'])
    expect(uiInject).toEqual(['webServer', 'connection', 'agentSociety'])
  })

  it('根服务发布到根上下文；卸载后撤销', () => {
    const { ctx, root } = fakeCtx()
    const dispose = applyEntry(ctx, { dataDir: tempDir() })

    const service = root.provided.agentSociety as AgentSocietyService
    expect(service.tasks).toBeDefined()
    expect(service.roles).toBeDefined()
    expect(service.agents).toBeDefined()
    expect(service.artifacts).toBeDefined()
    expect(service.lifecycle).toBeDefined()
    expect(service.board).toBeDefined()

    dispose()
    expect(root.provided.agentSociety).toBeUndefined()
  })

  it('端到端（真实盘）：根服务 → 工具行注册十七条 → 建任务、建角色、起成员、续投', async () => {
    const { ctx, root } = fakeCtx()
    const dataDir = tempDir()
    applyEntry(ctx, { dataDir })
    const service = root.provided.agentSociety as AgentSocietyService

    const registered: ToolDefinition[] = []
    const disposeTools = applyTools({
      tools: { register: (definition) => (registered.push(definition), () => undefined) },
      agentSociety: service,
    })
    expect(registered.map((tool) => tool.name)).toHaveLength(17)
    expect(registered.every((tool) => tool.name.startsWith('society_'))).toBe(true)

    const host = new FakeSubagents()
    service.lifecycle = service.lifecycle
    const call = async (name: string, args: unknown) => {
      const tool = registered.find((definition) => definition.name === name)
      if (tool === undefined) throw new Error(`工具不存在: ${name}`)
      return tool.execute(args, { agent: { id: 'parent-session' } })
    }

    const task = (await call('society_create_task', { title: '实现登录接口', goal: '可用' })) as { taskId: string }
    const role = (await call('society_create_role', { name: '编码员', description: '写代码', promptBody: '按规格实现。' })) as {
      roleId: string
    }
    // 根服务的 subagents 取用器此刻还拿不到宿主：create_agent 必须明确报 HOST_UNAVAILABLE。
    await expect(call('society_create_agent', { taskId: task.taskId, roleId: role.roleId })).rejects.toMatchObject({
      code: 'HOST_UNAVAILABLE',
    })
    // 宿主子代理服务在根服务之后才出现（ctx.get 现取兜底）。
    ;(ctx as { get?: (name: string) => unknown }).get = (name) => (name === 'subagents' ? host : undefined)

    const agent = (await call('society_create_agent', { taskId: task.taskId, roleId: role.roleId })) as {
      childId: string
      phase: string
    }
    expect(agent.phase).toBe('active')
    expect(host.activations).toHaveLength(1)

    const sent = (await call('society_send_message', { agentId: agent.childId, content: '继续' })) as { messageId: string }
    expect(sent.messageId).toBe('msg-1')
    expect(host.messages[0]!.content).toContain('你的职责：编码员')

    const listed = (await call('society_list_agents', { taskId: task.taskId })) as { agents: unknown[] }
    expect(listed.agents).toHaveLength(1)

    disposeTools()
  })

  it('UI 行：注册四条路由；注册失败只警告不抛', () => {
    const { ctx, root } = fakeCtx()
    applyEntry(ctx, { dataDir: tempDir() })
    const service = root.provided.agentSociety as AgentSocietyService

    const paths: string[] = []
    const dispose = applyUi({
      effect: (factory) => factory(),
      webServer: {
        register(route) {
          paths.push(route.path)
          return () => undefined
        },
      },
      connection: { admit: () => ({ peer: {} }) },
      agentSociety: service,
    })
    expect(paths).toEqual([
      '/agent-society/tasks',
      '/agent-society/roles',
      '/agent-society/agents',
      '/agent-society/artifacts',
    ])
    dispose()

    expect(() =>
      applyUi({
        effect: () => {
          throw new Error('宿主契约不匹配')
        },
        webServer: { register: () => undefined },
        connection: { admit: () => ({ peer: {} }) },
        agentSociety: service,
      }),
    ).not.toThrow()
  })
})
