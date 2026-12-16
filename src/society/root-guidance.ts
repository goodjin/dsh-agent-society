/**
 * root 导演指引：调 society_create_task 的会话成为任务 root，指引随该工具的返回值注入一次。
 *
 * 来源分两层（照 dsh-router 的手册三纪律）：
 *  - 内置默认 ROOT_GUIDANCE：本文件是唯一内置来源，仓库根的 root-preset.md 收录同一份正文；
 *  - <dataDir>/root-preset.md 可覆盖：缺失时种入内置默认、已存在永不覆盖、读失败或内容为空用内置默认。
 *
 * 只在建任务那一刻注入（工具返回值一次性）：不进成员会话的任何一段，不新增注入通道。
 * 正文是纯静态字符串，几 KB 以内——它是工具结果的一部分，太长浪费上下文。
 */

import { join } from 'node:path'

import type { SocietyFs } from './types.ts'

/** 指引文件名（<dataDir> 根下）。 */
export const ROOT_PRESET_FILE = 'root-preset.md'

/** 注入时放在指引前面的身份句：告诉调用会话它现在是这个任务的 root。 */
export const ROOT_ROLE_LINE = '你是本任务的任务总管（root / 导演）。'

/** 内置默认指引正文（root-preset.md 收录同一份；测试断言两者一致）。 */
export const ROOT_GUIDANCE = [
  '## 组队：三种方式怎么选',
  '用 society_create_agent 起成员，它的 mode 决定组队方式：',
  '- spawn（默认）：全新会话，成员只知道本任务的公共上下文和 briefing 里的一次性交办。任务讲得清楚就用它；交办要写全：目标、约束、验收条件、材料在哪。',
  '- fork：成员继承你当前会话的上下文，沿用你的预设，不能另选预设。你已经聊了很多背景时用它；关键结论仍要写进 briefing。',
  '- clone：成员带上本任务另一位成员最近的对话摘录，不是等价克隆，看不到工具调用与工具输出。接手别人做到一半的活时用它。',
  '',
  '## 公共上下文',
  '- 规则、契约这类所有成员都要知道的事写进任务上下文模板（society_update_task_context），不要在每条 briefing 里重复；已启动的成员不会自动收到新内容。',
  '- 目标、已定的决策、分工、规则写进看板栏目（society_board_update，只有你能改），它们会进之后创建的每个成员的启动提示词。',
  '',
  '## 沟通',
  '- 对成员追加要求或答复：society_send_message。你不是成员，不能用 society_message_member。',
  '- 成员之间点对点直发只表示「进了对方收件箱」，不代表已读或已处理；要留痕、让全任务都看得到的事（公告、决策、提问、进展）发看板 society_board_post。',
  '',
  '## 收口（你负责）',
  '- 成员有产出时，让它用 society_submit_artifact 登记；评审用 society_review_artifact，不要批准自己提交的版本；定稿用 society_finalize_artifact，只由你做。',
  '- 成员报告先看结论与证据；没验证的部分如实转达用户，不替用户验收、不替用户拍板。',
  '- 任务做完用 society_close_task 关闭，关闭后只读。',
].join('\n')

/** 拼成注入 create_task 返回值的整段指引。 */
export function renderRootGuidance(guidance: string = ROOT_GUIDANCE): string {
  return `${ROOT_ROLE_LINE}\n${guidance.trim()}\n`
}

/** 种入用的文件内容：内置指引正文本身（用户可改）。 */
export function defaultRootPresetFile(): string {
  return `${ROOT_GUIDANCE}\n`
}

/**
 * 读 <dataDir>/root-preset.md：没有就种入内置默认；有就读用户的那一份，永不覆盖。
 * 读失败或内容为空时用内置默认（种入失败也只退回内置默认，不挡装载）。
 */
export async function loadRootGuidance(fs: SocietyFs, dataDir: string): Promise<string> {
  const path = join(dataDir, ROOT_PRESET_FILE)
  try {
    const existing = await fs.readFile(path)
    const trimmed = existing.trim()
    return trimmed === '' ? ROOT_GUIDANCE : existing
  } catch (error) {
    if ((error as { code?: unknown } | null | undefined)?.code !== 'ENOENT') return ROOT_GUIDANCE
  }
  try {
    await fs.mkdirp(dataDir)
    await fs.writeFile(path, defaultRootPresetFile())
  } catch {
    // 种不进去不影响使用：本次与之后都退回内置默认。
  }
  return ROOT_GUIDANCE
}
