import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createRouter, httpError, call } from './util.mjs'
import { Clock } from './clock.mjs'
import { loadScenario } from './scenario.mjs'
import { createDomain } from './domain.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PORT = Number(process.env.CABIN_PORT ?? 8080)
const ORIGIN = process.env.CABIN_ORIGIN ?? 'http://127.0.0.1:8090'
const INPUTS = process.env.CABIN_INPUTS ?? `${ROOT}data/inputs.json`
const ADMIN_KEY = process.env.CABIN_ADMIN_KEY ?? 'rehearsal-admin'
const DESK_KEY = process.env.CABIN_DESK_KEY ?? 'rehearsal-desk'

const config = {
  tickMs: 100,
  reportEveryMs: 5000, // 旧出口定期回报间隔（演练中主要由管理端按需 flush）
  connIdleMs: 2000, // 连接空闲多久后关闭（应长于演练中同一连接的相邻请求间隔）
  withholdMs: 6000, // 暂扣等待旧出口核验的期限
  transferTtlMs: 3000,
  handoffTtlMs: 1000,
  challengeTtlMs: 300,
  sigSkewMs: 500,
  planResBytesPerTick: 16, // 套餐保留带宽（每 tick 字节）与过期条件
  planResTtlMs: 1500,
  linkResBytesPerTick: 20, // 链接保留带宽（每 tick 字节）与过期条件
  linkResTtlMs: 600,
  freeWindowMs: 2000, // 免费内容本地配额窗口
  freeQuotaBytes: 120,
  lateReportDelayMs: 50, // 出口恢复后旧来件延迟一拍进入服务台收件箱
  portalUrl: null, // listen 后填入
  flightUrl: null,
}

const scenario = await loadScenario(INPUTS)
const flightBytes = await readFile(`${ROOT}assets/flight.txt`)
const clock = new Clock({ tickMs: config.tickMs })

// 数据面经出口访问合成内容源；控制面（暂停/续发/确认收到）为地面运维直连
async function fetchOrigin({ contentId, s, e }) {
  const res = await fetch(`${ORIGIN}/content/${contentId}`, { headers: { Range: `bytes=${s}-${e - 1}` } })
  if (!res.ok) throw new Error(`origin ${res.status}`)
  return { body: Buffer.from(await res.arrayBuffer()) }
}
async function fetchOriginMeta(contentId) {
  const res = await fetch(`${ORIGIN}/content/${contentId}/meta`)
  if (!res.ok) throw new Error(`origin ${res.status}`)
  return res.json()
}
function notifyOriginAck(ack) {
  // 确认收到：尽力送达，不阻塞计费主流程
  fetch(`${ORIGIN}/control/ack`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ack),
  }).catch(() => {})
}

const domain = createDomain({ scenario, clock, config, fetchOrigin, fetchOriginMeta, notifyOriginAck })
const { S, log } = domain

const requireAdmin = (ctx) => {
  if (ctx.headers['x-admin-key'] !== ADMIN_KEY) throw httpError(401, 'bad-admin-key', '管理端密钥无效')
}
const requireDesk = (ctx) => {
  if (ctx.headers['x-desk-key'] !== DESK_KEY) throw httpError(401, 'bad-desk-key', '服务台密钥无效')
}

