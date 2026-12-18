import type { IncomingMessage, ServerResponse } from 'node:http'

import { describe, expect, it } from 'vitest'

import {
  registerSocietyRoutes,
  SOCIETY_ROLES_PATH,
  SOCIETY_TEAM_PATH,
  SOCIETY_WORKSPACES_PATH,
  type SocietyRouteContext,
} from '../src/society/routes.ts'
import { createHarness, type Harness } from './helpers/harness.ts'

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
  registerSocietyRoutes(ctx, { workspaces: h.workspaces, team: h.team, roles: h.roles })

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

describe('只读 UI 路由', () => {
  it('挂三条 exact 路由：workspaces / team / roles', () => {
    const { routes } = mount(createHarness())
    expect([...routes.keys()].sort()).toEqual(
      [SOCIETY_WORKSPACES_PATH, SOCIETY_TEAM_PATH, SOCIETY_ROLES_PATH].sort(),
    )
    expect([...routes.keys()]).toEqual(['/agent-society/workspaces', '/agent-society/team', '/agent-society/roles'])
  })

  it('缺 webServer 或 connection 时不挂、不抛', () => {
    const h = createHarness()
    const deps = { workspaces: h.workspaces, team: h.team, roles: h.roles }
    expect(() => registerSocietyRoutes({ effect: (factory) => factory() }, deps)).not.toThrow()
    expect(() =>
      registerSocietyRoutes({ effect: (factory) => factory(), webServer: { register: () => undefined } }, deps),
    ).not.toThrow()
  })

  it('GET workspaces：列出已登记工作空间（含路径与版本），200 + JSON + no-store', async () => {
    const h = createHarness()
    const { request } = mount(h)

    const empty = await request(SOCIETY_WORKSPACES_PATH)
    expect(empty.status).toBe(200)
    expect(JSON.parse(empty.body)).toEqual({ workspaces: [] })

    await h.workspaces.ensure(h.rootId, h.projectDir)
    await h.workspaces.updateContext(h.rootId, '公共背景 v1')

    const response = await request(SOCIETY_WORKSPACES_PATH)
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('application/json')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['content-length']).toBe(Buffer.byteLength(response.body))
    expect(JSON.parse(response.body).workspaces).toEqual([
      expect.objectContaining({
        rootSessionId: h.rootId,
        projectDir: h.projectDir,
        workspaceDir: h.workspaceDir,
        contextVersion: 1,
      }),
    ])
  })

  it('GET team：不带过滤列全部工作空间；带 rootSessionId 只列该工作空间；未知 id 空数组', async () => {
    const h = createHarness()
    await h.workspaces.ensure(h.rootId, h.projectDir)
    await h.workspaces.ensure('session-other', '/other')
    const role = { name: '编码员', description: '写代码', promptBody: '按规格实现。' }
    const mine = await h.team.reserve({ rootSessionId: h.rootId, projectDir: h.projectDir, role })
    const theirs = await h.team.reserve({ rootSessionId: 'session-other', projectDir: '/other', role })

    const { request } = mount(h)
    const all = await request(SOCIETY_TEAM_PATH)
    expect(all.status).toBe(200)
    expect(JSON.parse(all.body).members.map((row: { childId: string }) => row.childId)).toEqual([
      mine.childId,
      theirs.childId,
    ])

    const scoped = await request(`${SOCIETY_TEAM_PATH}?rootSessionId=${h.rootId}`)
    expect(JSON.parse(scoped.body)).toEqual({
      members: [expect.objectContaining({ childId: mine.childId, rootSessionId: h.rootId, phase: 'reserved' })],
    })

    const missing = await request(`${SOCIETY_TEAM_PATH}?rootSessionId=session-nope`)
    expect(missing.status).toBe(200)
    expect(JSON.parse(missing.body)).toEqual({ members: [] })
  })

  it('GET roles：返回角色清单（不含职责正文）与读不出来的坏文件', async () => {
    const h = createHarness()
    await h.roles.create({ name: '评审员', description: '只读评审', promptBody: '逐条核对验收条件。' })
    h.fs.files.set('/data/roles/broken.md', '没有围栏')
    const { request } = mount(h)

    const response = await request(SOCIETY_ROLES_PATH)
    expect(response.status).toBe(200)
    const body = JSON.parse(response.body) as {
      roles: Array<Record<string, unknown>>
      problems: Array<{ file: string; reason: string }>
    }
    expect(body.roles).toEqual([
      { roleId: expect.any(String), name: '评审员', description: '只读评审' },
    ])
    expect(body.roles[0]).not.toHaveProperty('promptBody')
    expect(body.problems).toEqual([{ file: 'broken.md', reason: expect.any(String) }])
  })

  it('非 GET：405 + allow GET，且不碰存储', async () => {
    const h = createHarness()
    const readsBefore = h.fs.reads.length
    const { request } = mount(h)

    const response = await request(SOCIETY_WORKSPACES_PATH, { method: 'POST' })
    expect(response.status).toBe(405)
    expect(response.headers.allow).toBe('GET')
    expect(JSON.parse(response.body).error.code).toBe('METHOD_NOT_ALLOWED')
    expect(h.fs.reads.length).toBe(readsBefore)
  })

  it('准入拒绝：401 / 403，零存储 IO', async () => {
    const h = createHarness()
    await h.workspaces.ensure(h.rootId, h.projectDir)
    const readsBefore = h.fs.reads.length
    const denied = mount(h, { rejection: 401 })

    const response = await denied.request(SOCIETY_WORKSPACES_PATH)
    expect(response).toMatchObject({ status: 401, body: 'unauthorized' })
    expect(denied.admitCalls()).toBe(1)
    expect(h.fs.reads.length).toBe(readsBefore)

    const forbidden = mount(h, { rejection: 403 })
    expect((await forbidden.request(SOCIETY_WORKSPACES_PATH)).body).toBe('forbidden')
    expect(h.fs.reads.length).toBe(readsBefore)
  })

  it('宿主给出可信 peer 时直接放行，不再问 connection', async () => {
    const h = createHarness()
    const { request, admitCalls } = mount(h)
    const response = await request(SOCIETY_WORKSPACES_PATH, { peer: { id: 'trusted' } })
    expect(response.status).toBe(200)
    expect(admitCalls()).toBe(0)
  })

  it('存储错误：5xx 只给通用文案，不泄露路径', async () => {
    const h = createHarness()
    h.fs.files.set('/data/workspaces-index.json', '{ not json')
    const { request } = mount(h)

    const response = await request(SOCIETY_WORKSPACES_PATH)
    expect(response.status).toBe(500)
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'CORRUPT_RECORD', message: 'internal error' } })
    expect(response.body).not.toContain('/data')
  })
})
