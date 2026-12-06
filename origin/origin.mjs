import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

// 合成内容源（地面侧独立进程）：按 Range（闭区间）提供内容，
// 切换期间可以真的暂停、续发，并接收网关送来的“确认收到”。
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PORT = Number(process.env.ORIGIN_PORT ?? 8090)

const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 12)

// 合成内容：map-A 来自台架素材；pkg-demo 为确定生成的较大内容
let pkg = ''
for (let i = 0; pkg.length < 200; i++) pkg += `pkg-demo-${String(i).padStart(3, '0')}\n`
const contents = new Map()
contents.set('pkg-demo', Buffer.from(pkg.slice(0, 200)))
contents.set('map-A', await readFile(`${ROOT}assets/ground-map.txt`))

const meta = new Map([...contents].map(([id, buf]) => [id, { id, size: buf.length, version: sha(buf) }]))

const state = {
  paused: false,
  acks: [], // 网关确认收到的记录（内容版次 + 实际范围）
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://origin.local')
  const json = (code, obj) => {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
    res.end(body)
  }
  try {
    const metaMatch = /^\/content\/([\w-]+)\/meta$/.exec(url.pathname)
    const contentMatch = /^\/content\/([\w-]+)$/.exec(url.pathname)

    if (req.method === 'GET' && url.pathname === '/health') return json(200, { ok: true, paused: state.paused })
    if (req.method === 'GET' && url.pathname === '/control/state') {
      return json(200, {
        paused: state.paused,
        contents: Object.fromEntries(meta),
        acks: state.acks,
      })
    }
    if (req.method === 'POST' && url.pathname === '/control/pause') {
      state.paused = true
      return json(200, { paused: true })
    }
    if (req.method === 'POST' && url.pathname === '/control/resume') {
      state.paused = false
      return json(200, { paused: false })
    }
    if (req.method === 'POST' && url.pathname === '/control/ack') {
      let body = ''
      for await (const c of req) body += c
      const ack = JSON.parse(body || '{}')
      state.acks.push(ack)
      return json(200, { stored: state.acks.length })
    }
    if (req.method === 'GET' && metaMatch) {
      const m = meta.get(metaMatch[1])
      if (!m) return json(404, { error: 'unknown-content' })
      return json(200, m)
    }
    if (req.method === 'GET' && contentMatch) {
      if (state.paused) return json(503, { error: 'origin-paused', message: '内容源已暂停（演练控制）' })
      const id = contentMatch[1]
      const buf = contents.get(id)
      if (!buf) return json(404, { error: 'unknown-content' })
      const m = meta.get(id)
      const range = req.headers.range
      const r = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null
      if (!r) {
        res.writeHead(200, { 'content-length': buf.length, 'x-content-version': m.version })
        return res.end(buf)
      }
      const s = Number(r[1])
      const e = r[2] === '' ? buf.length - 1 : Math.min(Number(r[2]), buf.length - 1) // 闭区间
      if (s > e || s >= buf.length) return json(416, { error: 'bad-range' })
      const part = buf.subarray(s, e + 1)
      res.writeHead(206, {
        'content-length': part.length,
        'content-range': `bytes ${s}-${e}/${buf.length}`,
        'x-content-version': m.version,
      })
      return res.end(part)
    }
    return json(404, { error: 'not-found' })
  } catch (err) {
    return json(500, { error: 'internal', message: err.message })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`READY ${server.address().port}`)
})