// 接入事实（现代终端）：Authorization: Cabin <token>
function factOf(ctx) {
  const auth = ctx.headers.authorization ?? ''
  const m = /^Cabin (.+)$/.exec(auth)
  if (!m) throw httpError(401, 'fact-required', '缺少接入事实（Authorization: Cabin <token>）')
  return domain.authFact(m[1])
}
function optionalFact(ctx) {
  const auth = ctx.headers.authorization ?? ''
  const m = /^Cabin (.+)$/.exec(auth)
  if (!m) return null
  try { return domain.authFact(m[1]) } catch { return null }
}
// 旧终端：门户下发的 cookie；再退到来源地址（模拟源 IP）对应的当前租约
function cookieDevice(ctx) {
  const m = /(?:^|;\s*)cabin=([\w-]+)\.([\w-]+)/.exec(ctx.headers.cookie ?? '')
  return m ? { device: m[1], lease: m[2] } : null
}
function deviceFromAddress(ctx) {
  const addr = ctx.headers['x-cabin-address']
  if (!addr) return null
  const lease = scenario.leaseAt(addr, clock.now)
  return lease ? { device: lease.device, lease } : null
}
// 敏感操作需设备私钥签名（证明持有接入事实对应的密钥）
function requireReqSig(ctx, device) {
  const sig = ctx.headers['x-cabin-sig']
  const ts = ctx.headers['x-cabin-ts']
  if (!sig || ts === undefined) throw httpError(401, 'signature-required', '该操作需要设备签名（X-Cabin-Sig / X-Cabin-Ts）')
  const url = new URL(ctx.req.url, 'http://cabin.local')
  domain.verifyReqSig(device, ctx.req.method, url.pathname, ctx.body, sig, ts)
}

const router = createRouter(() => ({ 'x-cabin-now': clock.now }))
const { add } = router

add('GET', '/health', () => ({ json: { ok: true, now: clock.now } }))
add('GET', '/.well-known/cabin-key', () => ({ json: { publicKey: domain.gw.pub } }))

// ---- 加入网络：挑战-应答，签发可验证的接入事实 ----
add('GET', '/join/challenge', (ctx) => {
  const device = ctx.query.device
  if (!device) throw httpError(400, 'device-required', '缺少 device 参数')
  return { json: domain.challenge(device) }
})
add('POST', '/join', (ctx) => {
  const { device, challenge, signature } = ctx.json ?? {}
  const { token, fact } = domain.join({ device, challenge, signature })
  return { json: { token, fact, capportUrl: '/capport', portalUrl: config.portalUrl } }
})

// ---- CAPPORT（RFC 8908）与旧终端 HTTP 探测流程 ----
add('GET', '/capport', (ctx) => {
  const f = optionalFact(ctx)
  const legacy = f ? null : (cookieDevice(ctx) ?? deviceFromAddress(ctx))
  const device = f?.fact.device ?? legacy?.device ?? null
  return { json: domain.capportFor(device) }
})
const probe = (ctx) => {
  const f = optionalFact(ctx)
  const legacy = f ? null : (cookieDevice(ctx) ?? deviceFromAddress(ctx))
  const device = f?.fact.device ?? legacy?.device ?? null
  const cap = domain.capportFor(device)
  if (cap.captive) {
    return { status: 302, headers: { location: config.portalUrl }, json: { captive: true, portal: config.portalUrl } }
  }
  return { status: 204 }
}
add('GET', '/generate_204', probe)
add('GET', '/hotspot-detect.html', probe)
add('GET', '/portal', () => ({
  buffer: Buffer.from(
    '<html><body><h1>客舱入口</h1><p>到达信息免费：GET /flight</p>' +
    '<p>互联网按量计费：POST /portal/claim {"voucher":"套餐凭据"}（旧终端）或 POST /plans/claim（签名）</p></body></html>',
  ),
  contentType: 'text/html; charset=utf-8',
}))
add('POST', '/portal/claim', (ctx) => {
  const who = cookieDevice(ctx) ?? deviceFromAddress(ctx)
  if (!who) throw httpError(401, 'unknown-terminal', '无法识别终端（需要当前租约）')
  const voucher = ctx.json?.voucher
  const plan = domain.claim(voucher, who.device)
  return {
    json: { plan: plan.id, device: who.device, bookedBytes: plan.bookedBytes, due: plan.due },
    headers: { 'set-cookie': `cabin=${who.device}.${who.lease?.lease ?? ''}; Path=/` },
  }
})

