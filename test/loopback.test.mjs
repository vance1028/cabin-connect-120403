import assert from 'node:assert/strict'
import { createConnection, createServer } from 'node:net'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('本机 TCP 可收取分片后的合成资料',{timeout:2000},async t=>{
  const fixture=await readFile(new URL('../data/inputs.json',import.meta.url))
  const server=createServer(socket=>{
    socket.write(fixture.subarray(0,29))
    socket.end(fixture.subarray(29))
  })
  t.after(()=>server.close())
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const client=createConnection(server.address().port,'127.0.0.1')
  const chunks=[]
  for await(const chunk of client) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks),fixture)
})
