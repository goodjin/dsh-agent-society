/**
 * BoardStore：任务看板。
 *
 * 落盘布局：
 *   <dataDir>/tasks/<taskId>/board/BOARD.md          权威栏目（只有 root 能改）
 *   <dataDir>/tasks/<taskId>/board/posts/<seq>.md    追加式帖子（序号只增，发后不可改）
 *
 * 序号以 posts/ 目录里的文件名为准：下一个 = 已有最大 + 1。文件读不出来（坏文件）
 * 也照样占着它的序号，不会被后面的帖子顶掉；坏文件进 problems，不拖垮其余帖子。
 *
 * 栏目会进成员启动 prompt 的公共段（看板摘要）：栏目确有变化并写盘之后，把任务的公共上下文版本 +1，
 * 之后创建的成员拿到新的摘要。帖子不进公共段，发帖不动版本。
 * 先写 BOARD.md、再 bump：两步之间崩溃只会让摘要停在旧版，直到下次改栏目；反过来做会留下
 * 「新版本号对应旧摘要」的缓存，更糟。
 *
 * 身份与权限（谁能改栏目、谁能发帖、任务是否开放）不在存储层判断：
 * 调用方通过守卫传入，守卫在写队列内、读完目录之后、写盘之前执行。
 */

import { join } from 'node:path'

import {
  boardSections,
  initialBoardBlocks,
  parseBoardDocument,
  parsePostDocument,
  renderBoardDocument,
  replaceBoardSection,
  serializePostDocument,
  BOARD_SECTION_IDS,
  type BoardBlock,
} from './board-doc.ts'
import { atomicWrite, createWriteQueue, isEnoent, messageOf, nodeFs, requireText } from './fs.ts'
import { isTaskId } from './task-ledger.ts'
import {
  SocietyError,
  type BoardPost,
  type BoardProblem,
  type BoardSectionId,
  type BoardStore,
  type BoardStoreDeps,
} from './types.ts'

const TASKS_DIR = 'tasks'
const BOARD_DIR = 'board'
const BOARD_FILE = 'BOARD.md'
const POSTS_DIR = 'posts'

const CATEGORY_MAX = 64
const TITLE_MAX = 200
const BODY_MAX = 100_000
const AUTHOR_MAX = 160
const ROLE_ID_MAX = 64
const SECTION_MAX = 100_000
const SEQ_MAX = 999_999_999

const POST_FILE_PATTERN = /^([1-9][0-9]{0,8})\.md$/

function requireTaskId(value: unknown): string {
  if (typeof value !== 'string' || !isTaskId(value)) {
    throw new SocietyError('INVALID_INPUT', `非法任务 ID: ${String(value)}`)
  }
  return value
}

function requireSection(value: unknown): BoardSectionId {
  if (typeof value !== 'string' || !BOARD_SECTION_IDS.includes(value as BoardSectionId)) {
    throw new SocietyError('INVALID_INPUT', `未知看板栏目: ${String(value)}（可选 ${BOARD_SECTION_IDS.join(' / ')}）`)
  }
  return value as BoardSectionId
}

