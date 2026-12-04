import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const bytes = name => readFile(new URL('../' + name, import.meta.url))
test('资料保留设备差异和台架记录', async () => {
  const d = JSON.parse(await bytes('data/inputs.json'))
  assert.equal(d.leases[0].address,d.leases[1].address)
  assert.notEqual(d.leases[0].device,d.leases[1].device)
  assert(d.traffic[0].overlap[1]>d.traffic[1].range[0])
  assert(d.traffic[2].at>d.switches[2].at)
  assert((await bytes(d.content[0].file)).length>d.traffic[1].range[1])
})
