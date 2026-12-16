/**
 * 看板文档格式（纯函数，不碰文件系统）。
 *
 * BOARD.md：固定四个栏目（目标 / 决策 / 分工表 / 规则），每个栏目一个二级标题。
 *
 *   # 任务看板
 *
 *   ## 目标
 *   <内容>
 *
 *   ## 决策
 *   <内容>
 *
 * 栏目内容里不要用二级标题（`##`）：二级标题行会被当成另一个栏目的开头。
 * 手工加的其它栏目原样保留，下次改栏目时不会丢。
 *
 * 帖子 posts/<seq>.md：顶部是围栏元数据（单行 JSON），围栏之后是正文。
 *
 *   <!-- dsh-agent-society:post -->
 *   {"seq":1,"category":"决策","title":"…","authorAgentId":"…","authorRoleId":"…","createdAt":1797406465431}
 *   <!-- /dsh-agent-society:post -->
 *   <正文>
 *
 * 围栏里的 JSON 是单行（JSON.stringify 会把换行转义），正文从结束标记的下一行开始。
 */

import { SocietyError, type BoardPost, type BoardSection, type BoardSectionId } from './types.ts'

export const BOARD_TITLE = '# 任务看板'

/** 四个固定栏目，按 BOARD.md 里的顺序。 */
export const BOARD_SECTIONS: ReadonlyArray<{ id: BoardSectionId; title: string; empty: string }> = [
  { id: 'goal', title: '目标', empty: '（待填写）' },
  { id: 'decisions', title: '决策', empty: '（暂无）' },
  { id: 'assignments', title: '分工表', empty: '（暂无）' },
  { id: 'rules', title: '规则', empty: '（暂无）' },
]

export const BOARD_SECTION_IDS: ReadonlyArray<BoardSectionId> = BOARD_SECTIONS.map((section) => section.id)

/** BOARD.md 里的一个栏目块（标题 + 内容），按文件里的顺序。 */
export interface BoardBlock {
  title: string
  content: string
}

function definitionOf(id: BoardSectionId): { id: BoardSectionId; title: string; empty: string } {
  const found = BOARD_SECTIONS.find((section) => section.id === id)
  if (found === undefined) throw new SocietyError('INVALID_INPUT', `未知看板栏目: ${String(id)}`)
  return found
}

/** 初始模板：四个栏目，内容都是占位。 */
export function initialBoardBlocks(): BoardBlock[] {
  return BOARD_SECTIONS.map((section) => ({ title: section.title, content: section.empty }))
}

/** 解析 BOARD.md：按二级标题切块，标题行之前的内容（一级标题等）不保留。 */
export function parseBoardDocument(text: string): BoardBlock[] {
  const blocks: Array<{ title: string; lines: string[] }> = []
  let current: { title: string; lines: string[] } | undefined
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('## ')) {
      current = { title: line.slice(3).trim(), lines: [] }
      blocks.push(current)
      continue
    }
    current?.lines.push(line)
  }
  return blocks.map((block) => ({ title: block.title, content: block.lines.join('\n').trim() }))
}

export function renderBoardDocument(blocks: BoardBlock[]): string {
  const parts = [BOARD_TITLE]
  for (const block of blocks) {
    const known = BOARD_SECTIONS.find((section) => section.title === block.title)
    const content = block.content.trim() === '' ? (known?.empty ?? '') : block.content.trim()
    parts.push(`## ${block.title}`, content)
  }
  return `${parts.join('\n\n')}\n`
}

/** 四个固定栏目的当前内容（文件里缺某个栏目时内容为空串）。 */
export function boardSections(blocks: BoardBlock[]): BoardSection[] {
  return BOARD_SECTIONS.map((section) => {
    const block = blocks.find((candidate) => candidate.title === section.title)
    return { id: section.id, title: section.title, content: block?.content ?? '' }
  })
}

/** 把某个栏目换成新内容；文件里没有这个栏目就追加到末尾。内容相同返回 changed=false。 */
export function replaceBoardSection(
  blocks: BoardBlock[],
  id: BoardSectionId,
  content: string,
): { blocks: BoardBlock[]; changed: boolean } {
  const definition = definitionOf(id)
  const next = content.trim()
  const index = blocks.findIndex((block) => block.title === definition.title)
  if (index < 0) return { blocks: [...blocks, { title: definition.title, content: next }], changed: true }
  if (blocks[index]!.content === next) return { blocks, changed: false }
  const updated = blocks.map((block, position) => (position === index ? { title: definition.title, content: next } : block))
  return { blocks: updated, changed: true }
}

export const POST_FENCE_START = '<!-- dsh-agent-society:post -->'
export const POST_FENCE_END = '<!-- /dsh-agent-society:post -->'

function corrupt(fileBase: string, reason: string): SocietyError {
  return new SocietyError('CORRUPT_RECORD', `帖子文件 ${fileBase}.md 无效：${reason}`)
}

/** 序列化帖子文件内容。 */
export function serializePostDocument(post: BoardPost): string {
  const meta = JSON.stringify({
    seq: post.seq,
    category: post.category,
    title: post.title,
    authorAgentId: post.authorAgentId,
    ...(post.authorRoleId === undefined ? {} : { authorRoleId: post.authorRoleId }),
    createdAt: post.createdAt,
  })
  return `${POST_FENCE_START}\n${meta}\n${POST_FENCE_END}\n${post.body.replace(/\n+$/, '')}\n`
}

/** 解析帖子文件内容；格式不对抛 CORRUPT_RECORD。fileSeq 是文件名里的序号，必须与围栏里的一致。 */
export function parsePostDocument(fileSeq: number, text: string): BoardPost {
  const fileBase = String(fileSeq)
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (lines[0] !== POST_FENCE_START) throw corrupt(fileBase, '文件必须以帖子围栏开头')
  const end = lines.findIndex((line, index) => index > 0 && line === POST_FENCE_END)
  if (end < 0) throw corrupt(fileBase, '帖子围栏缺结束标记')
  let parsed: unknown
  try {
    parsed = JSON.parse(lines.slice(1, end).join('\n'))
  } catch (error) {
    throw corrupt(fileBase, `帖子围栏不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  const record = parsed as Record<string, unknown> | null
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw corrupt(fileBase, '帖子围栏必须是对象')
  const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
  if (record.seq !== fileSeq) throw corrupt(fileBase, `帖子围栏 seq（${String(record.seq)}）与文件名不一致`)
  if (!isText(record.category)) throw corrupt(fileBase, '帖子围栏缺 category')
  if (!isText(record.title)) throw corrupt(fileBase, '帖子围栏缺 title')
  if (!isText(record.authorAgentId)) throw corrupt(fileBase, '帖子围栏缺 authorAgentId')
  if (record.authorRoleId !== undefined && !isText(record.authorRoleId)) throw corrupt(fileBase, '帖子围栏 authorRoleId 不是字符串')
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) throw corrupt(fileBase, '帖子围栏 createdAt 不是数字')
  const post: BoardPost = {
    seq: fileSeq,
    category: record.category,
    title: record.title,
    body: lines.slice(end + 1).join('\n').replace(/\n+$/, ''),
    authorAgentId: record.authorAgentId,
    createdAt: record.createdAt,
  }
  if (typeof record.authorRoleId === 'string') post.authorRoleId = record.authorRoleId
  return post
}
