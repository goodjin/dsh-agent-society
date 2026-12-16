import { describe, expect, it } from 'vitest'

import { createArtifactStore, currentVersionOf } from '../src/society/artifact-store.ts'
import { createTaskLedger } from '../src/society/task-ledger.ts'
import { SocietyError, type Artifact, type ArtifactStore, type ArtifactSubmitInput, type TaskLedger } from '../src/society/types.ts'
import { gateFirstRead, MemoryFs } from './helpers/memory-fs.ts'

const DIR = '/data'
const TASK_ID = 'task-1'
const ARTIFACT_ID = 'task-1-a1'
const ARTIFACT_PATH = '/data/tasks/task-1/artifacts/task-1-a1.json'
const TASK_PATH = '/data/tasks/task-1/task.json'

interface Ctx {
  fs: MemoryFs
  tasks: TaskLedger
  artifacts: ArtifactStore
}

/** 一个已建好的任务（root = parent-session）加产物存储；产物的时间戳逐次递增，便于看先后。 */
async function seeded(): Promise<Ctx> {
  const fs = new MemoryFs()
  let seq = 0
  const tasks = createTaskLedger(DIR, { fs, uuid: () => TASK_ID, now: () => 1_700_000_000_000 })
  const artifacts = createArtifactStore(DIR, { fs, ledger: tasks, now: () => 1_700_000_000_000 + ++seq })
  await tasks.create({ title: '实现登录接口', goal: '登录接口可用且有测试', rootSessionId: 'parent-session' })
  return { fs, tasks, artifacts }
}

const submission = (over: Partial<ArtifactSubmitInput> = {}): ArtifactSubmitInput => ({
  taskId: TASK_ID,
  name: '登录接口设计',
  category: 'design',
  changeSummary: '初稿',
  contentPath: 'workspace/design.md',
  agentId: 'child-1',
  ...over,
})

const approve = (reviewerId: string, comment?: string) => ({
  taskId: TASK_ID,
  artifactId: ARTIFACT_ID,
  verdict: 'approve' as const,
  ...(comment === undefined ? {} : { comment }),
  reviewerId,
})

