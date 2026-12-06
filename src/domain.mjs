import { genKeys, sign, verify, sha256hex, b64u } from './crypto.mjs'
import { httpError, rAdd, rUnion, rSubtract, rIntersect, rTotal, rNorm, rid } from './util.mjs'

// 机上网关的领域核心：接入事实、套餐账、双出口交付、暂扣/对账、免费配额、续传判定。
// 所有时间都来自注入的虚拟时钟（与信息台同一时钟），保证演练确定可重放。
export function createDomain({ scenario, clock, config, fetchOrigin, fetchOriginMeta, notifyOriginAck }) {
  const gw = genKeys() // 网关签名密钥（台架每次启动重新生成）

  const S = {
    devices: {}, // device -> {device, mac, publicKey}
    challenges: {}, // challenge -> {device, expiresAt}
    sessions: {}, // sessionId -> {id, device, lease, address, expiresAt}
    plans: {}, // planId -> plan
    handoffs: {}, // handoffId -> {id, planId, device, status, expiresAt}
    exits: {}, // pathId -> exit
    connections: {}, // connId -> conn
    withholds: {}, // withholdId -> w
    transfers: {}, // transferId -> t
    lateReports: [], // 出口恢复后收到的旧来件（待服务台对账）
    ledger: [],
    free: {}, // leaseId -> {windowStart, used}
    metaCache: {}, // contentId -> {size, version}
    activePath: null,
    seq: { conn: 0, withhold: 0, transfer: 0, handoff: 0, report: 0 },
  }

  const log = (type, fields) => {
    const e = { seq: S.ledger.length + 1, at: clock.now, type, ...fields }
    S.ledger.push(e)
    return e
  }

  // ---------- 套餐 ----------
  for (const p of scenario.plans) {
    S.plans[p.id] = {
      id: p.id,
      bookedBytes: p.bookedBytes,
      due: p.due,
      state: 'inactive', // inactive -> active -> expired
      code: null, // 稳定套餐凭据：只能由服务台签发、旅客领取
      holders: [], // 已授权设备（本人确认后可交给另一设备）
      confirmed: {}, // contentKey -> 半开区间集合（已确认交付）
      confirmedBytes: 0,
      confirms: [], // {key, fresh, dup, via, at}
      withholds: [], // withholdId 列表
      terminalFacts: [], // 终端回报的资源接收事实（版次+实际范围），用于服务台核对
      reservations: {}, // pathId -> {bytesPerTick, until}
    }
  }

  const planByCode = (code) => Object.values(S.plans).find((p) => p.code === code) ?? null
  const planOf = (planId) => S.plans[planId] ?? null

  function planPending(plan) {
    let inflight = 0
    let unacked = 0
    for (const c of Object.values(S.connections)) {
      if (c.plan !== plan.id || c.state !== 'open') continue
      if (c.mode === 'connection-counters') inflight += c.deliveredCum - c.reportedCum
      else unacked += rTotal(Object.values(c.unacked).flat())
    }
    const withheld = plan.withholds
      .map((id) => S.withholds[id])
      .filter((w) => w && w.status === 'held')
      .reduce((n, w) => n + w.bytes, 0)
    return { inflight, unacked, withheld, total: inflight + unacked + withheld }
  }

  const planAvailable = (plan) => plan.bookedBytes - plan.confirmedBytes - planPending(plan).total

  const planUsable = (plan) => plan && plan.state === 'active' && plan.due > clock.now

  // 确认交付：同一片段（内容版次+范围）只占用一次套餐，重复部分去重释放
  function confirmRanges(plan, key, ranges, via) {
    const have = plan.confirmed[key] ?? []
    const fresh = rSubtract(ranges, have)
    const dup = rIntersect(ranges, have)
    plan.confirmed[key] = rUnion(have, ranges)
    plan.confirmedBytes += rTotal(fresh)
    const rec = { key, ranges: rNorm(ranges), fresh, dup, via, at: clock.now }
    plan.confirms.push(rec)
    log('CONFIRM', {
      plan: plan.id, key, via,
      freshBytes: rTotal(fresh), dupBytes: rTotal(dup), fresh, dup,
    })
    return rec
  }

  // ---------- 出口（地面路径） ----------
  // 初始在线状态由切换表推导：首个切换事件为 offline 则此前在线，反之亦然。
  scenario.paths.forEach((p, i) => {
    const first = scenario.switches.filter((s) => s.path === p.id).sort((a, b) => a.at - b.at)[0]
    const online = first ? !first.online : true
    S.exits[p.id] = {
      id: p.id,
      mode: p.mode, // connection-counters(旧) | piece-acks(新)
      bytesPerTick: p.bytesPerTick,
      online,
      onlinedAt: online ? 0 : -1,
      boot: `b${i + 1}`,
      budget: p.bytesPerTick,
    }
    if (online && (!S.activePath || S.exits[S.activePath].onlinedAt < 0)) S.activePath = p.id
    if (online && S.activePath === null) S.activePath = p.id
  })
  // 初始在线路径取“最近上线”者
  {
    const onlinePaths = Object.values(S.exits).filter((e) => e.online)
    S.activePath = onlinePaths.sort((a, b) => b.onlinedAt - a.onlinedAt)[0]?.id ?? null
  }
  for (const sw of scenario.switches) {
    clock.at(sw.at, `switch:${sw.path}`, () => setOnline(sw.path, sw.online))
  }

  function recomputeActive() {
    const cur = S.activePath ? S.exits[S.activePath] : null
    if (cur && cur.online) return
    const online = Object.values(S.exits).filter((e) => e.online).sort((a, b) => b.onlinedAt - a.onlinedAt)
    S.activePath = online[0]?.id ?? null
    log('PATH_ACTIVE', { path: S.activePath })
  }

  function setOnline(pathId, online) {
    const exit = S.exits[pathId]
    if (!exit || exit.online === online) return []
    exit.online = online
    if (online) {
      exit.onlinedAt = clock.now
      log('EXIT_ONLINE', { path: pathId })
      // 旧出口恢复：把冻结连接的最终累计量作为“迟到来件”交给服务台对账（延迟一拍送达）
      for (const c of Object.values(S.connections)) {
        if (c.path !== pathId || c.state !== 'frozen') continue
        c.state = 'closed-late'
        const record = {
          path: c.path, boot: c.boot, connection: c.id, lease: c.lease, plan: c.plan,
          contentId: c.mainContentId(), cumulative: c.deliveredCum, final: true,
        }
        clock.at(clock.now + config.lateReportDelayMs, `late:${c.id}`, () => {
          const report = { id: `r${++S.seq.report}`, record: { ...record, at: clock.now }, status: 'pending', receivedAt: clock.now }
          S.lateReports.push(report)
          log('LATE_REPORT', { report: report.id, ...report.record })
          return [`旧来件到达 ${report.id} (${c.id} cumulative=${record.cumulative})`]
        })
      }
    } else {
      log('EXIT_OFFLINE', { path: pathId })
      // 出口突然断开：在途连接冻结，已发未报的字节转为暂扣（待旧出口核验）
      for (const c of Object.values(S.connections)) {
        if (c.path !== pathId || c.state !== 'open') continue
        c.state = 'frozen'
        log('CONNECTION_FROZEN', { connection: c.id, path: pathId, plan: c.plan })
        if (c.mode === 'connection-counters' && c.deliveredCum > c.reportedCum) {
          const ranges = prefixDiff(c.grants, c.reportedCum, c.deliveredCum)
          createWithhold(c, ranges)
        } else if (c.mode === 'piece-acks') {
          const pending = Object.entries(c.unacked).filter(([, r]) => rTotal(r) > 0)
          if (pending.length) createWithhold(c, Object.fromEntries(pending))
        }
      }
    }
    recomputeActive()
    return [`出口 ${pathId} ${online ? '上线' : '断开'}`]
  }

  function createWithhold(conn, rangesByKey) {
    const plan = S.plans[conn.plan]
    const bytes = Object.values(rangesByKey).reduce((n, r) => n + rTotal(r), 0)
    const w = {
      id: `w${++S.seq.withhold}`,
      plan: plan.id,
      connection: conn.id,
      lease: conn.lease,
      mode: conn.mode,
      ranges: rangesByKey,
      bytes,
      createdAt: clock.now,
      deadline: clock.now + config.withholdMs,
      status: 'held', // held -> settled | released
      confirmedPart: 0,
      releasedPart: 0,
    }
    S.withholds[w.id] = w
    plan.withholds.push(w.id)
    conn.withholdId = w.id
    log('WITHHOLD', { withhold: w.id, plan: plan.id, connection: conn.id, bytes, ranges: rangesByKey, deadline: w.deadline })
    return w
  }

  function releaseWithhold(w, reason) {
    if (w.status !== 'held') return
    w.status = 'released'
    w.releasedPart = w.bytes - w.confirmedPart
    log('RELEASE', { withhold: w.id, plan: w.plan, connection: w.connection, bytes: w.releasedPart, reason })
  }

  // 旧出口的连接授予日志：cumulative 前缀映射回各内容的字节范围
  function prefixRanges(grants, cumBytes) {
    const out = {}
    let remaining = cumBytes
    for (const g of grants) {
      if (remaining <= 0) break
      const take = Math.min(remaining, g.e - g.s)
      if (take > 0) out[g.key] = rAdd(out[g.key] ?? [], g.s, g.s + take)
      remaining -= take
    }
    return out
  }
  function prefixDiff(grants, fromCum, toCum) {
    const a = prefixRanges(grants, fromCum)
    const b = prefixRanges(grants, toCum)
    const out = {}
    for (const [key, ranges] of Object.entries(b)) out[key] = rSubtract(ranges, a[key] ?? [])
    return out
  }

  // ---------- 连接（传输连接期） ----------
  function openConnection(exit, { plan, device, lease }) {
    // 新出口只在实有容量内接续：套餐与链接各自的保留带宽 + 过期条件
    const planRes = config.planResBytesPerTick
    const linkRes = config.linkResBytesPerTick
    let used = 0
    for (const p of Object.values(S.plans)) {
      const r = p.reservations[exit.id]
      if (r && r.until > clock.now) used += r.bytesPerTick
    }
    for (const c of Object.values(S.connections)) {
      if (c.path === exit.id && c.state === 'open' && c.linkResUntil > clock.now) used += config.linkResBytesPerTick
    }
    const hasPlanRes = plan.reservations[exit.id] && plan.reservations[exit.id].until > clock.now
    const need = (hasPlanRes ? 0 : planRes) + linkRes
    if (used + need > exit.bytesPerTick) {
      log('CAPACITY_REFUSED', { path: exit.id, plan: plan.id, used, need, bytesPerTick: exit.bytesPerTick })
      throw httpError(429, 'path-reserved', `出口 ${exit.id} 实有容量不足：已保留 ${used}，需要 ${need}，容量 ${exit.bytesPerTick}`, {
        used, need, bytesPerTick: exit.bytesPerTick,
      })
    }
    const conn = {
      id: `c${++S.seq.conn}`,
      path: exit.id,
      mode: exit.mode,
      boot: exit.boot,
      plan: plan.id,
      device,
      lease: lease.lease,
      grants: [],
      deliveredCum: 0,
      reportedCum: 0,
      unacked: {}, // 新出口：已交付待终端确认 contentKey -> ranges
      state: 'open',
      openedAt: clock.now,
      lastActivity: clock.now,
      linkResUntil: clock.now + config.linkResTtlMs,
      withholdId: null,
      mainContentId: () => conn.grants[0]?.contentId ?? null,
    }
    S.connections[conn.id] = conn
    plan.reservations[exit.id] = { bytesPerTick: planRes, until: clock.now + config.planResTtlMs }
    log('CONNECTION_OPEN', { connection: conn.id, path: exit.id, plan: plan.id, device, lease: lease.lease })
    return conn
  }

  function findConnection(plan, device, pathId) {
    return Object.values(S.connections).find(
      (c) => c.plan === plan.id && c.device === device && c.path === pathId && c.state === 'open',
    ) ?? null
  }

  // ---------- 设备与接入事实 ----------
  function enroll({ device, mac, publicKey }) {
    S.devices[device] = { device, mac, publicKey }
    log('DEVICE_ENROLLED', { device, mac })
    return S.devices[device]
  }

  function challenge(device) {
    const d = S.devices[device]
    if (!d) throw httpError(404, 'unknown-device', `设备未登记: ${device}`)
    const c = rid('chal')
    S.challenges[c] = { device, expiresAt: clock.now + config.challengeTtlMs }
    return { challenge: c, expiresAt: S.challenges[c].expiresAt }
  }

  // 设备加入网络：须提供可验证的接入事实（登记公钥 + 挑战应答签名）
  function join({ device, challenge: chal, signature }) {
    const d = S.devices[device]
    if (!d) throw httpError(404, 'unknown-device', `设备未登记: ${device}`)
    const ch = S.challenges[chal]
    if (!ch || ch.device !== device || ch.expiresAt <= clock.now) throw httpError(401, 'bad-challenge', '挑战无效或已过期')
    if (!verify(d.publicKey, `${device}|${chal}`, signature)) throw httpError(401, 'bad-signature', '接入事实验签失败')
    delete S.challenges[chal]
    const lease = scenario.leaseFor(device, clock.now)
    if (!lease) throw httpError(409, 'no-active-lease', `设备 ${device} 在当前时刻没有有效租约`)
    const session = { id: rid('sess'), device, lease: lease.lease, address: lease.address, expiresAt: lease.to }
    S.sessions[session.id] = session
    const fact = { v: 1, session: session.id, device, lease: lease.lease, address: lease.address, iat: clock.now, exp: lease.to }
    const payload = JSON.stringify(fact)
    const token = `${b64u(payload)}.${sign(gw.priv, payload)}`
    log('ACCESS_FACT', { device, lease: lease.lease, address: lease.address, session: session.id, exp: lease.to })
    return { token, fact, session }
  }

  function authFact(token) {
    if (!token) throw httpError(401, 'fact-required', '缺少接入事实')
    const [payloadB64, sig] = String(token).split('.')
    let fact
    try { fact = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) } catch {
      throw httpError(401, 'bad-fact', '接入事实无法解析')
    }
    if (!verify(gw.pub, JSON.stringify(fact), sig)) throw httpError(401, 'bad-fact', '接入事实验签失败')
    const session = S.sessions[fact.session]
    if (!session) throw httpError(401, 'session-ended', '接入会话已结束')
    if (session.expiresAt <= clock.now) throw httpError(401, 'lease-ended', `租约 ${session.lease} 已到期，请重新加入`)
    return { fact, session }
  }

  // 敏感操作（领取/交接）需设备私钥对请求签名，证明持有接入事实对应的密钥
  function verifyReqSig(device, method, path, body, sig, ts) {
    const d = S.devices[device]
    if (!d) throw httpError(401, 'unknown-device', '设备未登记')
    if (Math.abs(Number(ts) - clock.now) > config.sigSkewMs) {
      throw httpError(401, 'stale-signature', `签名时间偏差过大: 终端 ${ts} vs 网关 ${clock.now}`)
    }
    const data = `${method}\n${path}\n${sha256hex(body ?? Buffer.alloc(0))}\n${ts}`
    if (!verify(d.publicKey, data, sig)) throw httpError(401, 'bad-signature', '请求签名无效')
  }

  // ---------- 套餐：领取与交接 ----------
  function issueVoucher(planId) {
    const plan = planOf(planId)
    if (!plan) throw httpError(404, 'unknown-plan', `未知套餐: ${planId}`)
    if (!plan.code) {
      plan.code = `QX-${planId}-${sha256hex(planId + gw.pub).slice(0, 6).toUpperCase()}`
      log('VOUCHER_ISSUED', { plan: planId, code: plan.code })
    }
    return { planId, code: plan.code }
  }

  function claim(code, device) {
    const plan = planByCode(code)
    if (!plan) throw httpError(404, 'bad-voucher', '套餐凭据无效')
    if (plan.state === 'expired' || plan.due <= clock.now) throw httpError(403, 'plan-expired', `套餐 ${plan.id} 已过期`)
    if (plan.state === 'active' && !plan.holders.includes(device)) {
      throw httpError(409, 'already-claimed', `套餐 ${plan.id} 已被领取，请走交接流程`, { planId: plan.id })
    }
    if (plan.state === 'inactive') {
      plan.state = 'active'
      plan.holders = [device]
      log('PLAN_CLAIMED', { plan: plan.id, device, bookedBytes: plan.bookedBytes, due: plan.due })
    }
    return plan
  }

  function handoffRequest(planId, code, device) {
    const plan = planOf(planId)
    if (!plan || plan.code !== code) throw httpError(404, 'bad-voucher', '套餐凭据无效')
    if (!planUsable(plan)) throw httpError(403, 'plan-expired', `套餐 ${planId} 不可用`)
    if (plan.holders.includes(device)) throw httpError(409, 'already-holder', '该设备已持有此套餐')
    const h = { id: `h${++S.seq.handoff}`, planId, device, status: 'pending', expiresAt: clock.now + config.handoffTtlMs }
    S.handoffs[h.id] = h
    log('HANDOFF_REQUEST', { handoff: h.id, plan: planId, device })
    return h
  }

  function handoffConfirm(planId, handoffId, { byDevice = null, byDesk = false, mode = 'share' } = {}) {
    const plan = planOf(planId)
    const h = S.handoffs[handoffId]
    if (!plan || !h || h.planId !== planId || h.status !== 'pending') throw httpError(404, 'bad-handoff', '交接请求不存在或已处理')
    if (h.expiresAt <= clock.now) throw httpError(410, 'handoff-expired', '交接请求已过期')
    if (!byDesk && !plan.holders.includes(byDevice)) throw httpError(403, 'not-owner', '只有套餐当前持有人（本人）或服务台可以确认交接')
    if (mode === 'move') plan.holders = [h.device]
    else plan.holders = [...new Set([...plan.holders, h.device])]
    h.status = 'confirmed'
    h.mode = mode
    log('HANDOFF_CONFIRM', { handoff: h.id, plan: planId, device: h.device, mode, by: byDesk ? 'desk' : byDevice })
    return h
  }

  // ---------- 内容交付 ----------
  async function getMeta(contentId) {
    const cached = S.metaCache[contentId]
    if (cached) return cached
    let meta
    try {
      meta = await fetchOriginMeta(contentId)
    } catch (err) {
      throw httpError(503, 'origin-unavailable', `合成内容源不可达: ${err.message}`)
    }
    S.metaCache[contentId] = meta
    return meta
  }

  const contentKeyOf = (contentId, version) => `${contentId}@${version}`

  // 一笔访问传到一半是否继续：结合旧出口掌握的投递范围、套餐剩余与实际使用者判断
  function resumeDecision(transfer, device) {
    const plan = S.plans[transfer.planId]
    if (!plan.holders.includes(device)) return { decision: 'deny', reason: 'not-plan-user', message: '该设备不是此套餐的授权使用者' }
    if (!planUsable(plan)) return { decision: 'deny', reason: 'plan-expired', message: '套餐已过期或不可用' }
    const key = contentKeyOf(transfer.contentId, transfer.version)
    const confirmed = plan.confirmed[key] ?? []
    const toFetch = transfer.failedRanges
    const already = rIntersect(toFetch, confirmed)
    const remaining = rSubtract(toFetch, confirmed)
    if (rTotal(remaining) === 0) {
      return { decision: 'already-complete', toFetch, freeRanges: already, chargedRanges: [], chargedBytes: 0 }
    }
    // 旧出口已掌握（暂扣中）的投递范围：续传后若旧回报确认，会自动去重释放
    const heldRanges = plan.withholds.map((id) => S.withholds[id]).filter((w) => w && w.status === 'held')
      .reduce((acc, w) => rUnion(acc, w.ranges[key] ?? []), [])
    const oldPathPending = rIntersect(remaining, heldRanges)
    const need = rTotal(remaining)
    const available = planAvailable(plan)
    if (available < need) {
      return {
        decision: 'deny', reason: 'insufficient-verifiable-remaining',
        message: `可核实的套餐余量不足：需 ${need} 字节，可用 ${available}（旧出口尚有 ${rTotal(oldPathPending)} 字节待核验）`,
        toFetch, freeRanges: already, chargedRanges: remaining, chargedBytes: need, available, oldPathPending,
      }
    }
    if (!S.activePath) {
      return { decision: 'wait', reason: 'no-active-path', toFetch, freeRanges: already, chargedRanges: remaining, chargedBytes: need, oldPathPending }
    }
    return { decision: 'continue', toFetch, freeRanges: already, chargedRanges: remaining, chargedBytes: need, available, oldPathPending }
  }

  function recordTransfer(plan, device, contentId, version, failedRanges, reason) {
    const t = {
      id: `x${++S.seq.transfer}`,
      planId: plan.id,
      device,
      contentId,
      version,
      failedRanges,
      reason,
      at: clock.now,
      expiresAt: Math.min(plan.due, clock.now + config.transferTtlMs),
    }
    S.transfers[t.id] = t
    log('TRANSFER_INTERRUPT', { transfer: t.id, plan: plan.id, device, contentId, ranges: failedRanges, reason })
    return t
  }

  // 内容 Range 请求（闭区间进，内部转半开区间）
  async function contentRange({ device, planId, contentId, s, eClosed }) {
    const plan = planOf(planId)
    if (!plan) throw httpError(404, 'unknown-plan', `未知套餐: ${planId}`)
    if (!planUsable(plan)) throw httpError(403, 'plan-expired', `套餐 ${planId} 已过期或不可用`)
    if (!plan.holders.includes(device)) throw httpError(403, 'not-plan-user', '该设备未获此套餐授权')
    const meta = await getMeta(contentId)
    const size = meta.size
    const s0 = s ?? 0
    const e0 = eClosed == null ? size : Math.min(eClosed + 1, size) // 半开终点
    if (s0 < 0 || e0 > size || e0 <= s0) throw httpError(416, 'bad-range', `范围无效: ${s0}-${eClosed}（内容共 ${size} 字节）`)
    const key = contentKeyOf(contentId, meta.version)
    const requested = [[s0, e0]]
    const confirmed = plan.confirmed[key] ?? []
    const chargeable = rSubtract(requested, confirmed) // 已确认交付过的片段不再占用套餐
    const need = rTotal(chargeable)
    const freeBytes = e0 - s0 - need
    const available = planAvailable(plan)
    if (available < need) {
      throw httpError(403, 'quota-exceeded', `套餐可核实余量不足：需 ${need}，可用 ${available}`, { need, available })
    }
    const exit = S.activePath ? S.exits[S.activePath] : null
    const fail = (status, code, message) => {
      const t = recordTransfer(plan, device, contentId, meta.version, requested, code)
      throw httpError(status, code, message, { transfer: t.id })
    }
    if (!exit || !exit.online) fail(503, 'exit-offline', '当前没有可用的地面出口')
    let conn = findConnection(plan, device, exit.id)
    if (!conn) {
      conn = openConnection(exit, { plan, device, lease: scenario.leaseFor(device, clock.now) ?? { lease: 'none' } })
    }
    const bytes = e0 - s0
    if (exit.budget < bytes) {
      throw httpError(429, 'tick-capacity', `本 tick 出口容量不足：需 ${bytes}，余 ${exit.budget}，下一 tick 重试`, {
        need: bytes, budget: exit.budget, tickMs: config.tickMs,
      })
    }
    let fetched
    try {
      fetched = await fetchOrigin({ contentId, s: s0, e: e0 })
    } catch (err) {
      fail(503, 'origin-unavailable', `合成内容源不可达: ${err.message}`)
    }
    // 交付成功：记录授予、消耗本 tick 配额、刷新保留
    exit.budget -= bytes
    conn.grants.push({ key, contentId, s: s0, e: e0 })
    conn.deliveredCum += bytes
    conn.lastActivity = clock.now
    conn.linkResUntil = clock.now + config.linkResTtlMs
    plan.reservations[exit.id] = { bytesPerTick: config.planResBytesPerTick, until: clock.now + config.planResTtlMs }
    if (conn.mode === 'piece-acks') conn.unacked[key] = rAdd(conn.unacked[key] ?? [], s0, e0)
    log('GRANT', {
      connection: conn.id, path: exit.id, plan: plan.id, device, key,
      range: [s0, e0], bytes, chargedEstimate: need, freeBytes,
    })
    return {
      conn, exit, key, meta,
      body: fetched.body,
      version: meta.version,
      chargedBytes: need,
      freeBytes,
      planAvailable: planAvailable(plan) - 0, // 交付后（确认前）口径
      range: [s0, e0],
    }
  }

  // 终端回报资源接收事实（同一内容版次与实际范围）。
  // 新出口：据此提交 piece-ack（contentId、range、terminalAck）并确认计费；
  // 旧出口：只作服务台核对依据，计费仍等连接期累计回报。
  function ack({ device, planId, contentId, version, ranges }) {
    const plan = planOf(planId)
    if (!plan) throw httpError(404, 'unknown-plan', `未知套餐: ${planId}`)
    if (!plan.holders.includes(device)) throw httpError(403, 'not-plan-user', '该设备未获此套餐授权')
    const key = contentKeyOf(contentId, version)
    plan.terminalFacts.push({ device, key, ranges, at: clock.now })
    log('TERMINAL_FACT', { plan: plan.id, device, key, ranges })
    const confirmedNow = []
    // 在线的新出口连接：终端确认 -> piece-ack
    for (const conn of Object.values(S.connections)) {
      if (conn.plan !== plan.id || conn.mode !== 'piece-acks') continue
      const pending = conn.unacked[key]
      if (!pending || rTotal(pending) === 0) continue
      if (conn.state !== 'open') continue
      const hit = rIntersect(pending, ranges)
      if (rTotal(hit) === 0) continue
      conn.unacked[key] = rSubtract(pending, ranges)
      confirmRanges(plan, key, hit, { kind: 'piece-ack', path: conn.path, connection: conn.id })
      for (const [s, e] of hit) {
        log('PIECE_ACK', {
          path: conn.path, boot: conn.boot, connection: conn.id, lease: conn.lease,
          plan: plan.id, contentId, range: [s, e - 1], terminalAck: true, // 记录按闭区间，与来件格式一致
        })
      }
      confirmedNow.push(...hit)
      notifyOriginAck({ contentId, version, ranges: hit, plan: plan.id, lease: conn.lease, connection: conn.id, via: 'piece-ack', at: clock.now })
    }
    // 新出口冻结连接留下的暂扣：终端补确认 -> 直接核销
    for (const w of plan.withholds.map((id) => S.withholds[id]).filter((w) => w && w.status === 'held' && w.mode === 'piece-acks')) {
      const pending = w.ranges[key]
      if (!pending || rTotal(pending) === 0) continue
      const hit = rIntersect(pending, ranges)
      if (rTotal(hit) === 0) continue
      w.ranges[key] = rSubtract(pending, ranges)
      const rec = confirmRanges(plan, key, hit, { kind: 'piece-ack-late', connection: w.connection })
      w.confirmedPart += rTotal(rec.fresh)
      w.bytes -= rTotal(hit)
      if (Object.values(w.ranges).every((r) => rTotal(r) === 0)) w.status = 'settled'
      log('WITHHOLD_SETTLED', { withhold: w.id, plan: plan.id, via: 'terminal-reack', bytes: rTotal(hit) })
      confirmedNow.push(...hit)
      notifyOriginAck({ contentId, version, ranges: hit, plan: plan.id, lease: w.lease, connection: w.connection, via: 'piece-ack-late', at: clock.now })
    }
    return { confirmed: confirmedNow }
  }

  // 旧出口定期/按需按连接期上报累计字节
  function flushReports(pathId) {
    const exit = S.exits[pathId]
    if (!exit) throw httpError(404, 'unknown-path', `未知出口: ${pathId}`)
    if (!exit.online) throw httpError(409, 'exit-offline', `出口 ${pathId} 离线，回报已积压`)
    const emitted = []
    for (const conn of Object.values(S.connections)) {
      if (conn.path !== pathId || conn.mode !== 'connection-counters' || conn.state !== 'open') continue
      if (conn.deliveredCum <= conn.reportedCum) continue
      const record = {
        path: conn.path, boot: conn.boot, connection: conn.id, lease: conn.lease,
        plan: conn.plan, contentId: conn.mainContentId(), cumulative: conn.deliveredCum, at: clock.now,
      }
      applyCumulative(conn, record.cumulative, { kind: 'flush', path: conn.path, connection: conn.id })
      log('CUMULATIVE_REPORT', record)
      emitted.push(record)
    }
    return emitted
  }

  function applyCumulative(conn, cumulative, via) {
    const plan = S.plans[conn.plan]
    const diff = prefixDiff(conn.grants, conn.reportedCum, cumulative)
    conn.reportedCum = Math.max(conn.reportedCum, cumulative)
    for (const [key, ranges] of Object.entries(diff)) {
      if (rTotal(ranges) === 0) continue
      confirmRanges(plan, key, ranges, via)
      const [contentId, version] = key.split('@')
      notifyOriginAck({ contentId, version, ranges, plan: plan.id, lease: conn.lease, connection: conn.id, via: via.kind, at: clock.now })
    }
  }

  // 服务台对账：出口恢复后收到的旧来件（按连接累计量）逐笔核销
  function reconcile(reportId = null) {
    const pending = S.lateReports.filter((r) => r.status === 'pending' && (!reportId || r.id === reportId))
    const results = []
    for (const report of pending) {
      const conn = S.connections[report.record.connection]
      if (!conn) {
        report.status = 'stale'
        log('RECONCILE_STALE', { report: report.id })
        continue
      }
      const plan = S.plans[conn.plan]
      const cumulative = report.record.cumulative
      const diff = prefixDiff(conn.grants, conn.reportedCum, cumulative)
      conn.reportedCum = Math.max(conn.reportedCum, cumulative)
      const w = conn.withholdId ? S.withholds[conn.withholdId] : null
      const outcome = { report: report.id, connection: conn.id, plan: plan.id, confirmed: {}, released: {}, overlap: {} }
      for (const [key, ranges] of Object.entries(diff)) {
        if (rTotal(ranges) === 0) continue
        const rec = confirmRanges(plan, key, ranges, { kind: 'reconcile', path: conn.path, connection: conn.id, report: report.id })
        outcome.confirmed[key] = rec.fresh
        outcome.released[key] = rec.dup // 旅客已经收到过的片段：只占用一次套餐
        if (rTotal(rec.dup) > 0) {
          log('RELEASE', {
            withhold: w?.id ?? null, plan: plan.id, connection: conn.id,
            bytes: rTotal(rec.dup), reason: 'cross-exit-dedup', report: report.id, ranges: rec.dup,
          })
        }
        if (rTotal(rec.fresh) > 0) {
          const [contentId, version] = key.split('@')
          notifyOriginAck({ contentId, version, ranges: rec.fresh, plan: plan.id, lease: conn.lease, connection: conn.id, via: 'reconcile', at: clock.now })
        }
        if (w && w.status === 'held') {
          w.ranges[key] = rSubtract(w.ranges[key] ?? [], ranges)
          w.confirmedPart += rTotal(rec.fresh)
          w.releasedPart += rTotal(rec.dup)
        }
        // overlap：本连接覆盖范围与其它出口实际交付范围的交集（两出口均观察到的字节区段）
        const otherDelivered = plan.confirms
          .filter((c) => c.key === key && c.via.path !== conn.path)
          .reduce((acc, c) => rUnion(acc, c.ranges), [])
        const covered = prefixRanges(conn.grants, cumulative)[key] ?? []
        const overlap = rIntersect(covered, otherDelivered)
        if (rTotal(overlap) > 0) {
          report.record.overlap = rNorm(overlap)
          outcome.overlap[key] = rNorm(overlap)
        }
      }
      if (w && w.status === 'held') {
        const left = Object.values(w.ranges).reduce((n, r) => n + rTotal(r), 0)
        w.bytes = left
        if (left === 0) {
          w.status = 'settled'
          log('WITHHOLD_SETTLED', { withhold: w.id, plan: plan.id, via: 'reconcile', report: report.id })
        }
      }
      report.status = 'applied'
      log('RECONCILE', { report: report.id, plan: plan.id, connection: conn.id, ...outcome })
      results.push(outcome)
    }
    return results
  }

  // ---------- 免费到达信息（机上数据，本地配额，与外网出口分别核对） ----------
  function freeQuota(leaseId, size) {
    const q = S.free[leaseId] ?? { windowStart: clock.now, used: 0 }
    if (clock.now - q.windowStart >= config.freeWindowMs) {
      q.windowStart = clock.now
      q.used = 0
    }
    S.free[leaseId] = q
    const resetAt = q.windowStart + config.freeWindowMs
    if (q.used + size > config.freeQuotaBytes) {
      log('FREE_QUOTA_HIT', { lease: leaseId, used: q.used, need: size, quota: config.freeQuotaBytes, resetAt })
      throw httpError(429, 'free-quota', `免费内容本地配额已用完，${resetAt} 后重置`, { resetAt, quota: config.freeQuotaBytes })
    }
    q.used += size
    return { remaining: config.freeQuotaBytes - q.used, resetAt }
  }

  // ---------- 状态视图 ----------
  function capportFor(device) {
    const lease = device ? scenario.leaseFor(device, clock.now) : null
    const plans = device
      ? Object.values(S.plans).filter((p) => p.holders.includes(device) && planUsable(p))
      : []
    const available = plans.reduce((n, p) => n + Math.max(0, planAvailable(p)), 0)
    const captive = available <= 0
    const out = {
      captive,
      'user-portal-url': config.portalUrl,
      'venue-info-url': config.flightUrl,
      'can-extend-session': false,
    }
    if (!captive) {
      out['bytes-remaining'] = available
      const expiries = plans.map((p) => p.due)
      if (lease) expiries.push(lease.to)
      out['seconds-remaining'] = Math.max(0, (Math.min(...expiries) - clock.now) / 1000)
    }
    return out
  }

  function statusFor(device) {
    const lease = scenario.leaseFor(device, clock.now)
    const plans = Object.values(S.plans).filter((p) => p.holders.includes(device))
    const freeQ = lease ? (S.free[lease.lease] ?? { windowStart: clock.now, used: 0 }) : null
    const freeRemaining = lease ? Math.max(0, config.freeQuotaBytes - (clock.now - freeQ.windowStart >= config.freeWindowMs ? 0 : freeQ.used)) : 0
    return {
      now: clock.now,
      device,
      lease: lease ? { id: lease.lease, address: lease.address, from: lease.from, to: lease.to } : null,
      capport: capportFor(device),
      free: {
        available: freeRemaining > 0,
        remainingBytes: freeRemaining,
        resetAt: lease ? freeQ.windowStart + config.freeWindowMs : null,
        note: '到达信息由机上数据提供，本地配额与外网出口分别核对',
      },
      plans: plans.map((p) => {
        const pending = planPending(p)
        return {
          id: p.id,
          state: p.state,
          bookedBytes: p.bookedBytes,
          due: p.due,
          confirmedBytes: p.confirmedBytes,
          pendingBytes: pending.total,
          inflightBytes: pending.inflight,
          unackedBytes: pending.unacked,
          withheldBytes: pending.withheld,
          availableBytes: Math.max(0, planAvailable(p)),
          holders: p.holders,
          reservations: p.reservations,
          contents: Object.fromEntries(Object.entries(p.confirmed).map(([k, r]) => [k, { confirmedRanges: r, confirmedBytes: rTotal(r) }])),
        }
      }),
      transfers: Object.values(S.transfers)
        .filter((t) => plans.some((p) => p.id === t.planId) && t.expiresAt > clock.now)
        .map((t) => ({
          id: t.id,
          planId: t.planId,
          contentId: t.contentId,
          version: t.version,
          failedRanges: t.failedRanges,
          reason: t.reason,
          at: t.at,
          expiresAt: t.expiresAt,
          resume: resumeDecision(t, device),
        })),
      connections: Object.values(S.connections)
        .filter((c) => c.device === device)
        .map((c) => ({
          id: c.id, path: c.path, mode: c.mode, state: c.state,
          deliveredCum: c.deliveredCum, reportedCum: c.reportedCum, plan: c.plan,
        })),
      exits: {
        active: S.activePath,
        paths: Object.fromEntries(Object.values(S.exits).map((e) => [e.id, {
          online: e.online, mode: e.mode, bytesPerTick: e.bytesPerTick, budget: e.budget,
        }])),
      },
    }
  }

  // ---------- 时钟钩子 ----------
  clock.onTick(() => {
    for (const e of Object.values(S.exits)) e.budget = e.bytesPerTick
    if (clock.ticks * clock.tickMs % config.reportEveryMs === 0) {
      for (const e of Object.values(S.exits)) {
        if (e.online && e.mode === 'connection-counters') flushReports(e.id)
      }
    }
    return []
  })

  clock.onSweep(() => {
    const events = []
    const now = clock.now
    for (const s of Object.values(S.sessions)) {
      if (s.expiresAt <= now) {
        delete S.sessions[s.id]
        log('ACCESS_END', { session: s.id, device: s.device, lease: s.lease })
        events.push(`接入会话结束 ${s.device}/${s.lease}`)
      }
    }
    for (const p of Object.values(S.plans)) {
      if (p.state === 'active' && p.due <= now) {
        p.state = 'expired'
        log('PLAN_EXPIRED', { plan: p.id, due: p.due })
        events.push(`套餐到期 ${p.id}`)
        for (const wid of p.withholds) {
          const w = S.withholds[wid]
          if (w && w.status === 'held') releaseWithhold(w, 'plan-expired')
        }
      }
    }
    for (const w of Object.values(S.withholds)) {
      if (w.status === 'held' && w.deadline <= now) {
        releaseWithhold(w, 'verify-deadline')
        events.push(`暂扣逾期释放 ${w.id}`)
      }
    }
    for (const p of Object.values(S.plans)) {
      for (const [pathId, r] of Object.entries(p.reservations)) {
        if (r.until <= now) delete p.reservations[pathId]
      }
    }
    for (const c of Object.values(S.connections)) {
      if (c.state === 'open' && now - c.lastActivity > config.connIdleMs) {
        c.state = 'closed'
        log('CONNECTION_CLOSE', { connection: c.id, reason: 'idle' })
        const exit = S.exits[c.path]
        if (c.mode === 'connection-counters' && exit.online && c.deliveredCum > c.reportedCum) {
          const record = {
            path: c.path, boot: c.boot, connection: c.id, lease: c.lease,
            plan: c.plan, contentId: c.mainContentId(), cumulative: c.deliveredCum, at: now,
          }
          applyCumulative(c, record.cumulative, { kind: 'flush', path: c.path, connection: c.id })
          log('CUMULATIVE_REPORT', record)
        }
        if (c.mode === 'piece-acks') {
          const left = Object.values(c.unacked).reduce((n, r) => n + rTotal(r), 0)
          if (left > 0) log('UNACKED_DROP', { connection: c.id, plan: c.plan, bytes: left })
        }
      }
    }
    for (const t of Object.values(S.transfers)) {
      if (t.expiresAt <= now) delete S.transfers[t.id]
    }
    for (const h of Object.values(S.handoffs)) {
      if (h.status === 'pending' && h.expiresAt <= now) h.status = 'expired'
    }
    for (const c of Object.values(S.challenges)) {
      if (c.expiresAt <= now) {
        for (const [k, v] of Object.entries(S.challenges)) if (v === c) delete S.challenges[k]
      }
    }
    return events
  })

  // ---------- 服务台视图 ----------
  function dossier(codeOrId) {
    const plan = planOf(codeOrId) ?? planByCode(codeOrId)
    if (!plan) throw httpError(404, 'unknown-plan', `未知套餐: ${codeOrId}`)
    const pending = planPending(plan)
    const withholds = plan.withholds.map((id) => S.withholds[id]).filter(Boolean)
    return {
      plan: {
        id: plan.id, code: plan.code, state: plan.state,
        bookedBytes: plan.bookedBytes, due: plan.due,
        confirmedBytes: plan.confirmedBytes,
        pendingBytes: pending.total, inflightBytes: pending.inflight,
        unackedBytes: pending.unacked, withheldBytes: pending.withheld,
        availableBytes: Math.max(0, planAvailable(plan)),
        holders: plan.holders,
      },
      access: S.ledger.filter((e) => e.type === 'ACCESS_FACT' && plan.holders.includes(e.device)),
      deliveries: plan.confirms,
      withholds,
      releases: S.ledger.filter((e) => e.type === 'RELEASE' && e.plan === plan.id),
      terminalFacts: plan.terminalFacts,
      records: S.ledger.filter((e) => ['CUMULATIVE_REPORT', 'PIECE_ACK', 'LATE_REPORT'].includes(e.type) && e.plan === plan.id),
      ledger: S.ledger.filter((e) => e.plan === plan.id),
    }
  }

  return {
    S, log, gw,
    config, scenario,
    enroll, challenge, join, authFact, verifyReqSig,
    issueVoucher, claim, handoffRequest, handoffConfirm,
    getMeta, contentRange, ack, resumeDecision,
    flushReports, setOnline, reconcile,
    freeQuota, capportFor, statusFor, dossier,
    planAvailable, planPending,
  }
}
