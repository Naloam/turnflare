import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { useHarness } from '../test-support/harness.js'
import { parseJsonObject, readRecordArray } from '../test-support/json.js'

const harness = useHarness()
describe('CLI presentation of synthetic session metadata', () => {
  it('shows metadata as text while retaining exact model IDs in JSON', async () => {
    const root = join(harness.state().fixtureRoot, 'display-fixture')
    mkdirSync(root, { recursive: true })
    const model = 'fixture|<b>model</b>\u009b31m'
    const cwd = '/fixture/\u001b[31mfolder\u001b[0m'
    const timestamp = '2026-10-19T09:00:00.000Z'
    writeFileSync(
      join(root, 'fixture.jsonl'),
      [
        {
          type: 'user',
          uuid: 'fixture-u',
          parentUuid: null,
          sessionId: 'display-fixture',
          timestamp,
          cwd,
          gitBranch: 'main',
          message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        },
        {
          type: 'assistant',
          uuid: 'fixture-a',
          parentUuid: 'fixture-u',
          sessionId: 'display-fixture',
          timestamp,
          message: {
            role: 'assistant',
            model,
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{ type: 'text', text: 'Response' }],
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    )
    expect((await harness.seed()).exitCode).toBe(0)
    const json = await harness.run(['sessions', '--json'])
    expect(json.exitCode).toBe(0)
    const items = readRecordArray(parseJsonObject(json.stdout), 'items')
    expect(items.some((item) => Array.isArray(item.models) && item.models.includes(model))).toBe(
      true,
    )
    const sessions = await harness.run(['sessions'])
    expect(sessions.stdout).toContain('fixture|<b>model</b>')
    expect(sessions.stdout).not.toContain('\u009b')
    const detail = await harness.run(['session', 'display-fixture'])
    expect(detail.exitCode).toBe(0)
    expect(detail.stdout).toContain('/fixture/folder')
    expect(detail.stdout).not.toContain('\u001b')
    expect(detail.stdout).not.toContain('\u009b')
    const markdown = await harness.run(['stats', '--format', 'markdown'])
    expect(markdown.stdout).toContain('fixture\\|&#60;b&#62;model&#60;/b&#62;')
    expect(markdown.stdout).not.toContain('\u009b')
  })
})