export function createBoardStore(deps: BoardStoreDeps): BoardStore {
  const fs = deps.fs ?? nodeFs()
  const now = deps.now ?? (() => Date.now())
  const enqueue = deps.queue ?? createWriteQueue()

  const boardPath = (taskId: string): string => join(deps.dataDir, TASKS_DIR, taskId, BOARD_DIR, BOARD_FILE)
  const postsDir = (taskId: string): string => join(deps.dataDir, TASKS_DIR, taskId, BOARD_DIR, POSTS_DIR)
  const postPath = (taskId: string, seq: number): string => join(postsDir(taskId), `${seq}.md`)

  const readBoard = async (taskId: string): Promise<BoardBlock[]> => {
    try {
      return parseBoardDocument(await fs.readFile(boardPath(taskId)))
    } catch (error) {
      if (isEnoent(error)) return initialBoardBlocks()
      throw new SocietyError('IO_ERROR', `读取失败: ${boardPath(taskId)}`, { cause: error })
    }
  }

  const readPosts = async (
    taskId: string,
  ): Promise<{ posts: BoardPost[]; latestSeq: number; problems: BoardProblem[] }> => {
    let names: string[]
    try {
      names = await fs.readdir(postsDir(taskId))
    } catch (error) {
      if (isEnoent(error)) return { posts: [], latestSeq: 0, problems: [] }
      throw new SocietyError('IO_ERROR', `读取失败: ${postsDir(taskId)}`, { cause: error })
    }
    const posts: BoardPost[] = []
    const problems: BoardProblem[] = []
    let latestSeq = 0
    for (const name of names) {
      const match = POST_FILE_PATTERN.exec(name)
      if (match === null) {
        problems.push({ file: name, reason: '不是帖子文件名（应为 <序号>.md）' })
        continue
      }
      const seq = Number(match[1]!)
      // 文件名占住序号：即使内容读不出来，后面的帖子也不会复用它。
      latestSeq = Math.max(latestSeq, seq)
      try {
        posts.push(parsePostDocument(seq, await fs.readFile(postPath(taskId, seq))))
      } catch (error) {
        problems.push({ file: name, reason: messageOf(error) })
      }
    }
    posts.sort((a, b) => a.seq - b.seq)
    return { posts, latestSeq, problems }
  }

  return {
    async readSections(taskId) {
      const id = requireTaskId(taskId)
      return boardSections(await readBoard(id))
    },

    async read(taskId, sinceSeq) {
      const id = requireTaskId(taskId)
      let since = 0
      if (sinceSeq !== undefined) {
        if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
          throw new SocietyError('INVALID_INPUT', `sinceSeq 必须是非负整数: ${String(sinceSeq)}`)
        }
        since = sinceSeq
      }
      const blocks = await readBoard(id)
      const { posts, latestSeq, problems } = await readPosts(id)
      return {
        sections: boardSections(blocks),
        text: renderBoardDocument(blocks),
        posts: posts.filter((post) => post.seq > since),
        latestSeq,
        problems,
      }
    },

    async updateSection(taskId, section, content, guard) {
      const id = requireTaskId(taskId)
      const sectionId = requireSection(section)
      if (typeof content !== 'string') throw new SocietyError('INVALID_INPUT', 'content 必须是字符串')
      if (content.length > SECTION_MAX) throw new SocietyError('INVALID_INPUT', `content 超过 ${SECTION_MAX} 个字符`)
      const result = await enqueue(async () => {
        const blocks = await readBoard(id)
        await guard?.()
        const next = replaceBoardSection(blocks, sectionId, content)
        if (next.changed) await atomicWrite(fs, boardPath(id), renderBoardDocument(next.blocks))
        return { sections: boardSections(next.blocks), text: renderBoardDocument(next.blocks), changed: next.changed }
      })
      // 写盘之后再 bump（出了看板队列再做：bump 走任务记录自己的写队列）。内容没变不 bump。
      if (result.changed) await deps.ledger?.bumpContextVersion(id)
      return result
    },

    async post(taskId, input, guard) {
      const id = requireTaskId(taskId)
      // 分类与标题压成单行（它们会进围栏和清单，不该带换行）。
      const category = requireText(input.category, 'category', CATEGORY_MAX).replace(/\s+/g, ' ')
      const title = requireText(input.title, 'title', TITLE_MAX).replace(/\s+/g, ' ')
      const body = requireText(input.body, 'body', BODY_MAX)
      const authorAgentId = requireText(input.authorAgentId, 'authorAgentId', AUTHOR_MAX)
      const authorRoleId =
        input.authorRoleId === undefined ? undefined : requireText(input.authorRoleId, 'authorRoleId', ROLE_ID_MAX)
      return enqueue(async () => {
        const { latestSeq } = await readPosts(id)
        await guard?.()
        const seq = latestSeq + 1
        if (seq > SEQ_MAX) throw new SocietyError('CONFLICT', `任务 ${id} 的帖子序号已用尽`)
        const post: BoardPost = {
          seq,
          category,
          title,
          body,
          authorAgentId,
          ...(authorRoleId === undefined ? {} : { authorRoleId }),
          createdAt: now(),
        }
        await atomicWrite(fs, postPath(id, seq), serializePostDocument(post))
        return post
      })
    },
  }
}
