/**
 * 预设树 UI 行入口（`@goodjin2/dsh-agent-society/ui`）。
 *
 * inject ['webServer', 'connection', 'agentSociety']：挂四条只读 JSON 路由
 * （/agent-society/{tasks,roles,agents,artifacts}），与工具行共享同一份模块实例。
 */

import Schema from '@deepseek-ai/schemastery'

import { registerSocietyRoutes, type SocietyRouteContext } from './society/routes.ts'
import type { AgentSocietyService } from './entry.ts'

/** 本入口的插件名（诊断显示用；装载行的 name 是带子路径说明符）。 */
export const name = 'agent-society-ui'

export const inject = ['webServer', 'connection', 'agentSociety'] as const

/** 行配置：无。导出空 Config 让形状显式。 */
export const Config = Schema.object({})

type UiContext = SocietyRouteContext & { agentSociety: AgentSocietyService }

export function apply(ctx: UiContext): () => void {
  try {
    registerSocietyRoutes(ctx, {
      tasks: ctx.agentSociety.tasks,
      roles: ctx.agentSociety.roles,
      agents: ctx.agentSociety.agents,
      artifacts: ctx.agentSociety.artifacts,
    })
  } catch (error) {
    // 注册失败（例如宿主 webServer 契约不匹配）要出声，不能静默变成「没有界面数据」。
    console.warn(
      '[dsh-agent-society] UI 路由注册失败:',
      error instanceof Error ? error.message : String(error),
    )
  }
  // 路由经 ctx.effect 注册，卸载由宿主 effect 生命周期负责。
  return () => {}
}
