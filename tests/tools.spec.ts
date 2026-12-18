import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { INDIVIDUAL_MARK, SHARED_MARK } from '../src/society/prompt.ts'
import { formatChildId, roleKeyOf, type TeamShardFile } from '../src/society/team-registry.ts'
import { conversationEvents, createHarness, type Harness } from './helpers/harness.ts'

const CODER = { name: '编码员', description: '按规格写代码并自测', promptBody: '按任务说明实现。\n\n写完自测，报告先说结论。' }
const REVIEWER = { name: '评审员', description: '只读评审改动', promptBody: '逐条核对验收条件，给带位置的结论。' }

interface AddResult {
  action: 'add'
  childId: string
  roleId?: string
  roleName: string
  phase: string
  seq: number
  mode: 'spawn' | 'clone'
  contextVersion: number
  carriedContext?: {
    sourceAgentId: string
    completeTurns: number
    carriedTurnSeqs: number[]
    openingIncluded: boolean
    droppedTurns: number
    characters: number
    truncated: boolean
    note: string
  }
  phaseError?: string
}

interface RetireResult {
  action: 'retire'
  memberId: string
  roleName: string
  phase: string
  interrupted: boolean
  drained: boolean
  warnings: string[]
}

interface ListResult {
  action: 'list'
  rootSessionId: string
  workspaceDir: string
  members: Array<{ childId: string; roleName: string; phase: string; seq: number; roleId?: string }>
}

interface MessageResult {
  to: string
  kind: string
  delivered: Array<{ memberId: string; messageId: string }>
  failed: Array<{ memberId: string; code: string; message: string }>
  note: string
}

interface WorkspaceInfoResult {
  action: 'info'
  rootSessionId: string
  projectDir: string
  workspaceDir: string
  contextVersion: number
  activeMembers: number
  sharedContext: string
}

interface UpdateContextResult {
  action: 'update_context'
  rootSessionId: string
  contextVersion: number
  note: string
}

interface RoleCreateResult {
  action: 'create'
  roleId: string
  name: string
  description: string
}

async function addMember(h: Harness, over: Record<string, unknown> = {}, exec?: unknown): Promise<AddResult> {
  const base = over.roleId === undefined ? { action: 'add', role: CODER } : { action: 'add' }
  return (await h.call('society_team', { ...base, ...over }, exec ?? h.rootExec)) as AddResult
}

function promptText(h: Harness, index: number): string {
  return h.host.activations[index]!.prompt[0]!.text
}

function sharedPartOf(text: string): string {
  return text.slice(0, text.indexOf(INDIVIDUAL_MARK))
}

describe('工具清单与 Schema', () => {
  it('恰好四条 society_ 统一工具，参数与输出都是裸 JSON Schema 对象', () => {
    const h = createHarness()
    expect(h.tools.map((tool) => tool.name)).toEqual([
      'society_team',
      'society_message',
      'society_workspace',
      'society_role',
    ])
    for (const tool of h.tools) {
      expect(tool.name.startsWith('society_')).toBe(true)
      expect(tool.description.length).toBeGreaterThan(0)
      expect(tool.parameters).toMatchObject({ type: 'object' })
      expect((tool.parameters as { properties: Record<string, unknown> }).properties).toBeTypeOf('object')
      expect(tool.output.schema).toMatchObject({ type: 'object' })
      expect(() => JSON.stringify(tool.parameters)).not.toThrow()
    }
    // 宿主原生自带 send_message / list_agents：裸名一条都不能注册，否则会被静默遮蔽。
    expect(h.tools.some((tool) => tool.name === 'send_message' || tool.name === 'list_agents')).toBe(false)
  })

  it('render：把返回值渲染成单个 text JSON 块', () => {
    const h = createHarness()
    const value = { action: 'list', roles: [] }
    const blocks = h.tool('society_role').output.render({}, value)
    expect(blocks).toEqual([{ type: 'text', text: JSON.stringify(value, null, 2) }])
  })
})

