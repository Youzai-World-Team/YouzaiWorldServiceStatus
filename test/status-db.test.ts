import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { StatusSnapshot } from '../shared/status.ts'
import { getLatestStatusSnapshot, getLastSuccessfulStatusSnapshot, getStatusHistory, statusHistoryData, saveStatusSnapshot, STATUS_BUCKET_MS, STATUS_RETENTION_MS } from '../server/utils/status-db.ts'

/** In-memory SQLite with the D1 statement API, including exec's line splitting. */
function database() {
  const sqlite = new DatabaseSync(':memory:')
  return {
    sqlite,
    async exec(sql: string) {
      for (const statement of sql.trim().split('\n')) sqlite.prepare(statement).run()
    },
    prepare(sql: string) {
      const statement = sqlite.prepare(sql)
      let values: Array<string | number | null> = []
      return {
        bind(...args: Array<string | number | null>) { values = args; return this },
        async run() { return statement.run(...values) },
        async all() { return { results: statement.all(...values) } },
      }
    },
  }
}

function snapshot(time = Date.now()): StatusSnapshot {
  return {
    generatedAt: time, refreshAfterMs: 60000, overall: 'operational', services: [], history: [], errors: {},
    node: { name: 'EQAD-003', status: 'operational', timestamp: time, systemType: 'Windows_NT', cpuUsage: 10, memoryUsage: 20, message: '运行正常' },
    minecraft: { address: 'play.mcyzw.top:25703', status: 'operational', online: true, playersOnline: 0, playersMax: 20, version: '26.2', protocol: '776', latencyMs: 50, message: '服务在线' },
  }
}

test('D1 初始化不被多行 exec 阻塞，保存和历史查询使用真实 SQL', async (t) => {
  const db = database()
  t.after(() => db.sqlite.close())
  await assert.rejects(db.exec('CREATE TABLE example (\n value TEXT\n);'), /incomplete input/)
  const source = { context: { cloudflare: { env: { DB: db } } } }
  const now = Math.floor(Date.now() / STATUS_BUCKET_MS) * STATUS_BUCKET_MS
  await saveStatusSnapshot(snapshot(now - STATUS_BUCKET_MS), source)
  await saveStatusSnapshot(snapshot(now), source)
  // A fresh binding has no process-local schema promise, like a cold Worker.
  const coldSource = { env: { DB: { prepare: db.prepare, exec: db.exec } } }
  const history = await getStatusHistory(coldSource, 24)
  assert.deepEqual(history.map((sample) => sample.capturedAt), [now - STATUS_BUCKET_MS, now])
  assert.equal((await getLatestStatusSnapshot(coldSource))?.minecraft.online, true)
  assert.equal(db.sqlite.prepare('SELECT count(*) AS count FROM status_samples').get()?.count, 2)
})

test('D1 的备用绑定和 Cron 上下文可用，同一时间桶覆盖并清理过期样本', async (t) => {
  const db = database()
  t.after(() => db.sqlite.close())
  const source = { env: {}, context: { cloudflare: { env: { youzaiworld_service_status: db } } } }
  const now = Math.floor(Date.now() / STATUS_BUCKET_MS) * STATUS_BUCKET_MS
  await saveStatusSnapshot(snapshot(now - STATUS_RETENTION_MS - STATUS_BUCKET_MS), source)
  await saveStatusSnapshot(snapshot(now), source)
  const latest = snapshot(now + 1)
  latest.minecraft.playersOnline = 2
  await saveStatusSnapshot(latest, source)
  const history = await getStatusHistory(source, 72)
  assert.equal(history.length, 1)
  assert.equal(history[0]?.minecraft.playersOnline, 2)
  assert.equal(db.sqlite.prepare('SELECT count(*) AS count FROM status_samples').get()?.count, 1)
})

test('一次 D1 初始化失败后后续请求可以重试', async (t) => {
  const db = database()
  t.after(() => db.sqlite.close())
  let fail = true
  const binding = {
    prepare(sql: string) {
      if (fail) { fail = false; throw new Error('D1 temporarily unavailable') }
      return db.prepare(sql)
    },
  }
  const source = { env: { DB: binding } }
  await assert.rejects(saveStatusSnapshot(snapshot(), source), /temporarily unavailable/)
  await saveStatusSnapshot(snapshot(), source)
  assert.equal((await getStatusHistory(source, 24)).length, 1)
})


test('成功记录跨冷启动保留，同桶失败不会覆盖最后成功时间', async (t) => {
  const db = database()
  t.after(() => db.sqlite.close())
  const source = { env: { DB: db } }
  const now = Date.now()
  const successful = snapshot(now)
  await saveStatusSnapshot(successful, source)
  const failed = snapshot(now + 1)
  failed.node.status = 'unknown'
  failed.minecraft.status = 'unknown'
  failed.minecraft.online = false
  await saveStatusSnapshot(failed, source)
  const cold = { env: { DB: { prepare: db.prepare } } }
  assert.equal((await getLatestStatusSnapshot(cold))?.minecraft.status, 'unknown')
  const lastSuccess = await getLastSuccessfulStatusSnapshot(cold)
  assert.equal(lastSuccess?.minecraft.status, 'operational')
  assert.equal(lastSuccess?.minecraft.lastSuccessAt, now)
  assert.equal(lastSuccess?.node.lastSuccessAt, now)
})

test('全部未知的节点历史不算离线，游戏历史独立计算', () => {
  const now = Date.now()
  const samples = Array.from({ length: 288 }, (_, i) => {
    const data = snapshot(now - (287 - i) * STATUS_BUCKET_MS)
    data.node.status = 'unknown'
    return { ...data, capturedAt: data.generatedAt }
  })
  const data = statusHistoryData(samples, now)
  assert.equal(data.availability.node.onlinePercent, null)
  assert.equal(data.availability.node.coveragePercent, 0)
  assert.ok(data.history.every(point => point.status === 'unknown'))
  assert.equal(data.availability.minecraft.onlinePercent, 100)
  assert.equal(data.availability.minecraft.coveragePercent, 100)
})

test('红条聚合不会改变原始采样在线率，缺失时间保持未知', () => {
  const now = Date.now()
  const samples = Array.from({ length: 288 }, (_, i) => {
    const data = snapshot(now - (287 - i) * STATUS_BUCKET_MS)
    data.node.status = i % 3 === 0 ? 'outage' : 'operational'
    return { ...data, capturedAt: data.generatedAt }
  })
  const data = statusHistoryData(samples, now)
  assert.equal(data.history.length, 96)
  assert.ok(Math.abs(data.availability.node.onlinePercent! - 200 / 3) < .0001)
  assert.equal(statusHistoryData(samples.slice(-1), now).history.filter(point => point.status === 'unknown').length, 95)
})
