/**
 * 预设树工具行入口（`@goodjin2/dsh-agent-society/tools`）。
 *
 * inject ['tools', 'agentSociety']：从根服务取存储与生命周期的单实例，注册恰好四条统一工具
 * （society_team / society_message / society_workspace / society_role）。
 * 只 register 不 provide：工具行是纯副作用。
 */

import Schema from '@deepseek-ai/schemastery'

import type { AgentSocietyService } from './entry.ts'
import { buildSocietyTools, type ToolDefinition } from './society/tools.ts'

/** 本入口的插件名（诊断显示用；装载行的 name 是带子路径说明符）。 */
export const name = 'agent-society-tools'

export const inject = ['tools', 'agentSociety'] as const

/** 行配置：无。导出空 Config 让形状显式。 */
export const Config = Schema.object({})

interface ToolsContext {
  tools: {
    register(definition: ToolDefinition): unknown
  }
  agentSociety: AgentSocietyService
}

/** 注册四条统一工具；返回联合注销器交给宿主 effect 生命周期。 */
export function apply(ctx: ToolsContext): () => void {
  const definitions = buildSocietyTools({
    workspaces: ctx.agentSociety.workspaces,
    team: ctx.agentSociety.team,
    roles: ctx.agentSociety.roles,
    lifecycle: ctx.agentSociety.lifecycle,
    // 项目根目录兜底（行配置 projectDir）：调用方 agent 上拿不到 cwd 时的默认项目根目录。
    defaultProjectDir: () => ctx.agentSociety.defaultProjectDir,
  })
  const disposers = definitions.map((definition) => ctx.tools.register(definition))
  return () => {
    for (const dispose of disposers) {
      ;(dispose as (() => void) | undefined)?.()
    }
  }
}
