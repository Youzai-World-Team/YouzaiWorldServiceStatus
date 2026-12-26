import { aggregateAvailabilityPoints, availabilityState, isAvailableStatus, summarizeAvailability } from '../../shared/status.ts'
import type { AvailabilityPoint, StatusHistorySample, StatusSnapshot } from '../../shared/status.ts'

export const STATUS_RETENTION_HOURS = 72
export const STATUS_RETENTION_MS = STATUS_RETENTION_HOURS * 60 * 60 * 1000
export const STATUS_BUCKET_MS = 5 * 60 * 1000

interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike
  run(): Promise<unknown>
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
}

interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike
}

interface CloudflareSource {
  env?: Record<string, unknown>
  context?: {
    env?: Record<string, unknown>
    cloudflare?: { env?: Record<string, unknown> }
    _platform?: {
      cloudflare?: { env?: Record<string, unknown> }
    }
  }
  cloudflare?: { env?: Record<string, unknown> }
  _platform?: {
    cloudflare?: { env?: Record<string, unknown> }
  }
}

const memorySamples = new Map<number, StatusHistorySample>()
const memorySuccesses = new Map<string, { observedAt: number; value: unknown }>()
const schemaPromises = new WeakMap<object, Promise<void>>()

function databaseFrom(source?: unknown): D1DatabaseLike | null {
  const candidate = source as CloudflareSource | undefined
  // Nitro's Cloudflare adapter has used a few context layouts across releases.
  // Inspect every possible environment instead of selecting the first truthy
  // object: an empty `event.env` must not hide `event.context._platform...env`.
  const environments: Array<Record<string, unknown> | undefined> = [
    candidate?.env,
    candidate?.context?.env,
    candidate?.context?.cloudflare?.env,
    candidate?.context?._platform?.cloudflare?.env,
    candidate?.cloudflare?.env,
    candidate?._platform?.cloudflare?.env,
    (globalThis as typeof globalThis & { __env__?: Record<string, unknown> }).__env__,
  ]
  for (const env of environments) {
    for (const binding of ['DB', 'youzaiworld_service_status']) {
      const db = env?.[binding]
      if (db && typeof (db as D1DatabaseLike).prepare === 'function') return db as D1DatabaseLike
    }
  }
  return null
}

export function hasStatusDatabase(source?: unknown): boolean {
  return databaseFrom(source) !== null
}

async function ensureSchema(db: D1DatabaseLike): Promise<void> {
  const existing = schemaPromises.get(db as object)
  if (existing) return existing
  const promise = (async () => {
    // D1 exec() splits SQL at newlines; multiline CREATE statements must use
    // prepare().run(), otherwise initialization fails with incomplete input.
    await db.prepare(`CREATE TABLE IF NOT EXISTS status_samples (
      captured_at INTEGER PRIMARY KEY,
      overall TEXT NOT NULL,
      services_json TEXT NOT NULL,
      node_json TEXT NOT NULL,
      minecraft_json TEXT NOT NULL,
      errors_json TEXT NOT NULL
    )`).run()
    await db.prepare('CREATE INDEX IF NOT EXISTS status_samples_captured_idx ON status_samples (captured_at DESC)').run()
    await db.prepare(`CREATE TABLE IF NOT EXISTS status_last_success (
      component TEXT PRIMARY KEY,
      observed_at INTEGER NOT NULL,
      value_json TEXT NOT NULL
    )`).run()
  })()
  schemaPromises.set(db as object, promise)
  try {
    await promise
  } catch (error) {
    // Do not permanently cache a transient D1/network failure. A later request
    // should be able to retry schema initialization.
    schemaPromises.delete(db as object)
    throw error
  }
}

function bucketTimestamp(timestamp: number): number {
  return Math.floor(timestamp / STATUS_BUCKET_MS) * STATUS_BUCKET_MS
}

function sampleFromSnapshot(snapshot: StatusSnapshot): StatusHistorySample {
  return {
    capturedAt: bucketTimestamp(snapshot.generatedAt),
    overall: snapshot.overall,
    services: snapshot.services,
    node: snapshot.node,
    minecraft: snapshot.minecraft,
    errors: {
      ...(snapshot.errors.node ? { node: snapshot.errors.node } : {}),
      ...(snapshot.errors.minecraft ? { minecraft: snapshot.errors.minecraft } : {}),
    },
  }
}

function snapshotFromSample(sample: StatusHistorySample): StatusSnapshot {
  return {
    generatedAt: sample.capturedAt,
    refreshAfterMs: STATUS_BUCKET_MS,
    overall: sample.overall,
    services: sample.services,
    node: sample.node,
    minecraft: sample.minecraft,
    history: [],
    errors: { ...sample.errors },
  }
}

