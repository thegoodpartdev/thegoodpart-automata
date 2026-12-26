import { constants, monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks'

/**
 * Event-loop stall logging.
 *
 * Every session in this process shares one event loop, so a stall shows up as
 * teleproto's "Ping failed: Error: TIMEOUT, reconnecting" on dozens of
 * sessions at the same millisecond — indistinguishable, from that line alone,
 * from a network fault. This says which it was.
 *
 * Two outputs:
 *
 * - `[loop] stalled …` the moment a stall ends: a 500 ms timer that fired more
 *   than STALL_LOG_MS late. It carries the CPU time this process spent during
 *   the gap and how much of that was garbage collection. CPU close to the gap's
 *   length = the bridge itself was busy (a long synchronous task, or GC). CPU
 *   near zero = the process was not running at all (container paused or CPU
 *   starved by the host) — not our code.
 * - `[loop] last minute …` once a minute, only when the loop's delay was
 *   notable (max ≥ SUMMARY_MAX_MS or GC ≥ SUMMARY_GC_MS), so a healthy bridge
 *   logs nothing.
 *
 * Nothing here holds the process open (every timer is unref'd) and nothing in
 * it can throw into the loop it measures.
 */

const TICK_MS = 500
const STALL_LOG_MS = 1_000
const SUMMARY_MS = 60_000
// Measured on hosted Telegram-2 (~290 sessions), Dec 2026: a healthy minute
// spends 1–2 s in GC and peaks at 100–700 ms of lag. Below these the summary
// would log nearly every minute.
const SUMMARY_MAX_MS = 1_000
const SUMMARY_GC_MS = 3_000
// monitorEventLoopDelay's samples include its own sampling interval: an idle
// loop reads RESOLUTION_MS, not 0. Subtracted so the log reads as lag.
const RESOLUTION_MS = 20

interface GcTally {
  count: number
  majorCount: number
  totalMs: number
  maxMs: number
}

function emptyTally(): GcTally {
  return { count: 0, majorCount: 0, totalMs: 0, maxMs: 0 }
}

function mb(bytes: number): number {
  return Math.round(bytes / 1_048_576)
}

function ms(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`
}

export function startLoopMonitor(): void {
  // GC pauses, tallied twice: since the last tick (attributed to a stall that
  // tick discovers) and since the last summary.
  let gcSinceTick = emptyTally()
  let gcSinceSummary = emptyTally()
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const kind = (entry as { detail?: { kind?: number } }).detail?.kind
        const major = kind === constants.NODE_PERFORMANCE_GC_MAJOR
        for (const tally of [gcSinceTick, gcSinceSummary]) {
          tally.count += 1
          if (major) tally.majorCount += 1
          tally.totalMs += entry.duration
          tally.maxMs = Math.max(tally.maxMs, entry.duration)
        }
      }
    })
    observer.observe({ entryTypes: ['gc'] })
  }
  catch (error) {
    console.warn(`[loop] GC timing unavailable: ${(error as Error).message}`)
  }

  const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS })
  histogram.enable()

  let lastTick = performance.now()
  let lastCpu = process.cpuUsage()

  const tick = setInterval(() => {
    const now = performance.now()
    const cpu = process.cpuUsage()
    const late = now - lastTick - TICK_MS
    if (late > STALL_LOG_MS) {
      const gap = now - lastTick
      const cpuMs = (cpu.user - lastCpu.user + cpu.system - lastCpu.system) / 1000
      const share = Math.round((cpuMs / gap) * 100)
      const verdict = share >= 60
        ? 'the bridge was busy'
        : share <= 20 ? 'the process was not running (paused or starved by the host)' : 'partly busy'
      const memory = process.memoryUsage()
      console.warn(
        `[loop] stalled ${ms(late)} (ended ${new Date().toISOString()}): `
        + `CPU ${ms(cpuMs)} = ${share}% of the gap, ${verdict}; `
        + `GC ${ms(gcSinceTick.totalMs)} in ${gcSinceTick.count} pauses (${gcSinceTick.majorCount} major, longest ${ms(gcSinceTick.maxMs)}); `
        + `heap ${mb(memory.heapUsed)}/${mb(memory.heapTotal)} MB, rss ${mb(memory.rss)} MB`,
      )
    }
    lastTick = now
    lastCpu = cpu
    gcSinceTick = emptyTally()
  }, TICK_MS)
  tick.unref()

  const summary = setInterval(() => {
    const lag = (nanoseconds: number): number => Math.max(0, nanoseconds / 1e6 - RESOLUTION_MS)
    const maxMs = lag(histogram.max)
    const gc = gcSinceSummary
    if (maxMs >= SUMMARY_MAX_MS || gc.totalMs >= SUMMARY_GC_MS) {
      console.info(
        `[loop] last minute: delay p50 ${ms(lag(histogram.percentile(50)))}, `
        + `p99 ${ms(lag(histogram.percentile(99)))}, max ${ms(maxMs)}; `
        + `GC ${ms(gc.totalMs)} in ${gc.count} pauses (${gc.majorCount} major, longest ${ms(gc.maxMs)}); `
        + `heap ${mb(process.memoryUsage().heapUsed)} MB`,
      )
    }
    histogram.reset()
    gcSinceSummary = emptyTally()
  }, SUMMARY_MS)
  summary.unref()
}
