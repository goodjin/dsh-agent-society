/**
 * 角色文档格式：一个角色一个 md 文件，顶部是围栏元数据，围栏之后是职责正文。
 *
 *   <!-- dsh-agent-society:role -->
 *   {"id":"coder-1a2b3c","name":"编码员","description":"按规格写代码并自测"}
 *   <!-- /dsh-agent-society:role -->
 *   <职责正文……>
 *
 * 围栏里的 JSON 是单行（JSON.stringify 会把换行转义），正文从结束标记的下一行开始。
 */

import { createHash } from 'node:crypto'

import { SocietyError, type RoleTemplate } from './types.ts'

export const ROLE_FENCE_START = '<!-- dsh-agent-society:role -->'
export const ROLE_FENCE_END = '<!-- /dsh-agent-society:role -->'

interface Line {
  text: string
  start: number
}

function linesOf(text: string): Line[] {
  const lines: Line[] = []
  let start = 0
  for (const raw of text.split('\n')) {
    lines.push({ text: raw.endsWith('\r') ? raw.slice(0, -1) : raw, start })
    start += raw.length + 1
  }
  return lines
}

function invalid(fileBase: string, reason: string): SocietyError {
  return new SocietyError('INVALID_INPUT', `角色文件 ${fileBase}.md 无效：${reason}`)
}

/**
 * 由名称派生角色 ID：可读片段 + 名称 sha256 的前 6 位。
 * 可读片段只留字母数字、连字符、下划线，天然是安全的文件名。
 */
export function deriveRoleId(name: string): string {
  let slug = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\-_\s]/gu, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 32)
    .replace(/-+$/, '')
  if (slug === '') slug = 'role'
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 6)
  return `${slug}-${hash}`
}

/** 序列化角色文件内容。 */
export function serializeRoleDocument(role: RoleTemplate): string {
  const meta = JSON.stringify({ id: role.id, name: role.name, description: role.description })
  const body = role.promptBody.replace(/\n+$/, '')
  return `${ROLE_FENCE_START}\n${meta}\n${ROLE_FENCE_END}\n${body}\n`
}

/** 解析角色文件内容；格式不对抛 INVALID_INPUT。fileBase 是去掉扩展名的文件名。 */
export function parseRoleDocument(fileBase: string, text: string): RoleTemplate {
  const lines = linesOf(text)
  if (lines[0]?.text !== ROLE_FENCE_START) throw invalid(fileBase, '文件必须以角色围栏开头')
  const end = lines.findIndex((line, index) => index > 0 && line.text === ROLE_FENCE_END)
  if (end < 0) throw invalid(fileBase, '角色围栏缺结束标记')
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(lines[1]!.start, lines[end]!.start))
  } catch (error) {
    throw invalid(fileBase, `角色围栏不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  const record = parsed as { id?: unknown; name?: unknown; description?: unknown } | null
  if (record === null || typeof record !== 'object') throw invalid(fileBase, '角色围栏必须是对象')
  if (record.id !== fileBase) throw invalid(fileBase, `角色围栏 id（${String(record.id)}）与文件名不一致`)
  if (typeof record.name !== 'string' || record.name.trim() === '') throw invalid(fileBase, '角色围栏缺 name')
  if (typeof record.description !== 'string') throw invalid(fileBase, '角色围栏缺 description')
  const body = end + 1 < lines.length ? text.slice(lines[end + 1]!.start) : ''
  return { id: fileBase, name: record.name, description: record.description, promptBody: body.replace(/\n+$/, '') }
}
