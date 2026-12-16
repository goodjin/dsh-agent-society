/**
 * RoleStore：角色模板存储。
 *
 * 落盘布局：<dataDir>/roles/<roleId>.md
 *  - 无缓存即建即用：每次读都从盘上读，不在内存里留角色内容；
 *  - 名称全局唯一：重名抛 CONFLICT（不静默产生两个同名角色）；
 *  - 原子写；删除按 roleId 或名称定位，只删那一个文件；
 *  - 坏文件不拖垮其余角色，但会记进 problems() 并警告一次。
 */

import { join } from 'node:path'

import { atomicWrite, createWriteQueue, isEnoent, messageOf, nodeFs, requireText } from './fs.ts'
import { deriveRoleId, parseRoleDocument, serializeRoleDocument } from './role-doc.ts'
import { SocietyError, type RoleProblem, type RoleStore, type RoleStoreDeps, type RoleTemplate } from './types.ts'

export const ROLE_EXT = '.md'

const NAME_MAX = 64
const DESCRIPTION_MAX = 500
const PROMPT_MAX = 100_000
const KEY_MAX = 128

/** 角色名：非空、不含控制字符（换行也不允许）。 */
export function validateRoleName(value: unknown): string {
  const name = requireText(value, 'name', NAME_MAX)
  if (/[\u0000-\u001f]/.test(name)) throw new SocietyError('INVALID_INPUT', 'name 不能含控制字符')
  return name
}

function uniqueId(taken: Set<string>, base: string): string {
  if (!taken.has(base)) return base
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

export function createRoleStore(dataDir: string, deps: RoleStoreDeps = {}): RoleStore {
  const fs = deps.fs ?? nodeFs()
  const rolesDir = join(dataDir, 'roles')
  const rolePath = (id: string): string => join(rolesDir, `${id}${ROLE_EXT}`)
  const enqueue = deps.queue ?? createWriteQueue()
  const warned = new Set<string>()
  let lastProblems: RoleProblem[] = []

  const readAll = async (): Promise<RoleTemplate[]> => {
    let names: string[]
    try {
      names = await fs.readdir(rolesDir)
    } catch (error) {
      if (isEnoent(error)) {
        lastProblems = []
        return []
      }
      throw new SocietyError('IO_ERROR', `读取失败: ${rolesDir}`, { cause: error })
    }
    const files: RoleTemplate[] = []
    const problems: RoleProblem[] = []
    for (const filename of names) {
      if (!filename.endsWith(ROLE_EXT)) continue
      const base = filename.slice(0, -ROLE_EXT.length)
      if (base === '') continue
      try {
        files.push(parseRoleDocument(base, await fs.readFile(join(rolesDir, filename))))
      } catch (error) {
        if (isEnoent(error)) continue
        problems.push({ file: filename, reason: messageOf(error) })
        if (!warned.has(filename)) {
          warned.add(filename)
          console.warn(`[dsh-agent-society] 跳过读不出来的角色 ${filename}: ${messageOf(error)}`)
        }
      }
    }
    lastProblems = problems
    return files
  }

  const find = (files: RoleTemplate[], key: string): RoleTemplate | undefined =>
    files.find((file) => file.id === key) ?? files.find((file) => file.name === key)

  return {
    async create(input) {
      const name = validateRoleName(input.name)
      const description = requireText(input.description, 'description', DESCRIPTION_MAX)
      const promptBody = requireText(input.promptBody, 'promptBody', PROMPT_MAX)
      return enqueue(async () => {
        const files = await readAll()
        if (files.some((file) => file.name === name)) {
          throw new SocietyError('CONFLICT', `角色名称已存在: ${name}`)
        }
        const taken = new Set([...files.map((file) => file.id), ...lastProblems.map((problem) => problem.file.slice(0, -ROLE_EXT.length))])
        const id = uniqueId(taken, deriveRoleId(name))
        const role: RoleTemplate = { id, name, description, promptBody }
        await atomicWrite(fs, rolePath(id), serializeRoleDocument(role))
        return role
      })
    },

    async read(key) {
      const wanted = requireText(key, 'roleId', KEY_MAX)
      const found = find(await readAll(), wanted)
      if (found === undefined) throw new SocietyError('NOT_FOUND', `角色不存在: ${wanted}`)
      return found
    },

    async list() {
      const files = await readAll()
      files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
      return files
    },

    async remove(key, guard) {
      const wanted = requireText(key, 'roleId', KEY_MAX)
      return enqueue(async () => {
        const target = find(await readAll(), wanted)
        if (target === undefined) return false
        // 守卫在队列内、删文件之前跑：它看到的是最新状态，抛错则角色原样保留。
        await guard?.(target)
        await fs.remove(rolePath(target.id))
        return true
      })
    },

    async problems() {
      await readAll()
      return [...lastProblems]
    },
  }
}
