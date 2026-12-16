import { describe, expect, it } from 'vitest'

import { SocietyError, type BoardPost } from '../src/society/types.ts'
import { createHarness, seedTaskAndRole, type Harness } from './helpers/harness.ts'

const ROOT = 'parent-session'
const TASK = 'task-0001'
const BOARD_PATH = `/data/tasks/${TASK}/board/BOARD.md`
const postPath = (seq: number): string => `/data/tasks/${TASK}/board/posts/${seq}.md`

async function call<T>(h: Harness, name: string, args: unknown, sessionId = ROOT): Promise<T> {
  return (await h.tool(name).execute(args, { agent: { id: sessionId } })) as T
}

async function member(h: Harness, taskId: string, roleId: string): Promise<string> {
  const created = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as { childId: string }
  return created.childId
}

/** 直接从内存盘上读 posts/<seq>.md 围栏里的 JSON（不经过 BoardStore 的读路径）。 */
function readPostMeta(h: Harness, seq: number): Record<string, unknown> {
  const text = h.fs.files.get(postPath(seq))
  if (text === undefined) throw new Error(`盘上没有帖子文件 ${seq}.md`)
  return JSON.parse(text.split('\n')[1] ?? '') as Record<string, unknown>
}

describe('看板存储（BoardStore）', () => {
  it('还没有 BOARD.md：读出初始四栏目，无帖子', async () => {
    const h = createHarness()
    const snapshot = await h.board.read(TASK)

    expect(snapshot.sections.map((section) => section.id)).toEqual(['goal', 'decisions', 'assignments', 'rules'])
    expect(snapshot.sections.map((section) => section.title)).toEqual(['目标', '决策', '分工表', '规则'])
    expect(snapshot.sections.map((section) => section.content)).toEqual(['（待填写）', '（暂无）', '（暂无）', '（暂无）'])
    expect(snapshot.text.startsWith('# 任务看板')).toBe(true)
    expect(snapshot.posts).toEqual([])
    expect(snapshot.latestSeq).toBe(0)
    expect(snapshot.problems).toEqual([])
    expect(h.fs.files.has(BOARD_PATH)).toBe(false)
  })

  it('帖子追加式：序号只增；sinceSeq 只给新帖；坏文件进 problems 但照样占序号', async () => {
    const h = createHarness()
    const first = await h.board.post(TASK, { category: '公告', title: '开工', body: '先看任务说明', authorAgentId: ROOT })
    const second = await h.board.post(TASK, {
      category: '进展',
      title: '接口写完',
      body: 'login.ts 已提交',
      authorAgentId: 't1-coder-1',
      authorRoleId: 'coder',
    })

    expect([first.seq, second.seq]).toEqual([1, 2])
    expect(h.fs.files.has(postPath(1))).toBe(true)
    expect(h.fs.files.has(postPath(2))).toBe(true)

    const all = await h.board.read(TASK)
    expect(all.posts).toEqual([first, second])
    expect(all.latestSeq).toBe(2)

    const incremental = await h.board.read(TASK, 1)
    expect(incremental.posts).toEqual([second])
    expect(incremental.latestSeq).toBe(2)

    // 手工把 1.md 改坏：读的时候报出来，其余帖子照读；下一个帖子仍然用 3，不会顶掉 1。
    h.fs.files.set(postPath(1), '被人手工改坏了')
    const damaged = await h.board.read(TASK)
    expect(damaged.problems).toEqual([{ file: '1.md', reason: expect.any(String) }])
    expect(damaged.posts).toEqual([second])
    expect(damaged.latestSeq).toBe(2)

    const third = await h.board.post(TASK, { category: '提问', title: '问', body: '测试谁写？', authorAgentId: ROOT })
    expect(third.seq).toBe(3)
  })

  it('帖子文件：围栏元数据 + 正文；序号与文件名不一致算坏文件', async () => {
    const h = createHarness()
    const post = await h.board.post(TASK, { category: '决策', title: '用 JWT', body: '第一行\n\n第二行', authorAgentId: ROOT })
    const text = h.fs.files.get(postPath(1))!

    expect(text.startsWith('<!-- dsh-agent-society:post -->')).toBe(true)
    expect(text).toContain('"seq":1')
    expect(text.trimEnd().endsWith('第一行\n\n第二行')).toBe(true)
    expect(await h.board.read(TASK)).toMatchObject({ posts: [post], problems: [] })

    h.fs.files.set(postPath(1), text.replace('"seq":1', '"seq":7'))
    expect((await h.board.read(TASK)).problems).toEqual([{ file: '1.md', reason: expect.stringContaining('不一致') }])
  })

  it('改栏目：内容不变不写盘；改一个栏目不动其它栏目与手工加的栏目', async () => {
    const h = createHarness()
    await seedTaskAndRole(h)
    const first = await h.board.updateSection(TASK, 'goal', '登录接口可用且有测试')
    expect(first.changed).toBe(true)
    expect(h.fs.files.has(BOARD_PATH)).toBe(true)

    const before = h.fs.files.get(BOARD_PATH)
    const again = await h.board.updateSection(TASK, 'goal', '登录接口可用且有测试')
    expect(again.changed).toBe(false)
    expect(h.fs.files.get(BOARD_PATH)).toBe(before)

    // 手工在末尾加一个栏目：下次改栏目时不能把它弄丢。
    h.fs.files.set(BOARD_PATH, `${before!}\n## 临时栏目\n手工内容\n`)
    const updated = await h.board.updateSection(TASK, 'decisions', '用 JWT')
    expect(updated.changed).toBe(true)
    expect(updated.sections.find((section) => section.id === 'goal')!.content).toBe('登录接口可用且有测试')
    expect(updated.sections.find((section) => section.id === 'decisions')!.content).toBe('用 JWT')
    expect(updated.text).toContain('## 临时栏目')
    expect(updated.text).toContain('手工内容')
  })

  it('看板摘要进公共段：改栏目写盘后版本 +1，之后创建的成员拿到新摘要；发帖不动版本', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)

    // 栏目都还是占位：公共段里没有看板摘要这一节。
    const empty = await h.tasks.sharedContext(taskId)
    expect(empty.text).not.toContain('看板摘要')
    expect(empty.contextVersion).toBe(1)

    const updated = await h.board.updateSection(taskId, 'goal', '登录接口可用且有测试')
    expect(updated.changed).toBe(true)
    expect((await h.tasks.read(taskId)).contextVersion).toBe(2)
    const after = await h.tasks.sharedContext(taskId)
    expect(after.contextVersion).toBe(2)
    expect(after.text).toContain('## 看板摘要')
    expect(after.text).toContain('- 目标：登录接口可用且有测试')
    // 没填的栏目不进摘要。
    expect(after.text).not.toContain('（暂无）')

    // 内容没变：不写盘、不 bump，公共段逐字节不变。
    const same = await h.board.updateSection(taskId, 'goal', '登录接口可用且有测试')
    expect(same.changed).toBe(false)
    expect(await h.tasks.sharedContext(taskId)).toEqual(after)

    // 帖子不进公共段，发帖不 bump。
    await h.board.post(taskId, { category: '公告', title: '开工', body: '帖子正文', authorAgentId: ROOT })
    expect((await h.tasks.read(taskId)).contextVersion).toBe(2)
    expect((await h.tasks.sharedContext(taskId)).text).not.toContain('帖子正文')

    // 成员启动 prompt 的公共段带上摘要；返回的 contextVersion 是新版本。
    const created = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as {
      contextVersion: number
    }
    expect(created.contextVersion).toBe(2)
    const prompt = JSON.stringify(h.host.activations[0]!.prompt)
    expect(prompt.slice(0, prompt.indexOf('[个体段]'))).toContain('- 目标：登录接口可用且有测试')
  })

  it('readSections：只读四个固定栏目，不读帖子；没有 BOARD.md 时是占位栏目', async () => {
    const h = createHarness()
    const { taskId } = await seedTaskAndRole(h)
    expect((await h.board.readSections(taskId)).map((section) => section.content)).toEqual([
      '（待填写）',
      '（暂无）',
      '（暂无）',
      '（暂无）',
    ])
    await h.board.updateSection(taskId, 'rules', '不许改别人的文件')
    await h.board.post(taskId, { category: '公告', title: 't', body: 'b', authorAgentId: ROOT })
    const sections = await h.board.readSections(taskId)
    expect(sections.find((section) => section.id === 'rules')!.content).toBe('不许改别人的文件')
    expect(h.fs.reads.filter((path) => path.includes('/posts/'))).toHaveLength(0)
  })

  it('守卫抛错：什么都不写（发帖、改栏目都如此）', async () => {
    const h = createHarness()
    const deny = (): never => {
      throw new SocietyError('FORBIDDEN', '不行')
    }

    await expect(
      h.board.post(TASK, { category: '公告', title: 't', body: 'b', authorAgentId: ROOT }, deny),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(h.board.updateSection(TASK, 'goal', 'x', deny)).rejects.toMatchObject({ code: 'FORBIDDEN' })

    expect(h.fs.files.has(postPath(1))).toBe(false)
    expect(h.fs.files.has(BOARD_PATH)).toBe(false)
    expect((await h.board.read(TASK)).latestSeq).toBe(0)
  })

  it('字段校验：标题压成单行；空标题 / 超长正文被拒', async () => {
    const h = createHarness()
    const post = await h.board.post(TASK, { category: '公告', title: '第一行\n第二行', body: 'b', authorAgentId: ROOT })
    expect(post.title).toBe('第一行 第二行')

    await expect(h.board.post(TASK, { category: '公告', title: '  ', body: 'b', authorAgentId: ROOT })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(
      h.board.post(TASK, { category: '公告', title: 't', body: 'x'.repeat(100_001), authorAgentId: ROOT }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect((await h.board.read(TASK)).latestSeq).toBe(1)
  })
})

describe('看板工具', () => {
  it('board_read：root 与成员都能读；非成员被拒；sinceSeq 必须是非负整数', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const agent = await member(h, taskId, roleId)

    const byRoot = await call<{ taskId: string; sections: unknown[]; posts: BoardPost[]; latestSeq: number }>(
      h,
      'society_board_read',
      { taskId },
    )
    expect(byRoot.taskId).toBe(taskId)
    expect(byRoot.sections).toHaveLength(4)
    expect(byRoot.posts).toEqual([])

    const byMember = await call<{ taskId: string }>(h, 'society_board_read', { taskId }, agent)
    expect(byMember.taskId).toBe(taskId)

    await expect(call(h, 'society_board_read', { taskId }, '路人会话')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(call(h, 'society_board_read', { taskId, sinceSeq: -1 })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(call(h, 'society_board_read', { taskId, sinceSeq: 1.5 })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('board_post：作者从调用会话反查（成员带角色，root 只有会话）；追加式，发后不可改', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const agent = await member(h, taskId, roleId)

    const byMember = await call<BoardPost & { taskId: string; note: string }>(h, 'society_board_post', {
      taskId,
      category: '进展',
      title: '接口写完',
      body: 'login.ts 已提交',
      // 就算模型多传一个 authorAgentId 也不能改变作者。
      authorAgentId: '冒充者',
    }, agent)
    expect(byMember).toMatchObject({
      taskId,
      seq: 1,
      category: '进展',
      title: '接口写完',
      body: 'login.ts 已提交',
      authorAgentId: agent,
      authorRoleId: roleId,
    })
    expect(byMember.note).toContain('不可修改')

    // 落盘的帖子文件也要带角色，不只返回值带：否则 board_read 回读时成员帖的角色就丢了。
    expect(readPostMeta(h, 1)).toMatchObject({ authorAgentId: agent, authorRoleId: roleId })

    const byRoot = await call<BoardPost & { taskId: string }>(h, 'society_board_post', {
      taskId,
      category: '公告',
      title: '收工',
      body: '今天到这里',
    })
    expect(byRoot).toMatchObject({ seq: 2, authorAgentId: ROOT })
    expect(byRoot.authorRoleId).toBeUndefined()

    // root 不是成员：落盘文件里不该出现 authorRoleId 这个键。
    const rootMeta = readPostMeta(h, 2)
    expect(rootMeta.authorAgentId).toBe(ROOT)
    expect(rootMeta.authorRoleId).toBeUndefined()

    // 从盘上回读：成员帖带角色，root 帖没有。
    const reread = await call<{ posts: BoardPost[] }>(h, 'society_board_read', { taskId })
    expect(reread.posts.map((post) => post.authorRoleId)).toEqual([roleId, undefined])

    const snapshot = await call<{ posts: BoardPost[]; latestSeq: number }>(h, 'society_board_read', { taskId, sinceSeq: 1 })
    expect(snapshot.posts.map((post) => post.seq)).toEqual([2])
    expect(snapshot.latestSeq).toBe(2)

    // 没有任何改帖、删帖的工具：只有这两个文件。
    expect([...h.fs.files.keys()].filter((path) => path.includes('/board/posts/')).sort()).toEqual([postPath(1), postPath(2)])
  })

  it('board_post：非任务成员被拒，不落文件', async () => {
    const h = createHarness()
    const { taskId } = await seedTaskAndRole(h)

    await expect(
      call(h, 'society_board_post', { taskId, category: '公告', title: 't', body: 'b' }, '路人会话'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(h.fs.files.has(postPath(1))).toBe(false)
  })

  it('board_update：仅 root；成员被拒且栏目不变；未知栏目 INVALID_INPUT', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const agent = await member(h, taskId, roleId)

    await expect(call(h, 'society_board_update', { taskId, section: 'goal', content: '成员写的' }, agent)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    expect(h.fs.files.has(BOARD_PATH)).toBe(false)

    const updated = await call<{ taskId: string; section: string; changed: boolean; text: string }>(h, 'society_board_update', {
      taskId,
      section: 'goal',
      content: '登录接口可用且有测试',
    })
    expect(updated).toMatchObject({ taskId, section: 'goal', changed: true })
    expect(updated.text).toContain('登录接口可用且有测试')

    await expect(call(h, 'society_board_update', { taskId, section: 'gossip', content: 'x' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(call(h, 'society_board_update', { taskId, section: 'goal', content: 42 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })

    const snapshot = await call<{ sections: Array<{ id: string; content: string }> }>(h, 'society_board_read', { taskId })
    expect(snapshot.sections.find((section) => section.id === 'goal')!.content).toBe('登录接口可用且有测试')
  })

  it('任务关闭后：发帖、改栏目 CONFLICT；读仍可用', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const agent = await member(h, taskId, roleId)
    await call(h, 'society_board_post', { taskId, category: '公告', title: '开工', body: 'b' })
    await h.tool('society_close_task').execute({ taskId }, h.exec)

    await expect(
      call(h, 'society_board_post', { taskId, category: '进展', title: 't', body: 'b' }, agent),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(call(h, 'society_board_update', { taskId, section: 'rules', content: 'x' })).rejects.toMatchObject({
      code: 'CONFLICT',
    })

    const snapshot = await call<{ posts: BoardPost[]; latestSeq: number }>(h, 'society_board_read', { taskId }, agent)
    expect(snapshot.posts).toHaveLength(1)
    expect(snapshot.latestSeq).toBe(1)
    expect(h.fs.files.has(postPath(2))).toBe(false)
  })
})
