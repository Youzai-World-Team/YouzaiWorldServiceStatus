export type StatusTone = 'operational' | 'degraded' | 'outage' | 'unknown'

export interface ServiceStatus {
  id: 'website' | 'api' | 'assets' | 'mail'
  name: string
  description: string
  url: string
  status: StatusTone
  latencyMs: number | null
  httpStatus: number | null
  checkedAt: number
  message: string
  lastSuccessAt?: number
  stale?: boolean
}

export interface NodeStatus {
  name: string
  status: StatusTone
  timestamp: number | null
  systemType: string | null
  cpuUsage: number | null
  memoryUsage: number | null
  message: string
  lastSuccessAt?: number
  stale?: boolean
}

export interface MinecraftStatus {
  address: string
  status: StatusTone
  online: boolean
  playersOnline: number | null
  playersMax: number | null
  version: string | null
  protocol: string | null
  latencyMs: number | null
  message: string
  lastSuccessAt?: number
  stale?: boolean
  probeTarget?: string
  probePhase?: string
  dnsLatencyMs?: number
  tcpLatencyMs?: number
  responseLatencyMs?: number
}

export interface AvailabilityPoint {
  time: number
  status: 'online' | 'offline' | 'unknown'
}

export interface AvailabilitySummary {
  onlinePercent: number | null
  coveragePercent: number
  onlineSamples: number
  offlineSamples: number
  unknownSamples: number
  totalSamples: number
  expectedSamples: number
}

export interface AvailabilityMetrics {
  node: AvailabilitySummary
  minecraft: AvailabilitySummary
}

export interface StatusSnapshot {
  generatedAt: number
  refreshAfterMs: number
  overall: StatusTone
  services: ServiceStatus[]
  node: NodeStatus
  minecraft: MinecraftStatus
  history: AvailabilityPoint[]
  minecraftHistory?: AvailabilityPoint[]
  availability?: AvailabilityMetrics
  /** 短期沿用旧状态时，保留本次原始观测，供历史同步使用。 */
  observed?: { node: NodeStatus; minecraft: MinecraftStatus; services: ServiceStatus[] }
  errors: Partial<Record<'node' | 'minecraft' | 'history' | 'storage' | 'worker', string>>
  stale?: boolean
}

export interface StatusHistorySample {
  capturedAt: number
  overall: StatusTone
  services: ServiceStatus[]
  node: NodeStatus
  minecraft: MinecraftStatus
  errors: Partial<Record<'node' | 'minecraft' | 'storage', string>>
}

export const STATUS_SAMPLE_INTERVAL_MS = 5 * 60 * 1000

export function isAvailableStatus(status: unknown): boolean {
  return status === 'operational' || status === 'degraded'
}

export function availabilityState(status: unknown): AvailabilityPoint['status'] {
  return isAvailableStatus(status) ? 'online' : status === 'outage' ? 'offline' : 'unknown'
}

/** 在线率按原始有效样本计算；缺失和未知样本只影响监控覆盖率。 */
export function summarizeAvailability(points: AvailabilityPoint[], expectedSamples = 288): AvailabilitySummary {
  const samples = new Map<number, AvailabilityPoint>()
  for (const point of points) {
    if (!Number.isFinite(point.time) || point.time <= 0) continue
    const bucket = Math.floor(point.time / STATUS_SAMPLE_INTERVAL_MS)
    const prior = samples.get(bucket)
    if (!prior || point.time >= prior.time) samples.set(bucket, point)
  }
  const values = [...samples.values()]
  const onlineSamples = values.filter((point) => point.status === 'online').length
  const offlineSamples = values.filter((point) => point.status === 'offline').length
  const validSamples = onlineSamples + offlineSamples
  const expected = Math.max(1, Math.trunc(expectedSamples) || 288)
  return {
    onlinePercent: validSamples ? onlineSamples / validSamples * 100 : null,
    coveragePercent: Math.min(100, validSamples / expected * 100),
    onlineSamples,
    offlineSamples,
    unknownSamples: values.length - validSamples,
    totalSamples: values.length,
    expectedSamples: expected,
  }
}

/** 图表按时间段聚合；确认故障优先，其次为未知，空白时间段也标为未知。 */
export function aggregateAvailabilityPoints(
  points: AvailabilityPoint[], max = 96, window?: { from: number; to: number },
): AvailabilityPoint[] {
  const limit = Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 96
  if (!limit || !points.length) return []
  const sorted = points.filter((point) => Number.isFinite(point.time)).sort((a, b) => a.time - b.time)
  if (!sorted.length) return []
  const state = (bucket: AvailabilityPoint[]): AvailabilityPoint['status'] =>
    bucket.some((point) => point.status === 'offline') ? 'offline'
      : !bucket.length || bucket.some((point) => point.status === 'unknown') ? 'unknown' : 'online'
  if (window && window.to > window.from) {
    const buckets: AvailabilityPoint[][] = Array.from({ length: limit }, () => [])
    const width = (window.to - window.from) / limit
    for (const point of sorted) {
      if (point.time < window.from || point.time > window.to) continue
      const index = Math.min(limit - 1, Math.floor((point.time - window.from) / width))
      buckets[index]!.push(point)
    }
    return buckets.map((bucket, index) => ({ time: window.from + (index + 1) * width, status: state(bucket) }))
  }
  if (sorted.length <= limit) return sorted
  return Array.from({ length: limit }, (_, index) => {
    const start = Math.floor(index * sorted.length / limit)
    const end = Math.floor((index + 1) * sorted.length / limit)
    const bucket = sorted.slice(start, Math.max(start + 1, end))
    return { time: bucket.at(-1)!.time, status: state(bucket) }
  })
}