describe('Root 自动初始化与增员', () => {
  it('Root 首调 society_workspace info 自动初始化 <project>/.agent-society/<rootSessionId>/.meta/', async () => {
    const h = createHarness()
    const info = (await h.call('society_workspace', { action: 'info' })) as WorkspaceInfoResult

    expect(info).toMatchObject({
      action: 'info',
      rootSessionId: h.rootId,
      projectDir: h.projectDir,
      workspaceDir: h.workspaceDir,
      contextVersion: 0,
      activeMembers: 0,
    })
    expect(info.sharedContext).toContain(`工作空间根目录：${h.workspaceDir}`)
    expect(info.sharedContext).toContain('自由讨论')
    expect(info.sharedContext).toContain('Root 裁决')

    // 落盘：.meta/workspace.json 与全局 workspaces-index.json 都在，目录已建。
    expect(h.fs.dirs.has(`${h.workspaceDir}/.meta`)).toBe(true)
    expect(h.fs.json(`${h.metaDir}/workspace.json`)).toMatchObject({
      rootSessionId: h.rootId,
      projectDir: h.projectDir,
      workspaceDir: h.workspaceDir,
      contextVersion: 0,
    })
    expect(h.fs.json('/data/workspaces-index.json')).toMatchObject({
      workspaces: { [h.rootId]: { workspaceDir: h.workspaceDir } },
    })

    // 幂等：再调一次不升版本、不刷新 workspace.json。
    const again = (await h.call('society_workspace', { action: 'info' })) as WorkspaceInfoResult
    expect(again.contextVersion).toBe(0)
  })

  it('内联角色增员：绑定 agent-society-member、cwd=项目根目录、label=角色名·childId、先预留后 active', async () => {
    const h = createHarness()
    const expectedId = formatChildId(h.rootId, roleKeyOf(CODER), 1)
    let atStart: { shard?: TeamShardFile; index?: { members: Record<string, { phase: string }> } } = {}
    h.host.onStart = () => {
      atStart = {
        shard: h.fs.json(`${h.metaDir}/team.json`) as TeamShardFile,
        index: h.fs.json('/data/members-index.json') as { members: Record<string, { phase: string }> },
      }
    }

    const added = await addMember(h, { briefing: '先把接口实现出来' })

    expect(added).toMatchObject({
      action: 'add',
      childId: expectedId,
      roleName: '编码员',
      phase: 'active',
      seq: 1,
      mode: 'spawn',
      contextVersion: 0,
    })
    expect(added.roleId).toBeUndefined()

    const spec = h.host.activations[0]!
    expect(spec).toMatchObject({
      provider: 'spawn',
      delivery: 'parent',
      parent: h.rootExec.agent,
      childId: expectedId,
      cwd: h.projectDir,
      agentPreset: 'agent-society-member',
      label: `编码员·${expectedId}`,
    })

    // 启动那一刻：分片与全局索引里都已有 reserved 行，childId 就是传给宿主的那个。
    expect(atStart.shard?.members[expectedId]).toMatchObject({
      childId: expectedId,
      rootSessionId: h.rootId,
      projectDir: h.projectDir,
      phase: 'reserved',
      seq: 1,
      role: { name: '编码员', description: CODER.description, promptBody: CODER.promptBody },
    })
    expect(atStart.index?.members[expectedId]?.phase).toBe('reserved')
    // 启动之后：两处都是 active。
    expect((await h.team.get(expectedId))?.phase).toBe('active')
    expect((h.fs.json(`${h.metaDir}/team.json`) as TeamShardFile).members[expectedId]?.phase).toBe('active')

    // 启动 prompt：单文本块，公共段在前、个体段在后；含角色职责、交办与工作空间，不含 childId。
    expect(spec.prompt).toHaveLength(1)
    const text = promptText(h, 0)
    expect(text.indexOf(SHARED_MARK)).toBeGreaterThanOrEqual(0)
    expect(text.indexOf(SHARED_MARK)).toBeLessThan(text.indexOf(INDIVIDUAL_MARK))
    expect(text).toContain('# 你的角色：编码员')
    expect(text).toContain(CODER.promptBody)
    expect(text).toContain('## 本次交办\n先把接口实现出来')
    expect(text).toContain(h.workspaceDir)
    expect(text).not.toContain(expectedId)
  })

  it('角色库模板增员：绑定保存内联快照，删模板不影响已有成员继续调用工具', async () => {
    const h = createHarness()
    const created = (await h.call('society_role', {
      action: 'create',
      name: '评审员',
      description: REVIEWER.description,
      promptBody: REVIEWER.promptBody,
    })) as RoleCreateResult
    expect(created).toMatchObject({ action: 'create', name: '评审员', description: REVIEWER.description })

    const first = await addMember(h, { roleId: created.roleId, briefing: '评审接口文档' })
    const second = await addMember(h, { roleId: created.roleId })

    expect(first).toMatchObject({ roleId: created.roleId, roleName: '评审员', phase: 'active', seq: 1 })
    expect(second).toMatchObject({ roleId: created.roleId, roleName: '评审员', phase: 'active', seq: 2 })
    expect(first.childId).toBe(formatChildId(h.rootId, roleKeyOf({ ...REVIEWER, roleId: created.roleId }), 1))
    expect(second.seq).toBe(2)
    expect(promptText(h, 0)).toContain(REVIEWER.promptBody)
    expect(promptText(h, 0)).toContain('## 本次交办\n评审接口文档')

    const binding = await h.team.get(first.childId)
    expect(binding?.role).toEqual({
      roleId: created.roleId,
      name: '评审员',
      description: REVIEWER.description,
      promptBody: REVIEWER.promptBody,
    })

    // 删掉全局模板后：已有成员的角色快照仍在，照样能调工具。
    const removed = (await h.call('society_role', { action: 'delete', roleId: created.roleId })) as {
      action: string
      roleId: string
    }
    expect(removed).toMatchObject({ action: 'delete', roleId: created.roleId })
    await expect(h.roles.read(created.roleId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await h.team.get(first.childId))?.role.name).toBe('评审员')
    const info = (await h.call('society_workspace', { action: 'info' }, h.memberExec(first.childId))) as WorkspaceInfoResult
    expect(info.activeMembers).toBe(2)

    // 角色 list 全员可查；create / delete 仅 Root 可调。
    const listed = (await h.call('society_role', { action: 'list' }, h.memberExec(first.childId))) as {
      roles: Array<{ roleId: string }>
    }
    expect(listed.roles).toEqual([])
    await expect(
      h.call('society_role', { action: 'create', name: 'x', description: 'd', promptBody: 'p' }, h.memberExec(first.childId)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_role', { action: 'delete', roleId: created.roleId }, h.memberExec(first.childId)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('启动失败：只撤销本次预留行，序号不回退；回执 childId 不一致同样撤销', async () => {
    const h = createHarness()
    const roleKey = roleKeyOf(CODER)
    h.host.startError = new Error('宿主拒绝启动')
    await expect(addMember(h)).rejects.toMatchObject({ code: 'HOST_ERROR' })

    expect(await h.team.listByWorkspace(h.rootId)).toEqual([])
    expect((h.fs.json(`${h.metaDir}/team.json`) as TeamShardFile).sequences[roleKey]).toBe(1)
    expect((h.fs.json(`${h.metaDir}/team.json`) as TeamShardFile).members).toEqual({})
    expect((h.fs.json('/data/members-index.json') as { members: Record<string, unknown> }).members).toEqual({})

    // 回执 childId 与预分配不一致：同样按失败撤销预留。
    h.host.startError = undefined
    h.host.echoChildId = () => 'someone-else'
    await expect(addMember(h)).rejects.toMatchObject({ code: 'HOST_ERROR' })
    expect(await h.team.listByWorkspace(h.rootId)).toEqual([])

    // 序号不回退：下一次增员是 3。
    h.host.echoChildId = undefined
    const third = await addMember(h)
    expect(third.seq).toBe(3)
    expect(third.childId).toBe(formatChildId(h.rootId, roleKey, 3))
    expect((await h.team.listByWorkspace(h.rootId)).map((row) => row.childId)).toEqual([third.childId])
  })

  it('参数校验：角色二选一缺失 / 同时给 / 调用方缺失都拒绝，且不启动、不留预留', async () => {
    const h = createHarness()
    const created = (await h.call('society_role', {
      action: 'create',
      name: '编码员',
      description: '写代码',
      promptBody: '按规格实现。',
    })) as RoleCreateResult

    await expect(h.call('society_team', { action: 'add' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      h.call('society_team', { action: 'add', role: CODER, roleId: created.roleId }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      h.call('society_team', { action: 'add', role: CODER }, {}),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      h.call('society_team', { action: 'add', role: CODER, mode: 'fork' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    expect(h.host.activations).toEqual([])
    expect(await h.team.listByWorkspace(h.rootId)).toEqual([])
  })

  it('默认项目目录兜底：agent 上没有 cwd / projectDir 时用行配置 projectDir；都没有则 INVALID_INPUT', async () => {
    const withFallback = createHarness({ defaultProjectDir: '/fallback' })
    const info = (await withFallback.call(
      'society_workspace',
      { action: 'info' },
      { agent: { id: 'session-other', cwd: '' } },
    )) as WorkspaceInfoResult
    expect(info.projectDir).toBe('/fallback')
    expect(info.workspaceDir).toBe(join('/fallback', '.agent-society', 'session-other'))

    const h = createHarness()
    await expect(
      h.call('society_workspace', { action: 'info' }, { agent: { id: 'session-other', cwd: '' } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})

describe('权限边界', () => {
  it('成员不能增员 / 下线 / 改公共上下文 / 建删角色；可以 list 与 info', async () => {
    const h = createHarness()
    const a = await addMember(h)
    const b = await addMember(h, { role: REVIEWER })
    const memberExec = h.memberExec(a.childId)

    await expect(
      h.call('society_team', { action: 'add', role: CODER }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_team', { action: 'retire', memberId: b.childId }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_workspace', { action: 'update_context', content: '成员不能改' }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_role', { action: 'create', name: 'x', description: 'd', promptBody: 'p' }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_role', { action: 'delete', roleId: 'nope' }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    expect(h.host.activations).toHaveLength(2)
    expect(await h.workspaces.readContext(h.rootId)).toBe('')

    const listedByMember = (await h.call('society_team', { action: 'list' }, memberExec)) as ListResult
    const listedByRoot = (await h.call('society_team', { action: 'list' })) as ListResult
    for (const listed of [listedByMember, listedByRoot]) {
      expect(listed.rootSessionId).toBe(h.rootId)
      expect(listed.workspaceDir).toBe(h.workspaceDir)
      expect(listed.members.map((row) => row.childId)).toEqual([a.childId, b.childId])
      expect(listed.members.map((row) => row.phase)).toEqual(['active', 'active'])
    }

    const info = (await h.call('society_workspace', { action: 'info' }, memberExec)) as WorkspaceInfoResult
    expect(info.activeMembers).toBe(2)
  })

  it('list 对 Root 也走懒初始化：首次调用即建目录与名册', async () => {
    const h = createHarness()
    const listed = (await h.call('society_team', { action: 'list' })) as ListResult
    expect(listed).toMatchObject({ rootSessionId: h.rootId, workspaceDir: h.workspaceDir, members: [] })
    expect(h.fs.files.has(`${h.metaDir}/workspace.json`)).toBe(true)
    expect(h.fs.files.has(`${h.metaDir}/team.json`)).toBe(false)
  })
})

describe('society_message · 成员互聊（rootAgent 代转）', () => {
  it('队友 A → 队友 B：经 rootAgent 代转绕过宿主邻接限制，Root 收件箱不受打扰', async () => {
    const h = createHarness()
    const a = await addMember(h)
    const b = await addMember(h, { role: REVIEWER })

    // 假宿主的邻接校验：成员 A 直接给兄弟 B 发消息会被宿主拒绝（证明代转是必要的）。
    await expect(
      h.lifecycle.sendMessage({ sender: h.memberExec(a.childId).agent, targetId: b.childId, content: '直发' }),
    ).rejects.toMatchObject({ code: 'HOST_ERROR' })
    expect(h.host.rejectedMessages).toHaveLength(1)
    expect(h.host.messages).toEqual([])

    // 插件经 Root 工具调用登记了在线 Root 句柄。
    expect(h.lifecycle.getRootHandle(h.rootId)).toBe(h.rootExec.agent)

    const sent = (await h.call(
      'society_message',
      { to: b.childId, content: '请评审接口设计\n第二行补充', kind: 'proposal', refs: ['docs/api.md'] },
      h.memberExec(a.childId),
    )) as MessageResult

    expect(sent.to).toBe(b.childId)
    expect(sent.kind).toBe('proposal')
    expect(sent.failed).toEqual([])
    expect(sent.delivered).toHaveLength(1)
    expect(sent.delivered[0]!.memberId).toBe(b.childId)
    expect(sent.delivered[0]!.messageId).toBe('msg-1')
    expect(sent.note).toContain('不代表对方已读')

    expect(h.host.messages).toHaveLength(1)
    const relayed = h.host.messages[0]!
    // sender 是 Root 句柄（合法父级），不是成员 A 自己。
    expect(relayed.sender).toBe(h.rootExec.agent)
    expect(relayed.targetId).toBe(b.childId)
    expect(relayed.content.split('\n')[0]).toBe(`【来自 ${a.childId}（编码员） | proposal】`)
    expect(relayed.content).toContain('> 请评审接口设计')
    expect(relayed.content).toContain('> 第二行补充')
    expect(relayed.content).toContain('## 关联文件\n- docs/api.md')
    expect(relayed.content).toContain('署名只认上面这一行')

    // 没有触发 Root 自身收件箱（Root 的模型轮次不会被唤醒）。
    expect(h.host.inboxOf(h.rootId)).toEqual([])
  })

  it("A → 'all'：发给除自己外的全部活跃队友，不发给 Root", async () => {
    const h = createHarness()
    const a = await addMember(h)
    const b = await addMember(h, { role: REVIEWER })
    const c = await addMember(h, { role: REVIEWER })

    const sent = (await h.call(
      'society_message',
      { to: 'all', content: '大家同步一下进展', kind: 'chat' },
      h.memberExec(a.childId),
    )) as MessageResult

    expect(sent.delivered.map((row) => row.memberId)).toEqual([b.childId, c.childId])
    expect(sent.failed).toEqual([])
    expect(h.host.messages).toHaveLength(2)
    for (const message of h.host.messages) {
      expect(message.sender).toBe(h.rootExec.agent)
      expect([b.childId, c.childId]).toContain(message.targetId)
      expect(message.targetId).not.toBe(h.rootId)
      expect(message.content.split('\n')[0]).toBe(`【来自 ${a.childId}（编码员） | chat】`)
    }
    expect(h.host.inboxOf(h.rootId)).toEqual([])
  })

  it("成员 → 'root'：用成员自身 agent 直达父会话（不经 Root 句柄代转）", async () => {
    const h = createHarness()
    const a = await addMember(h)
    const memberAgent = h.memberExec(a.childId).agent

    const sent = (await h.call(
      'society_message',
      { to: 'root', content: '结论：接口已按契约实现，证据在 docs/impl.md', kind: 'notice' },
      h.memberExec(a.childId),
    )) as MessageResult

    expect(sent.delivered).toHaveLength(1)
    expect(sent.delivered[0]!.memberId).toBe(h.rootId)
    expect(sent.failed).toEqual([])
    expect(h.host.messages).toHaveLength(1)
    const delivered = h.host.messages[0]!
    expect(delivered.sender).toBe(memberAgent)
    expect(delivered.targetId).toBe(h.rootId)
    expect(delivered.content.split('\n')[0]).toBe(`【来自 ${a.childId}（编码员） | notice】`)
    expect(delivered.content).toContain('> 结论：接口已按契约实现，证据在 docs/impl.md')

    // 争议同样带署名与类别；非法 kind 直接拒绝。
    const dispute = (await h.call(
      'society_message',
      { to: 'root', content: '两套方案有分歧，请裁决', kind: 'dispute' },
      h.memberExec(a.childId),
    )) as MessageResult
    expect(dispute.delivered).toHaveLength(1)
    expect(h.host.messages[1]!.content.split('\n')[0]).toBe(`【来自 ${a.childId}（编码员） | dispute】`)
    await expect(
      h.call('society_message', { to: 'root', content: 'x', kind: 'bogus' }, h.memberExec(a.childId)),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it("Root 发消息：sender 是 Root 本人；发给成员与 'all' 都附一行上下文；Root 不能给 'root' 发", async () => {
    const h = createHarness()
    const a = await addMember(h)
    const b = await addMember(h, { role: REVIEWER })

    const direct = (await h.call(
      'society_message',
      { to: a.childId, content: '请优先把接口做出来', kind: 'ruling' },
    )) as MessageResult
    expect(direct.delivered).toHaveLength(1)
    expect(direct.delivered[0]!.memberId).toBe(a.childId)
    expect(h.host.messages[0]!.sender).toBe(h.rootExec.agent)
    expect(h.host.messages[0]!.targetId).toBe(a.childId)
    const lines = h.host.messages[0]!.content.split('\n')
    expect(lines[0]).toBe('请优先把接口做出来')
    expect(lines.at(-1)).toBe(`[上下文] 工作空间：${h.workspaceDir}；你的角色：编码员——按任务说明实现。`)
    expect(lines.filter((line) => line.startsWith('[上下文]'))).toHaveLength(1)

    const broadcast = (await h.call('society_message', { to: 'all', content: '统一口径：先做接口' })) as MessageResult
    expect(broadcast.delivered.map((row) => row.memberId)).toEqual([a.childId, b.childId])
    expect(h.host.messages).toHaveLength(3)
    expect(h.host.messages[1]!.content).toContain('你的角色：编码员——')
    expect(h.host.messages[2]!.content).toContain('你的角色：评审员——')

    await expect(h.call('society_message', { to: 'root', content: 'x' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(h.call('society_message', { to: 'missing', content: 'x' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    // 不能给自己发消息（成员路径）。
    await expect(
      h.call('society_message', { to: a.childId, content: 'x' }, h.memberExec(a.childId)),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})

describe('society_workspace · 公共上下文版本', () => {
  it('update_context 内容变化才升版本；新成员拿新公共段，老成员启动 prompt 保持原样', async () => {
    const h = createHarness()
    const first = (await h.call('society_workspace', {
      action: 'update_context',
      content: '## 目标\n实现登录接口\n\n## 约束\n只改 src/login',
    })) as UpdateContextResult
    expect(first).toMatchObject({ action: 'update_context', rootSessionId: h.rootId, contextVersion: 1 })
    expect(await h.workspaces.readContext(h.rootId)).toContain('实现登录接口')
    expect(h.fs.files.get(`${h.metaDir}/context.md`)).toContain('实现登录接口')

    const a = await addMember(h, { briefing: '负责实现' })
    expect(a.contextVersion).toBe(1)
    const oldPrompt = promptText(h, 0)
    expect(oldPrompt).toContain('## 公共上下文\n## 目标\n实现登录接口')
    expect(oldPrompt).not.toContain('改用 OAuth2')

    // 相同内容不升版本。
    const same = (await h.call('society_workspace', {
      action: 'update_context',
      content: '## 目标\n实现登录接口\n\n## 约束\n只改 src/login',
    })) as UpdateContextResult
    expect(same.contextVersion).toBe(1)

    // 改内容 → 版本 2；同一版本下两个新成员公共段逐字节一致。
    const second = (await h.call('society_workspace', {
      action: 'update_context',
      content: '## 裁决\n改用 OAuth2；接口先落 docs/api.md',
    })) as UpdateContextResult
    expect(second.contextVersion).toBe(2)

    const b = await addMember(h, { briefing: '负责评审' })
    const c = await addMember(h, { role: REVIEWER })
    expect(b.contextVersion).toBe(2)
    expect(c.contextVersion).toBe(2)

    const bPrompt = promptText(h, 1)
    const cPrompt = promptText(h, 2)
    expect(bPrompt).toContain('改用 OAuth2')
    expect(bPrompt).not.toContain('实现登录接口\n\n## 约束')
    expect(sharedPartOf(bPrompt)).toBe(sharedPartOf(cPrompt))
    expect(sharedPartOf(bPrompt)).not.toBe(sharedPartOf(oldPrompt))

    // 老成员 A 的启动 prompt 是当时拼好的字符串，不被后续更新改写。
    expect(promptText(h, 0)).toBe(oldPrompt)
    expect(promptText(h, 0)).not.toContain('改用 OAuth2')

    // 成员 info 看到最新公共段与活跃人数。
    const info = (await h.call('society_workspace', { action: 'info' }, h.memberExec(a.childId))) as WorkspaceInfoResult
    expect(info.contextVersion).toBe(2)
    expect(info.activeMembers).toBe(3)
    expect(info.sharedContext).toContain('改用 OAuth2')

    // update_context 缺 content / 非字符串：拒绝，不升版本。
    await expect(h.call('society_workspace', { action: 'update_context' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    expect((await h.workspaces.get(h.rootId)).contextVersion).toBe(2)
  })
})

describe('society_team · clone 摘录', () => {
  it('clone：摘录同工作空间源成员的对话进新成员个体段，绑定记下来源', async () => {
    const h = createHarness()
    const source = await addMember(h)
    h.sessionQuery.surfaces.set(
      source.childId,
      conversationEvents([
        { user: '调研登录方案', assistant: '结论：采用 OAuth2，证据在 docs/login.md' },
        { user: '再补风险', assistant: '风险：token 刷新失败需重试' },
      ]),
    )

    const cloned = await addMember(h, {
      role: REVIEWER,
      mode: 'clone',
      sourceMemberId: source.childId,
      briefing: '接续调研，做评审',
    })

    expect(h.sessionQuery.calls).toEqual([source.childId])
    expect(cloned).toMatchObject({
      mode: 'clone',
      roleName: '评审员',
      phase: 'active',
      seq: 1,
      contextVersion: 0,
    })
    expect(cloned.carriedContext).toMatchObject({
      sourceAgentId: source.childId,
      completeTurns: 2,
      carriedTurnSeqs: [1, 2],
      openingIncluded: false,
      droppedTurns: 0,
      truncated: false,
    })
    expect(cloned.carriedContext!.characters).toBeGreaterThan(0)
    expect(cloned.carriedContext!.note).toContain('非等价克隆')

    const binding = await h.team.get(cloned.childId)
    expect(binding?.sourceMemberId).toBe(source.childId)

    const spec = h.host.activations[1]!
    expect(spec).toMatchObject({
      cwd: h.projectDir,
      agentPreset: 'agent-society-member',
      label: `评审员·${cloned.childId}`,
    })
    const text = promptText(h, 1)
    expect(text.indexOf(SHARED_MARK)).toBeLessThan(text.indexOf(INDIVIDUAL_MARK))
    expect(text).toContain(`## 继承的上下文（来自成员 ${source.childId}，非等价克隆）`)
    expect(text).toContain('结论：采用 OAuth2，证据在 docs/login.md')
    expect(text).toContain('调研登录方案')
    expect(text).toContain('## 本次交办\n接续调研，做评审')
    // 摘录在个体段末尾。
    expect(text.endsWith('```')).toBe(true)

    // 源成员下线后仍可作为 clone 来源（允许 active 或 retired，只有 reserved 被拒）。
    await h.call('society_team', { action: 'retire', memberId: source.childId, reason: '交接完成' })
    const fromRetired = await addMember(h, {
      role: CODER,
      mode: 'clone',
      sourceMemberId: source.childId,
      briefing: '接替实现',
    })
    expect(fromRetired.mode).toBe('clone')
    expect(fromRetired.phase).toBe('active')
    expect(h.sessionQuery.calls).toEqual([source.childId, source.childId])
    expect(promptText(h, 2)).toContain(`## 继承的上下文（来自成员 ${source.childId}，非等价克隆）`)
  })

  it('clone 源没有完整回合 / readSurface 失败：拒绝且不留预留行、不启动', async () => {
    const h = createHarness()
    const source = await addMember(h)

    // 没有表面事件 → CONFLICT，未进入预留。
    await expect(
      addMember(h, { mode: 'clone', sourceMemberId: source.childId }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await h.team.listByWorkspace(h.rootId)).toHaveLength(1)
    expect(h.host.activations).toHaveLength(1)

    // readSurface 失败 → HOST_ERROR，同样不留预留。
    h.sessionQuery.error = new Error('会话已不存在')
    await expect(
      addMember(h, { mode: 'clone', sourceMemberId: source.childId }),
    ).rejects.toMatchObject({ code: 'HOST_ERROR' })
    expect(await h.team.listByWorkspace(h.rootId)).toHaveLength(1)
    expect(h.host.activations).toHaveLength(1)

    // 恢复后成功：序号仍从 1 开始（失败没有消耗序号）。
    h.sessionQuery.error = undefined
    h.sessionQuery.surfaces.set(
      source.childId,
      conversationEvents([{ user: '开始', assistant: '完成第一轮' }]),
    )
    const ok = await addMember(h, { role: REVIEWER, mode: 'clone', sourceMemberId: source.childId })
    expect(ok.seq).toBe(1)
    expect(promptText(h, 1)).toContain('完成第一轮')
  })

  it('clone 源校验：reserved 为源拒绝；不存在 NOT_FOUND；跨工作空间 FORBIDDEN', async () => {
    const h = createHarness()
    const reserved = await h.team.reserve({ rootSessionId: h.rootId, projectDir: h.projectDir, role: CODER })
    const other = await h.team.reserve({ rootSessionId: 'session-other', projectDir: '/other', role: CODER })

    await expect(
      addMember(h, { mode: 'clone', sourceMemberId: reserved.childId }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      addMember(h, { mode: 'clone', sourceMemberId: 'missing-member' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      addMember(h, { mode: 'clone', sourceMemberId: other.childId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_team', { action: 'add', role: CODER, mode: 'clone' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    expect(h.sessionQuery.calls).toEqual([])
    expect(h.host.activations).toEqual([])
    expect(await h.team.listByWorkspace(h.rootId)).toHaveLength(1)
  })
})

describe('society_team · retire 下线', () => {
  it('retire：软下线 + interrupt + drainChildren；已下线成员 FORBIDDEN 且收不到广播', async () => {
    const h = createHarness()
    const a = await addMember(h)
    const b = await addMember(h, { role: REVIEWER })
    const c = await addMember(h, { role: REVIEWER })

    const retired = (await h.call('society_team', {
      action: 'retire',
      memberId: a.childId,
      reason: '方向调整',
    })) as RetireResult

    expect(retired).toMatchObject({
      action: 'retire',
      memberId: a.childId,
      roleName: '编码员',
      phase: 'retired',
      interrupted: true,
      drained: true,
      warnings: [],
    })
    expect(h.host.order).toEqual(['interrupt', 'drain'])
    expect(h.host.interrupts).toEqual([
      { targetSessionId: a.childId, authority: { kind: 'ancestor', agent: h.rootExec.agent } },
    ])
    expect(h.host.drains).toEqual([{ parent: h.rootExec.agent, childIds: [a.childId] }])

    const binding = await h.team.get(a.childId)
    expect(binding).toMatchObject({ phase: 'retired', retiredReason: '方向调整' })
    expect(typeof binding?.retiredAt).toBe('number')
    expect((h.fs.json(`${h.metaDir}/team.json`) as TeamShardFile).members[a.childId]?.phase).toBe('retired')

    // 已下线成员：不能发消息（上报 / 定向 / 广播），也不能再调其他团队工具。
    const memberExec = h.memberExec(a.childId)
    await expect(
      h.call('society_message', { to: 'root', content: '还在吗' }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_message', { to: b.childId, content: '还在吗' }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call('society_message', { to: 'all', content: '还在吗' }, memberExec),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(h.call('society_team', { action: 'list' }, memberExec)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(h.call('society_role', { action: 'list' }, memberExec)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(h.host.messages).toEqual([])

    // 不能给已下线成员定向发送。
    await expect(
      h.call('society_message', { to: a.childId, content: '回来' }, h.memberExec(b.childId)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    // 队友 B 广播：只到 C，不到已下线的 A。
    const broadcast = (await h.call(
      'society_message',
      { to: 'all', content: '继续推进' },
      h.memberExec(b.childId),
    )) as MessageResult
    expect(broadcast.delivered.map((row) => row.memberId)).toEqual([c.childId])
    expect(h.host.messages.map((message) => message.targetId)).toEqual([c.childId])

    // Root 广播：只到仍活跃的 B、C。
    const rootBroadcast = (await h.call('society_message', { to: 'all', content: '还剩两位' })) as MessageResult
    expect(rootBroadcast.delivered.map((row) => row.memberId)).toEqual([b.childId, c.childId])
    expect(h.host.inboxOf(a.childId)).toHaveLength(0)
  })

  it('retire 权限与参数：不存在 NOT_FOUND；成员不能下线；别的 Root 不能下线', async () => {
    const h = createHarness()
    const a = await addMember(h)

    await expect(
      h.call('society_team', { action: 'retire', memberId: 'missing' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      h.call('society_team', { action: 'retire', memberId: a.childId }, h.memberExec(a.childId)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      h.call(
        'society_team',
        { action: 'retire', memberId: a.childId },
        { agent: { id: 'session-other-root', cwd: '/other' } },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    expect((await h.team.get(a.childId))?.phase).toBe('active')
    expect(h.host.interrupts).toEqual([])
  })
})
