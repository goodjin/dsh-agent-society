import { describe, expect, it } from 'vitest'

import { deriveRoleId, parseRoleDocument, ROLE_FENCE_END, ROLE_FENCE_START } from '../src/society/role-doc.ts'
import { createRoleStore } from '../src/society/role-store.ts'
import { SocietyError } from '../src/society/types.ts'
import { MemoryFs } from './helpers/memory-fs.ts'

const DIR = '/data'

function store(fs: MemoryFs) {
  return createRoleStore(DIR, { fs })
}

describe('RoleStore', () => {
  it('即建即用：新建后按 ID 和按名称都能读到，新建一个存储实例也能读到', async () => {
    const fs = new MemoryFs()
    const created = await store(fs).create({
      name: '编码员',
      description: '按规格写代码并自测',
      promptBody: '按任务说明实现。\n\n写完自测。',
    })

    expect(created.id).toBe(deriveRoleId('编码员'))
    const byId = await store(fs).read(created.id)
    const byName = await store(fs).read('编码员')
    expect(byId).toEqual(created)
    expect(byName).toEqual(created)
    expect(byId.promptBody).toBe('按任务说明实现。\n\n写完自测。')
  })

  it('落盘是带围栏的 md 文件，围栏 id 与文件名一致', async () => {
    const fs = new MemoryFs()
    const role = await store(fs).create({ name: '评审员', description: '只读评审', promptBody: '逐条核对。' })
    const text = fs.files.get(`/data/roles/${role.id}.md`) ?? ''

    expect(text.startsWith(`${ROLE_FENCE_START}\n`)).toBe(true)
    expect(text).toContain(ROLE_FENCE_END)
    expect(parseRoleDocument(role.id, text)).toEqual(role)
  })

  it('重名报错，不产生第二个同名角色', async () => {
    const fs = new MemoryFs()
    const roles = store(fs)
    await roles.create({ name: '编码员', description: 'a', promptBody: 'a' })

    await expect(roles.create({ name: '编码员', description: 'b', promptBody: 'b' })).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect(await roles.list()).toHaveLength(1)
    expect(fs.files.size).toBe(1)
  })

  it('名字不合法（空、含换行）被拒', async () => {
    const roles = store(new MemoryFs())
    await expect(roles.create({ name: '  ', description: 'a', promptBody: 'a' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(roles.create({ name: '编\n码', description: 'a', promptBody: 'a' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('删除：按 ID 或名称删一个文件；不存在返回 false', async () => {
    const fs = new MemoryFs()
    const roles = store(fs)
    const a = await roles.create({ name: '甲', description: 'a', promptBody: 'a' })
    const b = await roles.create({ name: '乙', description: 'b', promptBody: 'b' })

    expect(await roles.remove('甲')).toBe(true)
    expect(await roles.remove(a.id)).toBe(false)
    expect(await roles.remove(b.id)).toBe(true)
    expect(await roles.list()).toEqual([])
    expect(await roles.problems()).toEqual([])
  })

  it('remove 的守卫在写队列内、删文件之前执行：抛错则角色原样保留', async () => {
    const fs = new MemoryFs()
    const roles = store(fs)
    const role = await roles.create({ name: '编码员', description: 'a', promptBody: 'a' })
    const seen: string[] = []

    await expect(
      roles.remove(role.id, (target) => {
        seen.push(target.id)
        throw new SocietyError('CONFLICT', '仍在用')
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    expect(seen).toEqual([role.id])
    expect(await roles.list()).toEqual([role])
    // 角色不存在时守卫不会被调用。
    expect(await roles.remove('查无此人', () => Promise.reject(new Error('不该被调用')))).toBe(false)
  })

  it('坏文件不拖垮其余角色，但记进 problems', async () => {
    const fs = new MemoryFs()
    const roles = store(fs)
    const good = await roles.create({ name: '编码员', description: 'a', promptBody: 'a' })
    fs.files.set('/data/roles/broken-1.md', '没有围栏的文件')
    fs.files.set('/data/roles/broken-2.md', `${ROLE_FENCE_START}\n{"id":"other"}\n${ROLE_FENCE_END}\n正文`)

    expect((await roles.list()).map((role) => role.id)).toEqual([good.id])
    expect((await roles.problems()).map((problem) => problem.file).sort()).toEqual(['broken-1.md', 'broken-2.md'])
    await expect(roles.read('broken-1')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('新建时避开坏文件占着的文件名', async () => {
    const fs = new MemoryFs()
    const roles = store(fs)
    const taken = deriveRoleId('编码员')
    fs.files.set(`/data/roles/${taken}.md`, '坏文件')

    const created = await roles.create({ name: '编码员', description: 'a', promptBody: 'a' })
    expect(created.id).toBe(`${taken}-2`)
  })

  it('读不存在的角色抛 NOT_FOUND', async () => {
    await expect(store(new MemoryFs()).read('查无此人')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('deriveRoleId', () => {
  it('只含字母数字连字符下划线，是安全的文件名', () => {
    for (const name of ['编码员', 'Code Reviewer', '../../etc/passwd', 'a/b\\c', '..', '  ', 'C++ 专家']) {
      expect(deriveRoleId(name)).toMatch(/^[\p{L}\p{N}_-]+$/u)
    }
  })

  it('同名同 ID，不同名不同 ID', () => {
    expect(deriveRoleId('编码员')).toBe(deriveRoleId('编码员'))
    expect(deriveRoleId('编码员')).not.toBe(deriveRoleId('编码员 '))
    expect(deriveRoleId('a b')).not.toBe(deriveRoleId('a/b'))
  })
})
