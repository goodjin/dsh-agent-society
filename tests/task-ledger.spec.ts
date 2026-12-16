import { describe, expect, it } from 'vitest'

import { createTaskLedger } from '../src/society/task-ledger.ts'
import { SocietyError } from '../src/society/types.ts'
import { gateFirstRead, MemoryFs } from './helpers/memory-fs.ts'

const DIR = '/data'
const TASK_PATH = '/data/tasks/task-1/task.json'
const TEMPLATE_PATH = '/data/tasks/task-1/context-template.md'

function ledger(fs: MemoryFs) {
  return createTaskLedger(DIR, { fs, uuid: () => 'task-1', now: () => 1_700_000_000_000 })
}

describe('TaskLedger', () => {
  it('建任务：落盘 task.json 并建 workspace 目录', async () => {
    const fs = new MemoryFs()
    const task = await ledger(fs).create({ title: '  实现\n登录  ', goal: '  接口可用  ', rootSessionId: 'parent-session' })

    expect(task).toMatchObject({
      id: 'task-1',
      title: '实现 登录',
      goal: '接口可用',
      status: 'open',
      contextVersion: 1,
      workspace: '/data/tasks/task-1/workspace',
    })
    expect(fs.json(TASK_PATH)).toMatchObject({ id: 'task-1', status: 'open' })
    expect(fs.dirs.has('/data/tasks/task-1/workspace')).toBe(true)
  })

  it('读不到的任务抛 NOT_FOUND；路径穿越的任务 ID 被拒', async () => {
    const tasks = ledger(new MemoryFs())
    await expect(tasks.read('task-9')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(tasks.read('../../etc/passwd')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('坏记录：read 抛 CORRUPT_RECORD，list 跳过它', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })
    fs.files.set(TASK_PATH, '{ not json')

    await expect(tasks.read('task-1')).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })
    expect(await tasks.list()).toEqual([])
  })

  it('原子写：rename 失败时旧文件完好、不留临时文件', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })
    const before = fs.files.get(TASK_PATH)

    fs.failRename = () => true
    await expect(tasks.close('task-1')).rejects.toMatchObject({ code: 'IO_ERROR' })

    expect(fs.files.get(TASK_PATH)).toBe(before)
    expect(fs.tempFiles()).toEqual([])
    fs.failRename = undefined
    expect((await tasks.read('task-1')).status).toBe('open')
  })

  it('关闭任务幂等', async () => {
    const tasks = ledger(new MemoryFs())
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })
    expect((await tasks.close('task-1')).status).toBe('closed')
    expect((await tasks.close('task-1')).status).toBe('closed')
  })

  it('上下文模板：内容确有变化才 bump 版本', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })

    expect((await tasks.writeContextTemplate('task-1', '接口契约 v1')).contextVersion).toBe(2)
    expect((await tasks.writeContextTemplate('task-1', '接口契约 v1')).contextVersion).toBe(2)
    expect((await tasks.writeContextTemplate('task-1', '接口契约 v2')).contextVersion).toBe(3)
    expect(await tasks.readContextTemplate('task-1')).toBe('接口契约 v2')
    expect(fs.files.get(TEMPLATE_PATH)).toBe('接口契约 v2')
  })

  it('并发 close 与 writeContextTemplate：读-改-写整段排队，不丢 bump、不把任务改回 open', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })
    // close 读到旧记录后停住；写模板此时才进来。两段读-改-写必须一前一后，不能互相覆盖。
    const gate = gateFirstRead(fs, TASK_PATH)

    const closing = tasks.close('task-1')
    await gate.reached
    const writing = tasks.writeContextTemplate('task-1', '接口契约 v2')
    await new Promise((resolve) => setTimeout(resolve, 0))
    gate.release()

    await closing
    expect((await writing).contextVersion).toBe(2)
    expect(await tasks.read('task-1')).toMatchObject({ status: 'closed', contextVersion: 2 })
    expect(await tasks.readContextTemplate('task-1')).toBe('接口契约 v2')
  })

  it('公共段：同版本两次渲染逐字节一致，第二次不重读模板', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })
    await tasks.writeContextTemplate('task-1', '接口契约：POST /login')

    const first = await tasks.sharedContext('task-1')
    const templateReads = fs.reads.filter((path) => path === TEMPLATE_PATH).length
    const second = await tasks.sharedContext('task-1')

    expect(second.text).toBe(first.text)
    expect(second.contextVersion).toBe(first.contextVersion)
    expect(first.text).toContain('接口契约：POST /login')
    expect(fs.reads.filter((path) => path === TEMPLATE_PATH).length).toBe(templateReads)

    // 模板变了（版本 bump）才重新渲染。
    await tasks.writeContextTemplate('task-1', '接口契约：POST /login（改）')
    const third = await tasks.sharedContext('task-1')
    expect(third.contextVersion).toBe(first.contextVersion + 1)
    expect(third.text).toContain('接口契约：POST /login（改）')
  })

  it('老记录（M2 之前：没有 rootSessionId 与 artifacts）照常读出来', async () => {
    const fs = new MemoryFs()
    fs.files.set(
      TASK_PATH,
      JSON.stringify({
        id: 'task-1',
        title: '老任务',
        goal: 'g',
        status: 'open',
        createdAt: 1,
        contextVersion: 1,
        workspace: '/data/tasks/task-1/workspace',
      }),
    )
    const task = await ledger(fs).read('task-1')
    expect(task.rootSessionId).toBeUndefined()
    expect(task.artifacts).toEqual([])
    // 两个新字段类型不对时算坏记录。
    fs.files.set(TASK_PATH, JSON.stringify({ ...task, artifacts: 'task-1-a1' }))
    await expect(ledger(fs).read('task-1')).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })
  })

  it('建任务必须给 rootSessionId；产物登记排队读-改-写、幂等、拒绝非法 ID', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await expect(
      tasks.create({ title: 'A', goal: 'G' } as unknown as { title: string; goal: string; rootSessionId: string }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    const created = await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })
    expect(created).toMatchObject({ rootSessionId: 'parent-session', artifacts: [] })
    expect(fs.json(TASK_PATH)).toMatchObject({ rootSessionId: 'parent-session', artifacts: [] })

    await tasks.attachArtifact('task-1', 'task-1-a1')
    await tasks.attachArtifact('task-1', 'task-1-a1')
    await tasks.attachArtifact('task-1', 'task-1-a2')
    expect((await tasks.read('task-1')).artifacts).toEqual(['task-1-a1', 'task-1-a2'])
    await expect(tasks.attachArtifact('task-1', '../x')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(tasks.attachArtifact('task-1', 'a/b')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})


describe('TaskLedger · writeContextTemplate（公共上下文模板）', () => {
  it('守卫看到此刻的任务记录；抛错则什么都不写、版本不变', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })

    let seen: unknown
    await expect(
      tasks.writeContextTemplate('task-1', '新内容', (task) => {
        seen = task
        throw new SocietyError('FORBIDDEN', '不行')
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    expect(seen).toMatchObject({ id: 'task-1', status: 'open', contextVersion: 1 })
    expect(fs.files.has(TEMPLATE_PATH)).toBe(false)
    expect(await tasks.readContextTemplate('task-1')).toBeUndefined()
    expect((await tasks.read('task-1')).contextVersion).toBe(1)
  })

  it('守卫通过：内容变了才写盘并 bump 版本；没变不 bump；写空串是清空（也算变化）', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })

    const first = await tasks.writeContextTemplate('task-1', '接口契约：POST /login')
    expect(first.contextVersion).toBe(2)
    expect(await tasks.readContextTemplate('task-1')).toBe('接口契约：POST /login')

    const same = await tasks.writeContextTemplate('task-1', '接口契约：POST /login')
    expect(same.contextVersion).toBe(2)

    const cleared = await tasks.writeContextTemplate('task-1', '')
    expect(cleared.contextVersion).toBe(3)
    expect(await tasks.readContextTemplate('task-1')).toBe('')
    expect((await tasks.read('task-1')).contextVersion).toBe(3)
  })

  it('任务不存在 → NOT_FOUND；content 不是字符串 → INVALID_INPUT', async () => {
    const fs = new MemoryFs()
    const tasks = ledger(fs)
    await tasks.create({ title: 'A', goal: 'G', rootSessionId: 'parent-session' })

    await expect(tasks.writeContextTemplate('task-9', 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      tasks.writeContextTemplate('task-1', 42 as unknown as string),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(fs.files.has(TEMPLATE_PATH)).toBe(false)
  })
})
