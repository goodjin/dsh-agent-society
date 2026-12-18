/**
 * UIHost：三条只读 JSON 路由，供界面与排查用。
 *
 *   GET /agent-society/workspaces              → { workspaces: [...] }
 *   GET /agent-society/team?rootSessionId=<id> → { members: [...] }（不带过滤参数列全部工作空间的成员）
 *   GET /agent-society/roles                   → { roles: [...], problems: [...] }
 *
 * 每条请求先过登录准入，再校验方法，最后才进存储（拒绝的请求零 IO）；
 * 失败一律 `{error:{code,message}}`，不伪装成 200 或空列表。
 * 路由纯只读：不写盘、不做任何状态变更；成员与工作空间的变更只走四条 society_* 工具。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { SocietyError, type RoleStore, type TeamRegistry, type WorkspaceStore } from './types.ts'

export const SOCIETY_WORKSPACES_PATH = '/agent-society/workspaces'
export const SOCIETY_TEAM_PATH = '/agent-society/team'
export const SOCIETY_ROLES_PATH = '/agent-society/roles'

export interface SocietyRouteContext {
  effect(factory: () => unknown, label?: string): unknown
  webServer?: {
    register(route: {
      kind: 'exact'
      path: string
      handler(request: IncomingMessage, response: ServerResponse, peer?: unknown): void | Promise<void>
    }): unknown
  }
  connection?: {
    admit(request: IncomingMessage): { rejection: number } | { peer: unknown }
  }
}

export interface SocietyRouteDeps {
  workspaces: WorkspaceStore
  team: TeamRegistry
  roles: RoleStore
}

/** 错误码 → HTTP 状态：输入错 400、权限不够 403、不存在 404、冲突 409，其余（含存储损坏）500。 */
function errorStatus(error: unknown): number {
  if (error instanceof SocietyError) {
    switch (error.code) {
      case 'INVALID_INPUT':
        return 400
      case 'NOT_FOUND':
        return 404
      case 'CONFLICT':
        return 409
      case 'FORBIDDEN':
        return 403
      default:
        return 500
    }
  }
  return 500
}

function errorCodeOf(error: unknown, status: number): string {
  if (error instanceof SocietyError) return error.code
  return status === 405 ? 'METHOD_NOT_ALLOWED' : 'INTERNAL_ERROR'
}

/** JSON 应答：no-store + 显式长度。 */
function respondJson(response: ServerResponse, status: number, body: string, allow?: string): void {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...(allow === undefined ? {} : { allow }),
  })
  response.end(body)
}

/**
 * 挂 exact 路由。webServer/connection 缺席时不挂（不挡装载）。
 */
export function registerSocietyRoutes(ctx: SocietyRouteContext, deps: SocietyRouteDeps): void {
  if (ctx.webServer === undefined || ctx.connection === undefined) return

  const handle = (path: string, logic: (request: IncomingMessage) => Promise<string>): void => {
    ctx.effect(() => {
      return ctx.webServer?.register({
        kind: 'exact',
        path,
        async handler(request, response, peer?: unknown) {
          // 1) 登录准入。宿主经第三参给出可信 peer（已鉴权）时直接采用；
          //    没有第三参时回退到 connection.admit。
          const admission = peer !== undefined ? { peer } : ctx.connection?.admit(request)
          if (admission !== undefined && 'rejection' in admission) {
            response.writeHead(admission.rejection)
            response.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
          // 2) 方法校验：只读路由，非 GET 一律 405。
          if (request.method !== 'GET') {
            respondJson(
              response,
              405,
              JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed（允许 GET）' } }),
              'GET',
            )
            return
          }
          // 3) 逻辑（存储 IO 在准入之后）。
          try {
            respondJson(response, 200, await logic(request))
          } catch (error) {
            const status = errorStatus(error)
            // 5xx 的原始 message 可能带绝对路径，对外只给通用文案；4xx 的 message 受控可给。
            const message = status >= 500 ? 'internal error' : error instanceof Error ? error.message : String(error)
            respondJson(response, status, JSON.stringify({ error: { code: errorCodeOf(error, status), message } }))
          }
        },
      })
    }, `dsh-agent-society: GET ${path}`)
  }

  handle(SOCIETY_WORKSPACES_PATH, async () => JSON.stringify({ workspaces: await deps.workspaces.list() }))

  handle(SOCIETY_TEAM_PATH, async (request) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const rootSessionId = url.searchParams.get('rootSessionId')
    if (rootSessionId !== null && rootSessionId.trim() !== '') {
      // 带过滤参数：只列该工作空间的成员（含 reserved / active / retired）。
      return JSON.stringify({ members: await deps.team.listByWorkspace(rootSessionId.trim()) })
    }
    return JSON.stringify({ members: await deps.team.listAll() })
  })

  handle(SOCIETY_ROLES_PATH, async () => {
    const [roles, problems] = await Promise.all([deps.roles.list(), deps.roles.problems()])
    return JSON.stringify({
      roles: roles.map((role) => ({ roleId: role.id, name: role.name, description: role.description })),
      // 读不出来的角色文件如实列出：没有这个入口，坏文件会静默变成「角色不存在」。
      problems,
    })
  })
}