// ---- 套餐：领取、本人确认交接 ----
add('POST', '/plans/claim', (ctx) => {
  const { fact } = factOf(ctx)
  requireReqSig(ctx, fact.device)
  const plan = domain.claim(ctx.json?.voucher, fact.device)
  return { json: { plan: plan.id, bookedBytes: plan.bookedBytes, due: plan.due, holders: plan.holders } }
})
add('POST', '/plans/:id/handoff/request', (ctx) => {
  const { fact } = factOf(ctx)
  requireReqSig(ctx, fact.device)
  const h = domain.handoffRequest(ctx.params.id, ctx.json?.voucher, fact.device)
  return { json: { handoff: h.id, plan: h.planId, status: h.status, expiresAt: h.expiresAt } }
})
add('POST', '/plans/:id/handoff/confirm', (ctx) => {
  const { fact } = factOf(ctx)
  requireReqSig(ctx, fact.device)
  const h = domain.handoffConfirm(ctx.params.id, ctx.json?.handoff, { byDevice: fact.device, mode: ctx.json?.mode })
  return { json: { handoff: h.id, plan: h.planId, device: h.device, mode: h.mode } }
})

// ---- 旅客状态：免费内容何时可用、外网余量、哪次中断可续 ----
add('GET', '/account/status', (ctx) => {
  const f = optionalFact(ctx)
  const legacy = f ? null : cookieDevice(ctx)
  const device = f?.fact.device ?? legacy?.device
  if (!device) throw httpError(401, 'fact-required', '需要接入事实或门户 cookie')
  return { json: domain.statusFor(device) }
})

// ---- 免费到达信息：机上数据提供，本地配额与外网出口分别核对 ----
add('GET', '/flight', (ctx) => {
  const f = optionalFact(ctx)
  const legacy = f ? null : (cookieDevice(ctx) ?? deviceFromAddress(ctx))
  const leaseId = f?.fact.lease ?? legacy?.lease?.lease ?? legacy?.lease
  if (!leaseId) throw httpError(401, 'unknown-terminal', '无法识别终端（需要接入事实、cookie 或当前租约地址）')
  const q = domain.freeQuota(leaseId, flightBytes.length)
  return {
    buffer: flightBytes,
    contentType: 'text/plain; charset=utf-8',
    headers: { 'x-free-remaining': q.remaining, 'x-free-reset': q.resetAt },
  }
})

// ---- 互联网内容：经当前出口按 Range 访问合成内容源 ----
add('GET', '/content/:id/meta', async (ctx) => {
  factOf(ctx)
  return { json: await domain.getMeta(ctx.params.id) }
})
add('GET', '/content/:id', async (ctx) => {
  const { fact } = factOf(ctx)
  const range = ctx.headers.range
  const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null
  if (!m) throw httpError(400, 'range-required', '互联网内容按 Range（闭区间）访问，如 Range: bytes=20-39')
  const planId = ctx.query.plan ?? Object.values(domain.S.plans).find((p) => p.holders.includes(fact.device) && p.state === 'active')?.id
  const out = await domain.contentRange({
    device: fact.device,
    planId,
    contentId: ctx.params.id,
    s: Number(m[1]),
    eClosed: m[2] === '' ? null : Number(m[2]),
  })
  return {
    status: 206,
    buffer: out.body,
    contentType: 'application/octet-stream',
    headers: {
      'content-range': `bytes ${out.range[0]}-${out.range[1] - 1}/${out.meta.size}`,
      'x-content-version': out.version,
      'x-exit': out.exit.id,
      'x-connection': out.conn.id,
      'x-charged-bytes': out.chargedBytes,
      'x-free-bytes': out.freeBytes,
      'x-plan-available': out.planAvailable,
    },
  }
})
add('POST', '/content/:id/ack', async (ctx) => {
  const { fact } = factOf(ctx)
  const { plan, version, ranges } = ctx.json ?? {}
  const out = await domain.ack({ device: fact.device, planId: plan, contentId: ctx.params.id, version, ranges })
  return { json: { confirmed: out.confirmed } }
})
add('POST', '/transfers/:id/resume', (ctx) => {
  const { fact } = factOf(ctx)
  const t = domain.S.transfers[ctx.params.id]
  if (!t) throw httpError(404, 'unknown-transfer', '中断记录不存在或已过期')
  return { json: { transfer: t.id, ...domain.resumeDecision(t, fact.device), rangesHalfOpen: true } }
})
add('POST', '/connections/:id/close', (ctx) => {
  const { fact } = factOf(ctx)
  const conn = domain.S.connections[ctx.params.id]
  if (!conn || conn.device !== fact.device) throw httpError(404, 'unknown-connection', '连接不存在')
  if (conn.state === 'open') {
    conn.state = 'closed'
    log('CONNECTION_CLOSE', { connection: conn.id, reason: 'client-close' })
    const exit = domain.S.exits[conn.path]
    if (conn.mode === 'connection-counters' && exit.online && conn.deliveredCum > conn.reportedCum) {
      domain.flushReports(conn.path)
    }
  }
  return { json: { connection: conn.id, state: conn.state } }
})

