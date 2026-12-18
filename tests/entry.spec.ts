import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { apply as applyEntry, name as entryName, type AgentSocietyService } from '../src/entry.ts'
import { apply as applyTools, inject as toolsInject, name as toolsName } from '../src/tools.ts'
import { apply as applyUi, inject as uiInject, name as uiName } from '../src/ui.ts'
import type { ToolDefinition } from '../src/society/tools.ts'
import { createFakeRootContext, FakeSubagents, mountSociety } from './helpers/harness.ts'

const tempDirs: string[] = []

function tempDir(prefix = 'agent-society-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function callTool(
  tools: ToolDefinition[],
  name: string,
  args: unknown,
  exec: unknown,
): Promise<unknown> {
  const tool = tools.find((definition) => definition.name === name)
  if (tool === undefined) throw new Error(`工具不存在: ${name}`)
  return tool.execute(args, exec)
}

const E2E_ROOT = 'session-root-e2e'

describe('三行入口声明', () => {
  it('裸包名行 name 等于包名；工具行与 UI 行的 inject 依赖根服务', () => {
    expect(entryName).toBe('@goodjin2/dsh-agent-society')
    expect(toolsName).toBe('agent-society-tools')
    expect(uiName).toBe('agent-society-ui')
    expect(toolsInject).toEqual(['tools', 'agentSociety'])
    expect(uiInject).toEqual(['webServer', 'connection', 'agentSociety'])
  })
})

describe('根服务行', () => {
  it('发布到根上下文；服务面完整；卸载后撤销', () => {
    const { ctx, provided } = createFakeRootContext()
    const dispose = applyEntry(ctx, { dataDir: tempDir(), projectDir: '/default-project' })

    const service = provided.agentSociety as AgentSocietyService
    expect(service).toBeDefined()
    expect(service.defaultProjectDir).toBe('/default-project')
    expect(service.workspaces).toBeDefined()
    expect(service.team).toBeDefined()
    expect(service.roles).toBeDefined()
    expect(service.lifecycle).toBeDefined()
    expect(typeof service.lifecycle.startActivation).toBe('function')

    dispose()
    expect(provided.agentSociety).toBeUndefined()
  })

  it('卸载清理：根服务撤销、工具注销、UI 路由撤销', () => {
    const mounted = mountSociety({ dataDir: tempDir(), projectDir: tempDir('project-') })

    expect(mounted.provided.agentSociety).toBe(mounted.service)
    expect(mounted.tools).toHaveLength(4)
    expect([...mounted.routes.keys()].sort()).toEqual([
      '/agent-society/roles',
      '/agent-society/team',
      '/agent-society/workspaces',
    ])

    mounted.dispose()

    expect(mounted.provided.agentSociety).toBeUndefined()
    expect(mounted.tools).toEqual([])
    expect(mounted.routes.size).toBe(0)
  })

  it('宿主子代理服务稍后才出现：先明确报 HOST_UNAVAILABLE，ctx.get 现取后可用（预留序号不回退）', async () => {
    const dataDir = tempDir()
    const projectDir = tempDir('project-')
    const fake = createFakeRootContext()
    const disposeRoot = applyEntry(fake.ctx, { dataDir, projectDir })
    const rootService = fake.provided.agentSociety as AgentSocietyService
    const tools: ToolDefinition[] = []
    const disposeTools = applyTools({
      tools: {
        register(definition: ToolDefinition): unknown {
          tools.push(definition)
          return () => {
            const index = tools.indexOf(definition)
            if (index >= 0) tools.splice(index, 1)
          }
        },
      },
      agentSociety: rootService,
    })
    const rootExec = { agent: { id: 'session-late-host', cwd: projectDir } }
    const role = { name: '编码员', description: '写代码', promptBody: '按规格实现。' }

    await expect(
      callTool(tools, 'society_team', { action: 'add', role }, rootExec),
    ).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })

    fake.ctx.setService('subagents', new FakeSubagents())
    const added = (await callTool(tools, 'society_team', { action: 'add', role }, rootExec)) as {
      childId: string
      seq: number
      phase: string
    }
    // 第一次失败已消耗序号 1（撤销预留但不回退），重试拿到 2。
    expect(added.seq).toBe(2)
    expect(added.phase).toBe('active')
    expect(added.childId.endsWith('-2')).toBe(true)

    disposeTools()
    expect(tools).toEqual([])
    disposeRoot()
    expect(fake.provided.agentSociety).toBeUndefined()
  })
})

describe('UI 行', () => {
  it('注册三条只读路由；注册失败只警告不抛', () => {
    const { ctx, provided } = createFakeRootContext()
    const disposeEntry = applyEntry(ctx, { dataDir: tempDir() })
    const service = provided.agentSociety as AgentSocietyService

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
    expect(paths).toEqual(['/agent-society/workspaces', '/agent-society/team', '/agent-society/roles'])
    dispose()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() =>
        applyUi({
          effect: (factory) => factory(),
          webServer: {
            register() {
              throw new Error('宿主契约不匹配')
            },
          },
          connection: { admit: () => ({ peer: {} }) },
          agentSociety: service,
        }),
      ).not.toThrow()
      expect(warn).toHaveBeenCalledWith('[dsh-agent-society] UI 路由注册失败:', '宿主契约不匹配')
    } finally {
      warn.mockRestore()
    }
    disposeEntry()
  })
})

