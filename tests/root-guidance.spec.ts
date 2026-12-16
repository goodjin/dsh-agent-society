/**
 * root 导演指引注入：只在 society_create_task 的返回值里出现一次。
 * 覆盖：返回值含指引关键句、成员 create_agent 的返回不含、dataDir 覆盖文件生效、
 * 已存在永不覆盖、读失败与空文件退回内置默认、仓库 root-preset.md 与内置正文一致。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { apply as applyEntry, type AgentSocietyService } from '../src/entry.ts'
import { apply as applyTools } from '../src/tools.ts'
import type { ToolDefinition } from '../src/society/tools.ts'
import {
  defaultRootPresetFile,
  loadRootGuidance,
  ROOT_GUIDANCE,
  ROOT_PRESET_FILE,
  ROOT_ROLE_LINE,
  renderRootGuidance,
} from '../src/society/root-guidance.ts'
import { createHarness, seedTaskAndRole } from './helpers/harness.ts'
import { MemoryFs } from './helpers/memory-fs.ts'

const KEY_SENTENCES = ['任务总管', 'society_create_agent', 'society_board_post', 'society_finalize_artifact', 'society_close_task']

describe('内置指引', () => {
  it('几 KB 以内；root-preset.md 收录的正文与 ROOT_GUIDANCE 逐字一致', () => {
    expect(Buffer.byteLength(renderRootGuidance(), 'utf8')).toBeLessThan(4_000)
    const shipped = readFileSync(join(process.cwd(), ROOT_PRESET_FILE), 'utf8')
    expect(shipped).toContain(ROOT_GUIDANCE)
    expect(shipped).toContain('---')
    expect(shipped.split('---\n')[1]).toContain(defaultRootPresetFile())
  })
})

describe('society_create_task 返回值注入', () => {
  it('返回值与 render 输出都带身份句与指引关键句', async () => {
    const h = createHarness()
    const tool = h.tool('society_create_task')
    const value = (await tool.execute({ title: '实现登录接口', goal: '可用' }, h.exec)) as { rootGuidance: string }
    expect(value.rootGuidance.startsWith(ROOT_ROLE_LINE)).toBe(true)
    for (const sentence of KEY_SENTENCES) expect(value.rootGuidance).toContain(sentence)
    const rendered = tool.output.render({ title: 'x', goal: 'y' }, value)
    expect(JSON.stringify(rendered)).toContain('任务总管')
    expect(tool.output.schema).toMatchObject({ properties: { rootGuidance: { type: 'string' } } })
  })

  it('成员 create_agent 的返回不含导演指引；成员启动 prompt 也不含', async () => {
    const h = createHarness()
    const { taskId, roleId } = await seedTaskAndRole(h)
    const created = (await h.tool('society_create_agent').execute({ taskId, roleId }, h.exec)) as Record<string, unknown>
    expect(JSON.stringify(created)).not.toContain('任务总管')
    expect(JSON.stringify(created)).not.toContain(ROOT_ROLE_LINE)
    expect(h.host.activations[0]!.prompt).not.toContain('任务总管')
    expect(h.tool('society_create_agent').output.schema).not.toHaveProperty('properties.rootGuidance')
  })
})

describe('loadRootGuidance：dataDir 覆盖', () => {
  it('缺失：种入内置默认并返回它；再读一次拿到种下的文件', async () => {
    const fs = new MemoryFs()
    const first = await loadRootGuidance(fs, '/data')
    expect(first.trim()).toBe(ROOT_GUIDANCE)
    expect(fs.files.get(`/data/${ROOT_PRESET_FILE}`)).toBe(defaultRootPresetFile())
    expect((await loadRootGuidance(fs, '/data')).trim()).toBe(ROOT_GUIDANCE)
  })

  it('已存在：用用户的那一份，永不覆盖', async () => {
    const fs = new MemoryFs()
    await fs.writeFile(`/data/${ROOT_PRESET_FILE}`, '我的自定义指引\n')
    expect(await loadRootGuidance(fs, '/data')).toBe('我的自定义指引\n')
    expect(fs.files.get(`/data/${ROOT_PRESET_FILE}`)).toBe('我的自定义指引\n')
  })

  it('内容为空或读失败：退回内置默认', async () => {
    const fs = new MemoryFs()
    await fs.writeFile(`/data/${ROOT_PRESET_FILE}`, '  \n')
    expect(await loadRootGuidance(fs, '/data')).toBe(ROOT_GUIDANCE)

    const broken = new MemoryFs()
    broken.readFile = async () => {
      throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' })
    }
    expect(await loadRootGuidance(broken, '/data')).toBe(ROOT_GUIDANCE)
  })
})

describe('根服务行：指引随 dataDir 的 root-preset.md 生效', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function boot(dataDir: string): { service: AgentSocietyService; registered: ToolDefinition[] } {
    const provided: Record<string, unknown> = {}
    const ctx = {
      provide(name: string, value: unknown) {
        provided[name] = value
        return () => undefined
      },
      inject: () => ({ dispose() {} }),
    }
    Object.defineProperty(ctx, Symbol.for('cordis.root'), { value: ctx })
    applyEntry(ctx, { dataDir })
    const service = provided.agentSociety as AgentSocietyService
    const registered: ToolDefinition[] = []
    applyTools({ tools: { register: (definition) => (registered.push(definition), () => undefined) }, agentSociety: service })
    return { service, registered }
  }

  it('数据目录里没有文件：种入内置默认，create_task 返回内置指引', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'society-guidance-'))
    tempDirs.push(dataDir)
    const { registered } = boot(dataDir)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const created = (await registered.find((tool) => tool.name === 'society_create_task')!.execute(
      { title: 't', goal: 'g' },
      { agent: { id: 'root-session' } },
    )) as { rootGuidance: string }
    expect(created.rootGuidance).toContain(ROOT_GUIDANCE)
    expect(readFileSync(join(dataDir, ROOT_PRESET_FILE), 'utf8')).toBe(defaultRootPresetFile())
  })

  it('数据目录里有自定义文件：create_task 返回自定义内容', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'society-guidance-'))
    tempDirs.push(dataDir)
    writeFileSync(join(dataDir, ROOT_PRESET_FILE), '自定义：先写看板再组队。\n')
    const { registered } = boot(dataDir)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const created = (await registered.find((tool) => tool.name === 'society_create_task')!.execute(
      { title: 't', goal: 'g' },
      { agent: { id: 'root-session' } },
    )) as { rootGuidance: string }
    expect(created.rootGuidance).toContain('自定义：先写看板再组队。')
    expect(created.rootGuidance).toContain(ROOT_ROLE_LINE)
    // 已存在永不覆盖。
    expect(readFileSync(join(dataDir, ROOT_PRESET_FILE), 'utf8')).toBe('自定义：先写看板再组队。\n')
  })

  it('读取路径是个目录（读失败）：用内置指引且不抛', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'society-guidance-'))
    tempDirs.push(dataDir)
    mkdirSync(join(dataDir, ROOT_PRESET_FILE))
    const { registered } = boot(dataDir)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const created = (await registered.find((tool) => tool.name === 'society_create_task')!.execute(
      { title: 't', goal: 'g' },
      { agent: { id: 'root-session' } },
    )) as { rootGuidance: string }
    expect(created.rootGuidance).toBe(renderRootGuidance())
  })
})
