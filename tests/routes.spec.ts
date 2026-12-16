import type { IncomingMessage, ServerResponse } from 'node:http'

import { describe, expect, it } from 'vitest'

import {
  registerSocietyRoutes,
  SOCIETY_AGENTS_PATH,
  SOCIETY_ARTIFACTS_PATH,
  SOCIETY_ROLES_PATH,
  SOCIETY_TASKS_PATH,
  type SocietyRouteContext,
} from '../src/society/routes.ts'
import { createHarness, seedTaskAndRole, type Harness } from './helpers/harness.ts'

type Handler = (request: IncomingMessage, response: ServerResponse, peer?: unknown) => void | Promise<void>

interface FakeResponse {
  status: number
  headers: Record<string, unknown>
  body: string
}

function mount(h: Harness, options: { rejection?: number; withPeer?: boolean } = {}) {
  const routes = new Map<string, Handler>()
  let admitCalls = 0
  const ctx: SocietyRouteContext = {
    effect(factory) {
      return factory()
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    connection: {
      admit() {
        admitCalls += 1
        return options.rejection === undefined ? { peer: { id: 'peer' } } : { rejection: options.rejection }
      },
    },
  }
  registerSocietyRoutes(ctx, { tasks: h.tasks, roles: h.roles, agents: h.agents, artifacts: h.artifacts })

  const request = async (url: string, init: { method?: string; peer?: unknown } = {}): Promise<FakeResponse> => {
    // 路由按路径注册（不含查询串）；请求的 url 带查询串，由 handler 自己解析。
    const handler = routes.get(url.split('?')[0]!)
    if (handler === undefined) throw new Error(`路由未注册: ${url}`)
    const captured: FakeResponse = { status: 0, headers: {}, body: '' }
    const response = {
      writeHead(status: number, headers?: Record<string, unknown>) {
        captured.status = status
        captured.headers = headers ?? {}
        return response
      },
      end(body?: string) {
        captured.body = body ?? ''
        return response
      },
    }
    const req = { method: init.method ?? 'GET', url } as unknown as IncomingMessage
    await handler(req, response as unknown as ServerResponse, init.peer)
    return captured
  }

  return { routes, request, admitCalls: () => admitCalls }
}

describe('UIHost 路由', () => {
  it('挂四条 exact 路由', () => {
    const { routes } = mount(createHarness())
    expect([...routes.keys()].sort()).toEqual(
      [SOCIETY_AGENTS_PATH, SOCIETY_ARTIFACTS_PATH, SOCIETY_ROLES_PATH, SOCIETY_TASKS_PATH].sort(),
    )
  })

  it('缺 webServer 或 connection 时不挂、不抛', () => {
    const h = createHarness()
    const deps = { tasks: h.tasks, roles: h.roles, agents: h.agents, artifacts: h.artifacts }
    expect(() => registerSocietyRoutes({ effect: (f) => f() }, deps)).not.toThrow()
    expect(() =>
      registerSocietyRoutes({ effect: (f) => f(), webServer: { register: () => undefined } }, deps),
    ).not.toThrow()
  })

  it('GET tasks / roles / agents：200 + JSON + no-store', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    await h.agents.reserve({ taskId, roleId })
    const { request } = mount(h)

    const tasks = await request(SOCIETY_TASKS_PATH)
    expect(tasks.status).toBe(200)
    expect(tasks.headers['content-type']).toBe('application/json')
    expect(tasks.headers['cache-control']).toBe('no-store')
    expect(tasks.headers['content-length']).toBe(Buffer.byteLength(tasks.body))
    expect(JSON.parse(tasks.body).tasks).toEqual([expect.objectContaining({ id: taskId, status: 'open' })])

    const roles = await request(SOCIETY_ROLES_PATH)
    expect(JSON.parse(roles.body)).toEqual({
      roles: [{ roleId, name: '编码员', description: '按规格写代码并自测' }],
      problems: [],
    })

    const agents = await request(SOCIETY_AGENTS_PATH)
    expect(JSON.parse(agents.body).agents).toHaveLength(1)
  })

  it('GET agents?taskId=：只给该任务的成员；任务不存在 404', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const other = await h.tasks.create({ title: '另一个任务', goal: 'g', rootSessionId: 'parent-session' })
    await h.agents.reserve({ taskId, roleId })
    await h.agents.reserve({ taskId: other.id, roleId })
    const { request } = mount(h)

    const scoped = await request(`${SOCIETY_AGENTS_PATH}?taskId=${taskId}`)
    expect(JSON.parse(scoped.body).agents.map((row: { taskId: string }) => row.taskId)).toEqual([taskId])

    const missing = await request(`${SOCIETY_AGENTS_PATH}?taskId=task-9999`)
    expect(missing.status).toBe(404)
    expect(JSON.parse(missing.body)).toEqual({ error: { code: 'NOT_FOUND', message: expect.any(String) } })
  })

  it('GET artifacts：带 taskId 给该任务的产物（含版本链）与坏文件；不带则给全量', async () => {
    const h = createHarness()
    const { taskId } = await seedTaskAndRole(h)
    const other = await h.tasks.create({ title: '另一个任务', goal: 'g', rootSessionId: 'parent-session' })
    const submitted = (await h.artifacts.submit({
      taskId,
      name: '登录接口设计',
      category: 'design',
      changeSummary: '初稿',
      contentPath: 'workspace/design.md',
      agentId: 'child-1',
    })) as { artifact: { id: string } }
    await h.artifacts.submit({
      taskId: other.id,
      name: '接口实现',
      category: 'code',
      changeSummary: '初稿',
      contentPath: 'workspace/impl.md',
      agentId: 'child-2',
    })
    h.fs.files.set(`/data/tasks/${taskId}/artifacts/${taskId}-a7.json`, '{ not json')
    const { request } = mount(h)

    const scoped = await request(`${SOCIETY_ARTIFACTS_PATH}?taskId=${taskId}`)
    expect(scoped.status).toBe(200)
    const scopedBody = JSON.parse(scoped.body)
    expect(scopedBody.artifacts).toEqual([
      expect.objectContaining({
        artifactId: submitted.artifact.id,
        taskId,
        status: 'draft',
        currentVersion: 1,
        versions: [expect.objectContaining({ version: 1, status: 'draft', createdByAgentId: 'child-1' })],
      }),
    ])
    expect(scopedBody.problems).toEqual([{ file: `${taskId}-a7.json`, reason: expect.any(String) }])

    const all = JSON.parse((await request(SOCIETY_ARTIFACTS_PATH)).body)
    expect(all.artifacts.map((row: { taskId: string }) => row.taskId)).toEqual([taskId, other.id])

    const missing = await request(`${SOCIETY_ARTIFACTS_PATH}?taskId=task-9999`)
    expect(missing.status).toBe(404)
    expect(JSON.parse(missing.body).error.code).toBe('NOT_FOUND')
  })

  it('roles 路由把读不出来的角色文件如实列出', async () => {
    const h = createHarness()
    await seedTaskAndRole(h)
    h.fs.files.set('/data/roles/broken.md', '没有围栏')
    const { request } = mount(h)

    const roles = await request(SOCIETY_ROLES_PATH)
    expect(JSON.parse(roles.body).problems).toEqual([{ file: 'broken.md', reason: expect.any(String) }])
  })

  it('非 GET：405 且不碰存储', async () => {
    const h = createHarness()
    await seedTaskAndRole(h)
    const readsBefore = h.fs.reads.length
    const { request } = mount(h)

    const response = await request(SOCIETY_TASKS_PATH, { method: 'POST' })
    expect(response.status).toBe(405)
    expect(response.headers.allow).toBe('GET')
    expect(JSON.parse(response.body).error.code).toBe('METHOD_NOT_ALLOWED')
    expect(h.fs.reads.length).toBe(readsBefore)
  })

  it('准入拒绝：401/403，零存储 IO', async () => {
    const h = createHarness()
    await seedTaskAndRole(h)
    const readsBefore = h.fs.reads.length
    const { request, admitCalls } = mount(h, { rejection: 401 })

    const response = await request(SOCIETY_TASKS_PATH)
    expect(response).toMatchObject({ status: 401, body: 'unauthorized' })
    expect(admitCalls()).toBe(1)
    expect(h.fs.reads.length).toBe(readsBefore)

    const forbidden = mount(h, { rejection: 403 })
    expect((await forbidden.request(SOCIETY_TASKS_PATH)).body).toBe('forbidden')
  })

  it('宿主给出可信 peer 时直接放行，不再问 connection', async () => {
    const h = createHarness()
    const { request, admitCalls } = mount(h)
    const response = await request(SOCIETY_TASKS_PATH, { peer: { id: 'trusted' } })
    expect(response.status).toBe(200)
    expect(admitCalls()).toBe(0)
  })

  it('存储错误：5xx 只给通用文案，不泄露路径', async () => {
    const h = createHarness()
    h.fs.files.set(h.indexPath, '{ not json')
    const { request } = mount(h)

    const response = await request(SOCIETY_AGENTS_PATH)
    expect(response.status).toBe(500)
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'CORRUPT_RECORD', message: 'internal error' } })
    expect(response.body).not.toContain('/data')
  })
})
