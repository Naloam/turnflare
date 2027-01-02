import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { makeTestApp } from '../test-support/test-app.js'
import { ConfigError, loadConfig } from '../config.js'
import { buildApp, start } from '../server.js'
import * as database from '../db/index.js'
import { FakeRepository } from '../test-support/fake-repository.js'

describe('incremental live scanning', () => {
  let app: FastifyInstance | undefined
  afterEach(async () => {
    await app?.close()
    vi.useRealTimers()
  })

  it('runs at the configured interval and stops when the app closes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const scan = vi.fn().mockResolvedValue({
      totalFiles: 0,
      scannedFiles: 0,
      skippedFiles: 0,
      skippedEmpty: 0,
      failedFiles: 0,
      failures: [],
    })
    app = await makeTestApp({ scanner: { scan }, config: { watchIntervalMs: 1000 } })
    await vi.advanceTimersByTimeAsync(2100)
    expect(scan).toHaveBeenCalledTimes(2)
    await app.close()
    await vi.advanceTimersByTimeAsync(2000)
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('shares the queue with manual scans and skips overlapping ticks', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let release: () => void = () => undefined
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const scan = vi.fn(() =>
      blocked.then(() => ({
        totalFiles: 0,
        scannedFiles: 0,
        skippedFiles: 0,
        skippedEmpty: 0,
        failedFiles: 0,
        failures: [],
      })),
    )
    app = await makeTestApp({ scanner: { scan }, config: { watchIntervalMs: 1000 } })
    await vi.advanceTimersByTimeAsync(3100)
    expect(scan).toHaveBeenCalledTimes(1)
    const response = await app.inject({ method: 'POST', url: '/api/scan', payload: {} })
    expect(response.statusCode).toBe(409)
    release()
    await vi.advanceTimersByTimeAsync(1000)
    expect(scan).toHaveBeenCalledTimes(2)
  })
})

describe('live indexing timer bounds', () => {
  it.each([-1, 999, 1000.5, NaN, Infinity, 2147483648, 2592000000, null, '1000'])(
    'rejects invalid injected interval %s before app assembly',
    async (watchIntervalMs) => {
      let built: FastifyInstance | undefined
      try {
        expect(() => {
          built = buildApp({
            repo: new FakeRepository(),
            config: { ...loadConfig({ TURNFLARE_DATA_ROOT: '/tmp/turnflare-test-data' }), watchIntervalMs: watchIntervalMs as number },
            scannerFactory: () => ({ scan: vi.fn() }),
          })
        }).toThrow(ConfigError)
      } finally {
        await built?.close()
      }
    },
  )

  it('registers the largest supported real timer and clears it on close', async () => {
    const schedule = vi.spyOn(globalThis, 'setInterval')
    const clear = vi.spyOn(globalThis, 'clearInterval')
    let built: FastifyInstance | undefined
    try {
      built = await makeTestApp({ config: { watchIntervalMs: 2147483647 } })
      const callIndex = schedule.mock.calls.findIndex((call) => call[1] === 2147483647)
      expect(callIndex).toBeGreaterThanOrEqual(0)
      const timer = schedule.mock.results[callIndex]?.value
      expect(timer).toBeDefined()
      await built.close()
      expect(clear).toHaveBeenCalledWith(timer)
      built = undefined
    } finally {
      await built?.close()
      schedule.mockRestore()
      clear.mockRestore()
    }
  })

  it('validates again at registration if a mutable injected config changed after buildApp', async () => {
    const config = { ...loadConfig({ TURNFLARE_DATA_ROOT: '/tmp/turnflare-test-data' }), watchIntervalMs: 1000 }
    const schedule = vi.spyOn(globalThis, 'setInterval')
    const built = buildApp({
      repo: new FakeRepository(),
      config,
      scannerFactory: () => ({ scan: vi.fn() }),
    })
    try {
      config.watchIntervalMs = 2147483648
      await expect(built.ready()).rejects.toThrow(ConfigError)
      expect(schedule.mock.calls.some((call) => call[1] === 2147483648)).toBe(false)
    } finally {
      await built.close().catch(() => undefined)
      schedule.mockRestore()
    }
  })

  it('rejects injected overflow before opening a database in start()', async () => {
    const open = vi.spyOn(database, 'openDatabase').mockImplementation(() => {
      throw new Error('database must not be opened')
    })
    try {
      await expect(start({ ...loadConfig({}), watchIntervalMs: 2147483648 }))
        .rejects.toThrow(ConfigError)
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })
})
