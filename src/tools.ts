/**
 * 预设树工具行入口（`@goodjin2/dsh-agent-society/tools`）。
 *
 * inject ['tools', 'agentSociety']：从根服务取六个模块的单实例，注册恰好十七条工具。
 * 只 register 不 provide：工具行是纯副作用。
 */

import Schema from '@deepseek-ai/schemastery'

import { buildSocietyTools, type ToolDefinition } from './society/tools.ts'
import type { AgentSocietyService } from './entry.ts'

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

/** 注册十七条工具；返回联合注销器交给宿主 effect 生命周期。 */
export function apply(ctx: ToolsContext): () => void {
  const definitions = buildSocietyTools({
    tasks: ctx.agentSociety.tasks,
    roles: ctx.agentSociety.roles,
    agents: ctx.agentSociety.agents,
    lifecycle: ctx.agentSociety.lifecycle,
    artifacts: ctx.agentSociety.artifacts,
    board: ctx.agentSociety.board,
    rootGuidance: () => ctx.agentSociety.rootGuidance,
  })
  const disposers = definitions.map((definition) => ctx.tools.register(definition))
  return () => {
    for (const dispose of disposers) {
      ;(dispose as (() => void) | undefined)?.()
    }
  }
}