// ---- 管理端（台架控制）----
add('POST', '/admin/devices', (ctx) => {
  requireAdmin(ctx)
  const { device, mac, publicKey } = ctx.json ?? {}
  return { json: domain.enroll({ device, mac, publicKey }) }
})
add('POST', '/admin/clock', (ctx) => {
  requireAdmin(ctx)
  const to = ctx.json?.to ?? (clock.now + (ctx.json?.advance ?? 0))
  const before = S.ledger.length
  const events = clock.advance(to)
  return { json: { now: clock.now, events, ledger: S.ledger.slice(before) } }
})
add('GET', '/admin/state', (ctx) => {
  requireAdmin(ctx)
  return { json: { now: clock.now, activePath: S.activePath, state: S } }
})
add('POST', '/admin/exits/:id/online', (ctx) => {
  requireAdmin(ctx)
  const events = domain.setOnline(ctx.params.id, ctx.json?.online !== false)
  return { json: { now: clock.now, events, activePath: S.activePath } }
})
add('POST', '/admin/exits/:id/flush', (ctx) => {
  requireAdmin(ctx)
  return { json: { emitted: domain.flushReports(ctx.params.id) } }
})
add('POST', '/admin/active-path', (ctx) => {
  requireAdmin(ctx)
  const exit = S.exits[ctx.json?.path]
  if (!exit || !exit.online) throw httpError(409, 'exit-offline', '目标出口不在线')
  S.activePath = exit.id
  log('PATH_ACTIVE', { path: exit.id, by: 'admin' })
  return { json: { activePath: S.activePath } }
})

// ---- 服务台 ----
add('POST', '/desk/vouchers', (ctx) => {
  requireDesk(ctx)
  return { json: domain.issueVoucher(ctx.json?.planId) }
})
add('GET', '/desk/plans/:code', (ctx) => {
  requireDesk(ctx)
  return { json: domain.dossier(ctx.params.code) }
})
add('GET', '/desk/late-reports', (ctx) => {
  requireDesk(ctx)
  return { json: { lateReports: S.lateReports } }
})
add('POST', '/desk/reconcile', async (ctx) => {
  requireDesk(ctx)
  return { json: { results: await domain.reconcile(ctx.json?.reportId ?? null) } }
})
add('POST', '/desk/handoff/:id/confirm', (ctx) => {
  requireDesk(ctx)
  const h = S.handoffs[ctx.params.id]
  if (!h) throw httpError(404, 'bad-handoff', '交接请求不存在')
  const out = domain.handoffConfirm(h.planId, h.id, { byDesk: true, mode: ctx.json?.mode })
  return { json: { handoff: out.id, plan: out.planId, device: out.device } }
})
add('GET', '/desk/ledger', (ctx) => {
  requireDesk(ctx)
  let rows = S.ledger
  if (ctx.query.plan) rows = rows.filter((e) => e.plan === ctx.query.plan)
  if (ctx.query.type) rows = rows.filter((e) => e.type === ctx.query.type)
  return { json: { ledger: rows } }
})
add('GET', '/desk/exits', (ctx) => {
  requireDesk(ctx)
  return { json: { activePath: S.activePath, exits: S.exits, connections: S.connections } }
})

const server = createServer(router.handler)
server.listen(PORT, '127.0.0.1', () => {
  const port = server.address().port
  config.portalUrl = `http://127.0.0.1:${port}/portal`
  config.flightUrl = `http://127.0.0.1:${port}/flight`
  console.log(`READY ${port}`)
})