function pruneMemory(now: number): void {
  const cutoff = now - STATUS_RETENTION_MS
  for (const capturedAt of memorySamples.keys()) {
    if (capturedAt < cutoff) memorySamples.delete(capturedAt)
  }
}

export async function saveStatusSnapshot(snapshot: StatusSnapshot, source?: unknown): Promise<StatusHistorySample> {
  const sample = sampleFromSnapshot(snapshot)
  memorySamples.set(sample.capturedAt, sample)
  pruneMemory(Date.now())

  const successes = [
    { component: 'node', value: snapshot.node, observedAt: snapshot.node.timestamp ?? snapshot.generatedAt },
    { component: 'minecraft', value: snapshot.minecraft, observedAt: snapshot.generatedAt },
    ...snapshot.services.map((service) => ({ component: service.id, value: service, observedAt: service.checkedAt })),
  ].filter(({ value, observedAt }) => isAvailableStatus(value.status) && !value.stale && Number.isFinite(observedAt))
  for (const { component, value, observedAt } of successes) {
    if (observedAt >= (memorySuccesses.get(component)?.observedAt ?? 0)) {
      memorySuccesses.set(component, { observedAt, value: { ...value, lastSuccessAt: observedAt } })
    }
  }
  for (const [component, success] of memorySuccesses) {
    if (success.observedAt < Date.now() - STATUS_RETENTION_MS) memorySuccesses.delete(component)
  }

  const db = databaseFrom(source)
  if (!db) return sample

  await ensureSchema(db)
  await db.prepare(`
    INSERT OR REPLACE INTO status_samples
      (captured_at, overall, services_json, node_json, minecraft_json, errors_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(
    sample.capturedAt,
    sample.overall,
    JSON.stringify(sample.services),
    JSON.stringify(sample.node),
    JSON.stringify(sample.minecraft),
    JSON.stringify(sample.errors),
  ).run()
  for (const { component, value, observedAt } of successes) {
    await db.prepare(`INSERT INTO status_last_success (component, observed_at, value_json) VALUES (?, ?, ?)
      ON CONFLICT(component) DO UPDATE SET observed_at = excluded.observed_at, value_json = excluded.value_json
      WHERE excluded.observed_at >= status_last_success.observed_at
    `).bind(component, observedAt, JSON.stringify({ ...value, lastSuccessAt: observedAt })).run()
  }
  await db.prepare('DELETE FROM status_samples WHERE captured_at < ?').bind(Date.now() - STATUS_RETENTION_MS).run()
  await db.prepare('DELETE FROM status_last_success WHERE observed_at < ?').bind(Date.now() - STATUS_RETENTION_MS).run()
  return sample
}

function parseSample(row: Record<string, unknown>): StatusHistorySample | null {
  try {
    const capturedAt = Number(row.captured_at)
    if (!Number.isFinite(capturedAt)) return null
    const services = JSON.parse(String(row.services_json))
    const node = JSON.parse(String(row.node_json))
    const minecraft = JSON.parse(String(row.minecraft_json))
    const errors = JSON.parse(String(row.errors_json))
    if (!Array.isArray(services) || !node || !minecraft || !errors) return null
    return {
      capturedAt,
      overall: String(row.overall) as StatusHistorySample['overall'],
      services,
      node,
      minecraft,
      errors,
    }
  } catch {
    return null
  }
}

export async function getStatusHistory(source?: unknown, hours = STATUS_RETENTION_HOURS): Promise<StatusHistorySample[]> {
  const requestedHours = Number(hours)
  const boundedHours = Number.isFinite(requestedHours)
    ? Math.min(STATUS_RETENTION_HOURS, Math.max(1, requestedHours))
    : STATUS_RETENTION_HOURS
  const cutoff = Date.now() - boundedHours * 60 * 60 * 1000
  const db = databaseFrom(source)
  if (db) {
    await ensureSchema(db)
    // History reads are also a cleanup opportunity when a scheduled invocation
    // was delayed or temporarily disabled.
    await db.prepare('DELETE FROM status_samples WHERE captured_at < ?').bind(Date.now() - STATUS_RETENTION_MS).run()
    const result = await db.prepare(`
      SELECT captured_at, overall, services_json, node_json, minecraft_json, errors_json
      FROM status_samples
      WHERE captured_at >= ?
      ORDER BY captured_at ASC
    `).bind(cutoff).all<Record<string, unknown>>()
    return result.results.map(parseSample).filter((sample): sample is StatusHistorySample => sample !== null)
  }
  return getMemoryStatusHistory(boundedHours)
}

export function getMemoryStatusHistory(hours = STATUS_RETENTION_HOURS): StatusHistorySample[] {
  const requestedHours = Number(hours)
  const boundedHours = Number.isFinite(requestedHours)
    ? Math.min(STATUS_RETENTION_HOURS, Math.max(1, requestedHours))
    : STATUS_RETENTION_HOURS
  const cutoff = Date.now() - boundedHours * 60 * 60 * 1000
  pruneMemory(Date.now())
  return [...memorySamples.values()].filter((sample) => sample.capturedAt >= cutoff).sort((a, b) => a.capturedAt - b.capturedAt)
}

export async function getLatestStatusSnapshot(source?: unknown): Promise<StatusSnapshot | null> {
  const db = databaseFrom(source)
  if (db) {
    await ensureSchema(db)
    const cutoff = Date.now() - STATUS_RETENTION_MS
    await db.prepare('DELETE FROM status_samples WHERE captured_at < ?').bind(cutoff).run()
    const result = await db.prepare(`
      SELECT captured_at, overall, services_json, node_json, minecraft_json, errors_json
      FROM status_samples
      WHERE captured_at >= ?
      ORDER BY captured_at DESC
      LIMIT 1
    `).bind(cutoff).all<Record<string, unknown>>()
    const sample = result.results.map(parseSample).find((item): item is StatusHistorySample => item !== null)
    return sample ? snapshotFromSample(sample) : null
  }
  return getLatestMemoryStatusSnapshot()
}

export function getLatestMemoryStatusSnapshot(): StatusSnapshot | null {
  const sample = getMemoryStatusHistory().at(-1)
  return sample ? snapshotFromSample(sample) : null
}

export function historyPoints(samples: StatusHistorySample[], max = 96): AvailabilityPoint[] {
  return aggregateAvailabilityPoints(samples.map((sample) => ({
    time: sample.capturedAt, status: availabilityState(sample.node.status),
  })), max)
}

export function statusHistoryData(samples: StatusHistorySample[], now = Date.now()) {
  const from = now - 24 * 60 * 60 * 1000
  const recent = samples.filter((sample) => sample.capturedAt >= from && sample.capturedAt <= now)
  const node = recent.map((sample) => ({ time: sample.capturedAt, status: availabilityState(sample.node.status) }))
  const minecraft = recent.map((sample) => ({ time: sample.capturedAt, status: availabilityState(sample.minecraft.status) }))
  return {
    history: aggregateAvailabilityPoints(node, 96, { from, to: now }),
    minecraftHistory: aggregateAvailabilityPoints(minecraft, 96, { from, to: now }),
    availability: { node: summarizeAvailability(node), minecraft: summarizeAvailability(minecraft) },
  }
}

/** 最近成功记录独立于五分钟样本，失败覆盖历史桶后仍可跨冷启动读取。 */
export async function getLastSuccessfulStatusSnapshot(source?: unknown): Promise<StatusSnapshot | null> {
  const db = databaseFrom(source)
  let successes = memorySuccesses
  if (db) {
    await ensureSchema(db)
    const result = await db.prepare('SELECT component, observed_at, value_json FROM status_last_success WHERE observed_at >= ?')
      .bind(Date.now() - STATUS_RETENTION_MS).all<Record<string, unknown>>()
    successes = new Map()
    for (const row of result.results) {
      try {
        const observedAt = Number(row.observed_at)
        const value = JSON.parse(String(row.value_json))
        if (Number.isFinite(observedAt) && value && isAvailableStatus(value.status)) {
          successes.set(String(row.component), { observedAt, value: { ...value, lastSuccessAt: observedAt } })
        }
      } catch { /* 跳过损坏记录，其他项目仍可恢复。 */ }
    }
  }
  if (!successes.size) return null
  return {
    generatedAt: Math.max(...[...successes.values()].map((success) => success.observedAt)),
    refreshAfterMs: STATUS_BUCKET_MS,
    overall: 'unknown',
    services: [...successes.entries()].filter(([key]) => key !== 'node' && key !== 'minecraft')
      .map(([, success]) => success.value as StatusSnapshot['services'][number]),
    node: successes.get('node')?.value as StatusSnapshot['node'] ?? {
      name: 'EQAD-003', status: 'unknown', timestamp: null, systemType: null, cpuUsage: null, memoryUsage: null, message: '暂无成功观测',
    },
    minecraft: successes.get('minecraft')?.value as StatusSnapshot['minecraft'] ?? {
      address: 'play.mcyzw.top:25703', status: 'unknown', online: false,
      playersOnline: null, playersMax: null, version: null, protocol: null, latencyMs: null, message: '暂无成功观测',
    },
    history: [], errors: {},
  }
}
