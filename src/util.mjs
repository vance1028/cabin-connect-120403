import { randomBytes } from 'node:crypto'

export const rid = (prefix) => `${prefix}_${randomBytes(6).toString('hex')}`

// ---- 半开区间集合 [s, e)：已排序、已合并的 [[s, e), ...] ----
// 协议约定：HTTP Range 用闭区间；系统内部与台账一律用半开区间。
export function rNorm(list) {
  const sorted = [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out = []
  for (const [s, e] of sorted) {
    if (e <= s) continue
    const last = out[out.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else out.push([s, e])
  }
  return out
}
export const rAdd = (list, s, e) => rNorm([...list, [s, e]])
export const rUnion = (a, b) => rNorm([...a, ...b])
export function rSubtract(a, b) {
  const B = rNorm(b)
  const out = []
  for (const [s, e] of rNorm(a)) {
    let cur = s
    for (const [bs, be] of B) {
      if (be <= cur) continue
      if (bs >= e) break
      if (bs > cur) out.push([cur, Math.min(bs, e)])
      cur = Math.max(cur, be)
      if (cur >= e) break
    }
    if (cur < e) out.push([cur, e])
  }
  return out
}
export function rIntersect(a, b) {
  const out = []
  for (const [s, e] of rNorm(a)) {
    for (const [bs, be] of rNorm(b)) {
      const s2 = Math.max(s, bs)
      const e2 = Math.min(e, be)
      if (e2 > s2) out.push([s2, e2])
    }
  }
  return out
}
export const rTotal = (list) => rNorm(list).reduce((n, [s, e]) => n + (e - s), 0)
export const rCovers = (list, s, e) => e <= s || rTotal(rIntersect(list, [[s, e]])) === e - s

// ---- HTTP ----
export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message ?? code)
    this.status = status
    this.code = code
    this.extra = extra
  }
}
export const httpError = (status, code, message, extra) => new HttpError(status, code, message, extra)

export async function readBody(req, limit = 4 * 1024 * 1024) {
  const chunks = []
  let n = 0
  for await (const c of req) {
    n += c.length
    if (n > limit) throw httpError(413, 'body-too-large', '请求体过大')
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

function compilePath(pattern) {
  const keys = []
  const parts = pattern.split('/').map((p) => {
    if (p.startsWith(':')) {
      keys.push(p.slice(1))
      return '([^/]+)'
    }
    return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  })
  return { rx: new RegExp('^' + parts.join('/') + '$'), keys }
}

// 路由：handler(ctx) 返回 {status, json|buffer, headers, contentType}
// ctx: {req, res, params, query, body(Buffer), json, headers, now 由网关注入}
export function createRouter(onResponse) {
  const routes = []
  const add = (method, pattern, handler) => routes.push({ method, ...compilePath(pattern), handler })
  const dispatch = async (req, res) => {
    const url = new URL(req.url, 'http://cabin.local')
    const query = Object.fromEntries(url.searchParams)
    for (const r of routes) {
      if (r.method !== req.method) continue
      const m = r.rx.exec(url.pathname)
      if (!m) continue
      const params = {}
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]) })
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : Buffer.alloc(0)
      let json = null
      if (body.length && (req.headers['content-type'] ?? '').includes('json')) {
        try { json = JSON.parse(body.toString('utf8')) } catch { throw httpError(400, 'bad-json', '请求体不是合法 JSON') }
      }
      const ctx = { req, res, params, query, body, json, headers: req.headers }
      const out = await r.handler(ctx)
      if (out === null || out === undefined) return send(res, 204, null, {}, onResponse)
      return send(res, out.status ?? 200, out, out.headers ?? {}, onResponse)
    }
    throw httpError(404, 'not-found', `无此路径: ${req.method} ${url.pathname}`)
  }
  return {
    add,
    handler: (req, res) => {
      dispatch(req, res).catch((err) => {
        const e = err instanceof HttpError ? err : httpError(500, 'internal', err.message)
        if (!(err instanceof HttpError)) console.error('[gateway] 未处理异常:', err)
        send(res, e.status, { json: { error: e.code, message: e.message, ...e.extra } }, {}, onResponse)
      })
    },
  }
}

function send(res, status, out, headers, onResponse) {
  let payload = null
  let contentType = null
  if (out && out.json !== undefined) {
    payload = Buffer.from(JSON.stringify(out.json))
    contentType = 'application/json; charset=utf-8'
  } else if (out && out.buffer !== undefined) {
    payload = out.buffer
    contentType = out.contentType ?? 'application/octet-stream'
  }
  const h = { ...(onResponse ? onResponse() : {}), ...headers }
  if (contentType) h['content-type'] = contentType
  if (payload) h['content-length'] = payload.length
  res.writeHead(status, h)
  res.end(payload)
}

// 客户端调用（手机模拟端 / 演练脚本用）
export async function call(base, method, path, { headers = {}, json, body } = {}) {
  const init = { method, headers: { ...headers }, redirect: 'manual' }
  if (json !== undefined) {
    init.body = JSON.stringify(json)
    init.headers['content-type'] = 'application/json'
  } else if (body !== undefined) {
    init.body = body
  }
  const res = await fetch(base + path, init)
  const ct = res.headers.get('content-type') ?? ''
  const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer())
  return { status: res.status, headers: res.headers, body: data }
}
