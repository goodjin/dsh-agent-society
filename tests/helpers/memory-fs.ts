/**
 * 测试用内存文件系统：实现 SocietyFs 窄面，并支持给 rename 注入失败。
 * 存储模块只通过这个窄面碰文件，所以换成内存实现后行为与真实盘一致。
 */

import { dirname } from 'node:path'

import type { SocietyFs } from '../../src/society/types.ts'

function enoent(path: string): Error & { code: string } {
  return Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: 'ENOENT' })
}

export class MemoryFs implements SocietyFs {
  readonly files = new Map<string, string>()
  readonly dirs = new Set<string>()
  /** 每次 readFile 记一笔，测试用它断言「第二次渲染没有重读模板」。 */
  readonly reads: string[] = []
  /** 返回 true 时 rename 抛错（模拟落盘中途失败）。 */
  failRename: ((from: string, to: string) => boolean) | undefined

  async mkdirp(dir: string): Promise<void> {
    let current = dir
    while (current !== '' && current !== '/') {
      this.dirs.add(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  async readFile(path: string): Promise<string> {
    this.reads.push(path)
    const text = this.files.get(path)
    if (text === undefined) throw enoent(path)
    return text
  }

  async readdir(dir: string): Promise<string[]> {
    const prefix = dir.endsWith('/') ? dir : `${dir}/`
    const names = new Set<string>()
    for (const path of [...this.files.keys(), ...this.dirs]) {
      if (!path.startsWith(prefix)) continue
      const rest = path.slice(prefix.length)
      const name = rest.split('/')[0]
      if (name !== undefined && name !== '') names.add(name)
    }
    if (names.size === 0 && !this.dirs.has(dir)) throw enoent(dir)
    return [...names].sort()
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content)
  }

  async rename(from: string, to: string): Promise<void> {
    if (this.failRename?.(from, to) === true) throw new Error(`EIO: simulated rename failure, '${from}' -> '${to}'`)
    const content = this.files.get(from)
    if (content === undefined) throw enoent(from)
    this.files.delete(from)
    this.files.set(to, content)
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path)
  }

  /** 读取并解析 JSON 文件；文件不存在返回 undefined。 */
  json(path: string): unknown {
    const text = this.files.get(path)
    return text === undefined ? undefined : (JSON.parse(text) as unknown)
  }

  /** 当前残留的临时文件（原子写失败时不应有）。 */
  tempFiles(): string[] {
    return [...this.files.keys()].filter((path) => path.includes('.tmp-'))
  }
}

/**
 * 给某条路径的「第一次读」装一道闸：读完之后停住，等 release() 放行。
 * 用来把并发调用摆成确定的先后（例如「A 读完旧记录后停住，B 完整跑完，再放行 A」）。
 */
export function gateFirstRead(fs: MemoryFs, target: string): { reached: Promise<void>; release: () => void } {
  const original = fs.readFile.bind(fs)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let markReached!: () => void
  const reached = new Promise<void>((resolve) => {
    markReached = resolve
  })
  let armed = true
  fs.readFile = async (path: string): Promise<string> => {
    try {
      return await original(path)
    } finally {
      if (armed && path === target) {
        armed = false
        markReached()
        await gate
      }
    }
  }
  return { reached, release }
}
