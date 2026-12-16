/**
 * 文件系统适配、原子写与 JSON 读取辅助。
 * 原子写的做法照 dsh-router：临时文件写完再 rename 覆盖目标，中途失败清掉临时文件，
 * 目标文件要么是旧内容要么是新内容，不会出现半截文件。
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { SocietyError, type SocietyFs } from './types.ts'

/** node:fs/promises 的适配面。 */
export function nodeFs(): SocietyFs {
  return {
    mkdirp: async (dir) => {
      await mkdir(dir, { recursive: true })
    },
    readFile: (path) => readFile(path, 'utf8'),
    readdir: (dir) => readdir(dir),
    writeFile: (path, content) => writeFile(path, content, 'utf8'),
    rename: (from, to) => rename(from, to),
    remove: (path) => rm(path, { force: true }),
  }
}

export function isEnoent(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === 'ENOENT'
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

let tmpSeq = 0

/** 原子写：临时文件 + rename。失败时清掉临时文件并抛 IO_ERROR。 */
export async function atomicWrite(fs: SocietyFs, target: string, content: string): Promise<void> {
  const tmp = `${target}.tmp-${process.pid}-${++tmpSeq}`
  try {
    await fs.mkdirp(join(target, '..'))
    await fs.writeFile(tmp, content)
    await fs.rename(tmp, target)
  } catch (error) {
    await fs.remove(tmp).catch(() => undefined)
    throw new SocietyError('IO_ERROR', `写入失败: ${target}`, { cause: error })
  }
}

/**
 * 读 JSON 文件。文件不存在返回 undefined（由调用方决定是「空」还是 NOT_FOUND）；
 * 读失败抛 IO_ERROR；内容不是合法 JSON 抛 CORRUPT_RECORD。
 */
export async function readJsonFile(fs: SocietyFs, path: string, what: string): Promise<unknown | undefined> {
  let text: string
  try {
    text = await fs.readFile(path)
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw new SocietyError('IO_ERROR', `读取失败: ${path}`, { cause: error })
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new SocietyError('CORRUPT_RECORD', `${what} 不是合法 JSON: ${path}`, { cause: error })
  }
}

/** 串行写队列：把「读-改-写」整段排队，避免并发调用互相覆盖。 */
export function createWriteQueue(): <T>(job: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = chain.then(job, job)
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

/** 非空字符串校验（去首尾空白）；不是字符串或为空抛 INVALID_INPUT。 */
export function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new SocietyError('INVALID_INPUT', `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '') throw new SocietyError('INVALID_INPUT', `${field} 不能为空`)
  if (trimmed.length > max) throw new SocietyError('INVALID_INPUT', `${field} 超过 ${max} 个字符`)
  return trimmed
}