describe('ArtifactStore', () => {
  it('提交：新建产物落盘并登记进任务记录；同名加版本、异名新建、换分类被拒', async () => {
    const { fs, tasks, artifacts } = await seeded()

    const first = await artifacts.submit(submission())
    expect(first.created).toBe(true)
    expect(first.artifact.id).toBe(ARTIFACT_ID)
    expect(first.version).toMatchObject({
      version: 1,
      status: 'draft',
      createdByAgentId: 'child-1',
      changeSummary: '初稿',
      contentPath: 'workspace/design.md',
      reviews: [],
    })
    expect(first.version).not.toHaveProperty('derivedFrom')
    const onDisk = fs.json(ARTIFACT_PATH) as Record<string, unknown>
    expect(onDisk).toMatchObject({
      id: ARTIFACT_ID,
      taskId: TASK_ID,
      name: '登录接口设计',
      category: 'design',
      createdByAgentId: 'child-1',
      currentVersion: 1,
    })
    // 状态看当前版本：落盘记录里没有顶层 status。
    expect(onDisk).not.toHaveProperty('status')
    expect((await tasks.read(TASK_ID)).artifacts).toEqual([ARTIFACT_ID])

    const second = await artifacts.submit(
      submission({ changeSummary: '补时序图', derivedFrom: 'task-1-a1@1', agentId: 'child-2' }),
    )
    expect(second.created).toBe(false)
    expect(second.version).toMatchObject({
      version: 2,
      status: 'draft',
      createdByAgentId: 'child-2',
      derivedFrom: 'task-1-a1@1',
    })
    expect((await artifacts.read(TASK_ID, ARTIFACT_ID)).versions.map((version) => version.version)).toEqual([1, 2])

    const other = await artifacts.submit(submission({ name: '接口实现', category: 'code' }))
    expect(other.artifact.id).toBe('task-1-a2')
    expect((await tasks.read(TASK_ID)).artifacts).toEqual([ARTIFACT_ID, 'task-1-a2'])

    // 分类建后不改。
    await expect(artifacts.submit(submission({ category: 'report' }))).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('全路径：draft → approved → final，评审留痕；重复定稿幂等', async () => {
    const { fs, artifacts } = await seeded()
    await artifacts.submit(submission())

    const approved = await artifacts.review(approve('child-2', '结构清楚'))
    expect(approved.version).toMatchObject({
      version: 1,
      status: 'approved',
      reviews: [{ reviewer: 'child-2', verdict: 'approve', comment: '结构清楚', at: expect.any(Number) }],
    })

    const finalized = await artifacts.finalize({ taskId: TASK_ID, artifactId: ARTIFACT_ID })
    expect(finalized.alreadyFinal).toBe(false)
    expect(finalized.version.status).toBe('final')
    expect(currentVersionOf(fs.json(ARTIFACT_PATH) as Artifact).status).toBe('final')

    const again = await artifacts.finalize({ taskId: TASK_ID, artifactId: ARTIFACT_ID })
    expect(again.alreadyFinal).toBe(true)
    expect(again.version.reviews).toHaveLength(1)
  })

  it('重复评审幂等：同人同结论同意见（且是最后一条）原样返回不追加；结论或意见变化、隔着别人的评审都追加', async () => {
    const { fs, artifacts } = await seeded()
    await artifacts.submit(submission())

    const first = await artifacts.review(approve('child-2', '可以'))
    expect(first.duplicate).toBe(false)
    const again = await artifacts.review(approve('child-2', '可以'))
    expect(again.duplicate).toBe(true)
    expect(again.version.reviews).toHaveLength(1)
    expect(fs.files.get(ARTIFACT_PATH)).toBe(fs.files.get(ARTIFACT_PATH))

    // 意见变了：追加。
    const reworded = await artifacts.review(approve('child-2', '再改个措辞'))
    expect(reworded.duplicate).toBe(false)
    expect(reworded.version.reviews).toHaveLength(2)
    // 结论变了：追加并改状态。
    const changes = await artifacts.review({ ...approve('child-2'), verdict: 'request_changes' })
    expect(changes.duplicate).toBe(false)
    expect(changes.version.status).toBe('draft')
    expect(changes.version.reviews).toHaveLength(3)
    // 隔着别人的评审再重复自己更早那条：算新的评审，照常追加并生效。
    const other = await artifacts.review(approve('child-3'))
    expect(other.version.status).toBe('approved')
    const revoked = await artifacts.review({ ...approve('child-2'), verdict: 'request_changes' })
    expect(revoked.duplicate).toBe(false)
    expect(revoked.version.status).toBe('draft')
    expect(revoked.version.reviews).toHaveLength(5)
  })

  it('启动对账顺手清掉崩溃残留的临时文件；本进程 pid 的临时文件不动', async () => {
    const { fs, artifacts } = await seeded()
    await artifacts.submit(submission())
    const orphan = `${ARTIFACT_PATH}.tmp-999999-7`
    const live = `${ARTIFACT_PATH}.tmp-${process.pid}-1`
    fs.files.set(orphan, '半截')
    fs.files.set(live, '正在写')
    // 清掉之前：list 把临时文件报成坏文件。
    expect((await artifacts.list({ taskId: TASK_ID })).problems.map((problem) => problem.file)).toContain(
      `${ARTIFACT_ID}.json.tmp-999999-7`,
    )

    const result = await artifacts.reconcile()
    expect(result.removedTemp).toEqual([`${ARTIFACT_ID}.json.tmp-999999-7`])
    expect(fs.files.has(orphan)).toBe(false)
    expect(fs.files.has(live)).toBe(true)
    // 本进程 pid 的那个还在（可能正在写），list 照旧如实报它；孤儿那个不再被报。
    expect((await artifacts.list({ taskId: TASK_ID })).problems.map((problem) => problem.file)).toEqual([
      `${ARTIFACT_ID}.json.tmp-${process.pid}-1`,
    ])
  })

  it('非法状态转移一律 CONFLICT：draft 定稿、final 再审；不存在的任务或产物 NOT_FOUND', async () => {
    const { artifacts } = await seeded()
    await artifacts.submit(submission())
    await expect(artifacts.finalize({ taskId: TASK_ID, artifactId: ARTIFACT_ID })).rejects.toMatchObject({
      code: 'CONFLICT',
    })

    await artifacts.review(approve('child-2'))
    await artifacts.finalize({ taskId: TASK_ID, artifactId: ARTIFACT_ID })
    await expect(artifacts.review(approve('child-3'))).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      artifacts.review({ ...approve('child-3'), verdict: 'request_changes' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    await expect(artifacts.review({ ...approve('child-2'), artifactId: 'task-1-a9' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(artifacts.submit(submission({ taskId: 'task-9' }))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('评审：approve 留在 approved（只追加记录）；request_changes 退回 draft 并留意见', async () => {
    const { artifacts } = await seeded()
    await artifacts.submit(submission())
    await artifacts.review(approve('child-2'))
    const twice = await artifacts.review(approve('child-3'))
    expect(twice.version.status).toBe('approved')
    expect(twice.version.reviews.map((review) => review.reviewer)).toEqual(['child-2', 'child-3'])

    const changes = await artifacts.review({
      taskId: TASK_ID,
      artifactId: ARTIFACT_ID,
      verdict: 'request_changes',
      comment: '缺错误码表',
      reviewerId: 'child-3',
    })
    expect(changes.version.status).toBe('draft')
    expect(changes.version.reviews.at(-1)).toMatchObject({ verdict: 'request_changes', comment: '缺错误码表' })

    // draft 上再提意见仍在 draft。
    const more = await artifacts.review({
      taskId: TASK_ID,
      artifactId: ARTIFACT_ID,
      verdict: 'request_changes',
      reviewerId: 'child-2',
    })
    expect(more.version.status).toBe('draft')
    expect(more.version.reviews).toHaveLength(4)
    // 定稿只认 approved：退回后不能定稿。
    await expect(artifacts.finalize({ taskId: TASK_ID, artifactId: ARTIFACT_ID })).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  })

  it('final 后加新版本：产物整体回到 draft，旧版本保留 final，版本链完整', async () => {
    const { artifacts } = await seeded()
    await artifacts.submit(submission())
    await artifacts.review(approve('child-2'))
    await artifacts.finalize({ taskId: TASK_ID, artifactId: ARTIFACT_ID })

    const next = await artifacts.submit(submission({ changeSummary: '补错误码表', agentId: 'child-3' }))
    expect(next.version).toMatchObject({ version: 2, status: 'draft', createdByAgentId: 'child-3' })

    const artifact = await artifacts.read(TASK_ID, ARTIFACT_ID)
    expect(artifact.currentVersion).toBe(2)
    expect(artifact.versions.map((version) => [version.version, version.status])).toEqual([
      [1, 'final'],
      [2, 'draft'],
    ])
    expect(currentVersionOf(artifact).status).toBe('draft')
    expect(artifact.versions[1]!.reviews).toEqual([])
  })

  it('守卫：读完之后、写盘之前执行；抛错则不写盘、不登记', async () => {
    const { fs, tasks, artifacts } = await seeded()

    await expect(
      artifacts.submit(submission(), () => {
        throw new SocietyError('FORBIDDEN', '不行')
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(fs.json(ARTIFACT_PATH)).toBeUndefined()
    expect((await tasks.read(TASK_ID)).artifacts).toEqual([])

    await artifacts.submit(submission())
    const seen: Array<{ name: string; status: string; version: number }> = []
    const reviewed = await artifacts.review(approve('child-2'), (artifact, version) => {
      seen.push({ name: artifact.name, status: version.status, version: version.version })
    })
    expect(seen).toEqual([{ name: '登录接口设计', status: 'draft', version: 1 }])
    expect(reviewed.version.status).toBe('approved')

    const before = fs.json(ARTIFACT_PATH)
    await expect(
      artifacts.review(approve('child-3'), () => {
        throw new SocietyError('FORBIDDEN', '不行')
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(fs.json(ARTIFACT_PATH)).toEqual(before)
    expect(fs.tempFiles()).toEqual([])
  })

  it('并发给同一产物加版本：版本链不丢（读闸门摆出确定的交错）', async () => {
    const { fs, artifacts } = await seeded()
    await artifacts.submit(submission())

    // A 读完旧记录后停住（此时 A 排着队）→ B 进来：必须等 A，不能先读完旧记录再覆盖。
    const gate = gateFirstRead(fs, ARTIFACT_PATH)
    const first = artifacts.submit(submission({ changeSummary: 'A 改的', agentId: 'child-1' }))
    await gate.reached
    let secondDone = false
    const second = artifacts.submit(submission({ changeSummary: 'B 改的', agentId: 'child-2' })).then((result) => {
      secondDone = true
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(secondDone).toBe(false)
    gate.release()
    await first
    const secondResult = await second

    const artifact = await artifacts.read(TASK_ID, ARTIFACT_ID)
    expect(artifact.versions.map((version) => version.changeSummary)).toEqual(['初稿', 'A 改的', 'B 改的'])
    expect(secondResult.version.version).toBe(3)
  })

  it('并发新建两个产物：各拿各的序号，不互相覆盖', async () => {
    const { artifacts } = await seeded()
    const [a, b] = await Promise.all([
      artifacts.submit(submission({ name: '甲' })),
      artifacts.submit(submission({ name: '乙' })),
    ])
    expect([a.artifact.id, b.artifact.id].sort()).toEqual(['task-1-a1', 'task-1-a2'])
    const { artifacts: listed } = await artifacts.list({ taskId: TASK_ID })
    expect(listed.map((artifact) => artifact.name).sort()).toEqual(['乙', '甲'])
  })

  it('列表：以目录为准；坏文件与不明文件进 problems；按分类与状态过滤', async () => {
    const { fs, tasks, artifacts } = await seeded()
    await artifacts.submit(submission())
    await artifacts.submit(submission({ name: '接口实现', category: 'code' }))
    await artifacts.review(approve('child-2'))
    fs.files.set('/data/tasks/task-1/artifacts/task-1-a7.json', '{ not json')
    fs.files.set('/data/tasks/task-1/artifacts/notes.md', '随手记')

    const all = await artifacts.list({ taskId: TASK_ID })
    expect(all.artifacts.map((artifact) => artifact.id)).toEqual([ARTIFACT_ID, 'task-1-a2'])
    expect(all.problems).toEqual([
      { file: 'notes.md', reason: expect.any(String) },
      { file: 'task-1-a7.json', reason: expect.stringContaining('JSON') },
    ])

    const byCategory = await artifacts.list({ taskId: TASK_ID, category: 'code' })
    expect(byCategory.artifacts.map((artifact) => artifact.name)).toEqual(['接口实现'])
    const approved = await artifacts.list({ taskId: TASK_ID, status: 'approved' })
    expect(approved.artifacts.map((artifact) => artifact.id)).toEqual([ARTIFACT_ID])

    // 任务记录登记了、文件却不在：如实列出，不动记录。
    fs.files.delete(ARTIFACT_PATH)
    const after = await artifacts.list({ taskId: TASK_ID })
    expect(after.problems).toContainEqual({ file: 'task-1-a1.json', reason: expect.stringContaining('文件不存在') })
    expect((await tasks.read(TASK_ID)).artifacts).toEqual([ARTIFACT_ID, 'task-1-a2'])
  })

  it('产物 ID：路径穿越、跨任务、零序号都被拒', async () => {
    const { artifacts } = await seeded()
    await expect(artifacts.read(TASK_ID, '../../etc/passwd')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(artifacts.read(TASK_ID, 'task-2-a1')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(artifacts.read(TASK_ID, 'task-1-a0')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(artifacts.submit(submission({ taskId: '../evil' }))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(artifacts.submit(submission({ name: '  ' }))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      artifacts.review({ ...approve('child-2'), verdict: 'ok' as unknown as 'approve' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('启动对账：有文件没登记 → 补登记；登记了没文件 → 只报告；重复执行不再变', async () => {
    const { fs, tasks, artifacts } = await seeded()
    await artifacts.submit(submission())
    await artifacts.submit(submission({ name: '接口实现', category: 'code' }))

    // 模拟「产物文件已写、登记前崩溃」，外加一条登记了但文件不在的记录。
    const record = fs.json(TASK_PATH) as Record<string, unknown>
    fs.files.set(TASK_PATH, JSON.stringify({ ...record, artifacts: ['task-1-a9'] }))

    const first = await artifacts.reconcile()
    expect(first.attached).toEqual([ARTIFACT_ID, 'task-1-a2'])
    expect(first.missing).toEqual(['task-1-a9'])
    expect((await tasks.read(TASK_ID)).artifacts).toEqual(['task-1-a9', ARTIFACT_ID, 'task-1-a2'])

    const second = await artifacts.reconcile()
    expect(second).toEqual({ attached: [], missing: ['task-1-a9'], removedTemp: [] })
    expect((await tasks.read(TASK_ID)).artifacts).toEqual(['task-1-a9', ARTIFACT_ID, 'task-1-a2'])
  })

  it('读不出来的产物：read 抛 CORRUPT_RECORD，字段不对同样拒绝', async () => {
    const { fs, artifacts } = await seeded()
    await artifacts.submit(submission())

    const good = fs.files.get(ARTIFACT_PATH)!
    fs.files.set(ARTIFACT_PATH, '{ not json')
    await expect(artifacts.read(TASK_ID, ARTIFACT_ID)).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })

    // currentVersion 不是最后一个版本、taskId 与 ID 前缀不一致、状态词不在三态里。
    for (const mutate of [
      (record: Record<string, unknown>) => ({ ...record, currentVersion: 9 }),
      (record: Record<string, unknown>) => ({ ...record, taskId: 'task-2' }),
      (record: Record<string, unknown>) => ({
        ...record,
        versions: (record.versions as unknown[]).map((version) => ({ ...(version as object), status: 'in_review' })),
      }),
    ]) {
      fs.files.set(ARTIFACT_PATH, JSON.stringify(mutate(JSON.parse(good) as Record<string, unknown>)))
      await expect(artifacts.read(TASK_ID, ARTIFACT_ID)).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })
    }
  })
})