describe('端到端（真实盘）', () => {
  it('根服务 → 工具行 → 建角色、自动初始化工作空间、增员、互聊代转、上报 Root、下线、卸载', async () => {
    const dataDir = tempDir()
    const projectDir = tempDir('project-')
    const host = new FakeSubagents()
    const mounted = mountSociety({ dataDir, projectDir, host })
    const rootExec = { agent: { id: E2E_ROOT, cwd: projectDir } }
    const memberAgents = new Map<string, { id: string; cwd: string }>()
    const memberExec = (childId: string) => {
      let agent = memberAgents.get(childId)
      if (agent === undefined) {
        agent = { id: childId, cwd: projectDir }
        memberAgents.set(childId, agent)
      }
      return { agent }
    }

    expect(mounted.tools.map((tool) => tool.name)).toEqual([
      'society_team',
      'society_message',
      'society_workspace',
      'society_role',
    ])

    // 1) Root 建角色、增员。
    const role = (await callTool(
      mounted.tools,
      'society_role',
      { action: 'create', name: '编码员', description: '写代码', promptBody: '按规格实现并自测。' },
      rootExec,
    )) as { roleId: string }
    const first = (await callTool(
      mounted.tools,
      'society_team',
      { action: 'add', roleId: role.roleId, briefing: '实现登录接口' },
      rootExec,
    )) as { childId: string; phase: string; seq: number }
    expect(first).toMatchObject({ phase: 'active', seq: 1 })

    const second = (await callTool(
      mounted.tools,
      'society_team',
      {
        action: 'add',
        role: { name: '评审员', description: '只读评审', promptBody: '逐条核对验收条件。' },
        briefing: '评审接口实现',
      },
      rootExec,
    )) as { childId: string; phase: string; seq: number }
    expect(second).toMatchObject({ phase: 'active', seq: 1 })
    expect(second.childId).not.toBe(first.childId)

    // 2) 真实盘：<project>/.agent-society/<rootSessionId>/.meta/ 下的元数据与名册。
    const metaDir = join(projectDir, '.agent-society', E2E_ROOT, '.meta')
    expect(existsSync(join(metaDir, 'workspace.json'))).toBe(true)
    expect(existsSync(join(metaDir, 'team.json'))).toBe(true)
    expect(existsSync(join(dataDir, 'members-index.json'))).toBe(true)
    const workspaceJson = JSON.parse(readFileSync(join(metaDir, 'workspace.json'), 'utf8')) as {
      rootSessionId: string
      projectDir: string
      workspaceDir: string
      contextVersion: number
    }
    expect(workspaceJson).toMatchObject({
      rootSessionId: E2E_ROOT,
      projectDir,
      workspaceDir: join(projectDir, '.agent-society', E2E_ROOT),
      contextVersion: 0,
    })

    // 3) 启动请求：成员预设 + cwd=项目根目录 + 角色名·childId 标签。
    expect(host.activations).toHaveLength(2)
    expect(host.activations[0]).toMatchObject({
      provider: 'spawn',
      delivery: 'parent',
      childId: first.childId,
      cwd: projectDir,
      agentPreset: 'agent-society-member',
      label: `编码员·${first.childId}`,
    })

    // 4) 成员互聊：A → B 经 rootAgent 代转，不打扰 Root 收件箱。
    const relayed = (await callTool(
      mounted.tools,
      'society_message',
      { to: second.childId, content: '接口设计写在 docs/api.md 了，请评审', kind: 'proposal', refs: ['docs/api.md'] },
      memberExec(first.childId),
    )) as { delivered: Array<{ memberId: string }>; failed: unknown[] }
    expect(relayed.delivered).toHaveLength(1)
    expect(relayed.failed).toEqual([])
    const relayMessage = host.messages[0]!
    expect(relayMessage.sender).toBe(rootExec.agent)
    expect(relayMessage.targetId).toBe(second.childId)
    expect(relayMessage.content.split('\n')[0]).toBe(`【来自 ${first.childId}（编码员） | proposal】`)

    // 5) 成员向 Root 上报结论：用成员自身 agent 直达。
    const reported = (await callTool(
      mounted.tools,
      'society_message',
      { to: 'root', content: '结论：接口已实现，证据在 docs/api.md', kind: 'notice' },
      memberExec(first.childId),
    )) as { delivered: Array<{ memberId: string }> }
    expect(reported.delivered[0]!.memberId).toBe(E2E_ROOT)
    expect(host.messages[1]!.sender).toBe(memberExec(first.childId).agent)
    expect(host.messages[1]!.targetId).toBe(E2E_ROOT)
    expect(host.inboxOf(E2E_ROOT).map((message) => message.content)).toEqual([
      expect.stringContaining('结论：接口已实现'),
    ])

    // 6) 下线：软下线 + interrupt + drainChildren；已下线成员再发消息被 FORBIDDEN。
    const retired = (await callTool(
      mounted.tools,
      'society_team',
      { action: 'retire', memberId: first.childId, reason: '任务完成' },
      rootExec,
    )) as { phase: string; interrupted: boolean; drained: boolean }
    expect(retired).toMatchObject({ phase: 'retired', interrupted: true, drained: true })
    expect(host.interrupts).toEqual([
      { targetSessionId: first.childId, authority: { kind: 'ancestor', agent: rootExec.agent } },
    ])
    expect(host.drains).toEqual([{ parent: rootExec.agent, childIds: [first.childId] }])

    await expect(
      callTool(mounted.tools, 'society_message', { to: 'root', content: '我还在' }, memberExec(first.childId)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    // 7) 卸载：根服务撤销、工具注销、路由撤销。
    mounted.dispose()
    expect(mounted.provided.agentSociety).toBeUndefined()
    expect(mounted.tools).toEqual([])
    expect(mounted.routes.size).toBe(0)
  })
})
