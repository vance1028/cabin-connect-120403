import assert from 'node:assert/strict'
import test from 'node:test'
import { runRehearsal } from '../scripts/rehearse.mjs'

test('双出口端到端演练（接入、套餐、切换、暂扣与对账）', { timeout: 60000 }, async () => {
  const report = await runRehearsal({ quiet: true })
  assert.equal(report.failed, 0, report.failures.map((f) => `${f.name}: ${f.detail}`).join('\n'))
})
