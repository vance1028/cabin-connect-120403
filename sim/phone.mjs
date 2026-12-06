import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { genKeys, sign, sha256hex } from '../src/crypto.mjs'
import { call, rAdd } from '../src/util.mjs'

// 手机模拟端：实际走 HTTP 查状态、领套餐、按 Range 访问合成内容、
// 回报接收事实（版次+实际范围），并在出口切换后续传。
export class Phone {
  constructor({ device, mac, gateway, adminKey = 'rehearsal-admin', state = null }) {
    this.device = device
    this.mac = mac
    this.gateway = gateway
    this.adminKey = adminKey
    this.keys = state?.keys ?? genKeys()
    this.token = state?.token ?? null
    this.fact = state?.fact ?? null
    this.now = state?.now ?? 0
    this.received = state?.received ?? {} // contentId -> {version, ranges(半开)}
    this.connections = new Set(state?.connections ?? [])
  }

  snapshot() {
    return {
      keys: this.keys, token: this.token, fact: this.fact, now: this.now,
      received: this.received, connections: [...this.connections],
    }
  }

  async req(method, path, { json, headers = {}, signed = false, auth = true } = {}) {
    const h = { ...headers }
    if (auth && this.token) h.authorization = `Cabin ${this.token}`
    if (signed) {
      const body = json !== undefined ? Buffer.from(JSON.stringify(json)) : Buffer.alloc(0)
      h['x-cabin-ts'] = String(this.now)
      h['x-cabin-sig'] = sign(this.keys.priv, `${method}\n${path}\n${sha256hex(body)}\n${this.now}`)
    }
    const res = await call(this.gateway, method, path, { headers: h, json })
    const now = Number(res.headers.get('x-cabin-now'))
    if (Number.isFinite(now)) this.now = now
    return res
  }

  async enroll() {
    const res = await call(this.gateway, 'POST', '/admin/devices', {
      headers: { 'x-admin-key': this.adminKey },
      json: { device: this.device, mac: this.mac, publicKey: this.keys.pub },
    })
    if (res.status !== 200) throw new Error(`enroll 失败: ${res.status} ${JSON.stringify(res.body)}`)
    return res.body
  }

  async join() {
    const ch = await call(this.gateway, 'GET', `/join/challenge?device=${this.device}`)
    if (ch.status !== 200) throw new Error(`challenge 失败: ${ch.status} ${JSON.stringify(ch.body)}`)
    const signature = sign(this.keys.priv, `${this.device}|${ch.body.challenge}`)
    const res = await call(this.gateway, 'POST', '/join', {
      json: { device: this.device, challenge: ch.body.challenge, signature },
    })
    this.now = Number(res.headers.get('x-cabin-now')) || this.now
    if (res.status !== 200) throw new Error(`join 失败: ${res.status} ${JSON.stringify(res.body)}`)
    this.token = res.body.token
    this.fact = res.body.fact
    return res.body
  }

  capport() { return this.req('GET', '/capport', { auth: false, headers: this.addrHeader() }) }

  probe() { return this.req('GET', '/generate_204', { auth: false, headers: this.addrHeader() }) }

  addrHeader() {
    return this.fact?.address ? { 'x-cabin-address': this.fact.address } : {}
  }

  async claim(voucher) {
    return this.req('POST', '/plans/claim', { json: { voucher }, signed: true })
  }

  async handoffRequest(planId, voucher) {
    return this.req('POST', `/plans/${planId}/handoff/request`, { json: { voucher }, signed: true })
  }

  async handoffConfirm(planId, handoff, mode = 'share') {
    return this.req('POST', `/plans/${planId}/handoff/confirm`, { json: { handoff, mode }, signed: true })
  }

  status() { return this.req('GET', '/account/status') }

  flight() { return this.req('GET', '/flight', { headers: this.addrHeader() }) }

  meta(contentId) { return this.req('GET', `/content/${contentId}/meta`) }

  // 按 Range（闭区间）取一段；返回 {status, headers, body}
  async fetchRange(contentId, s, eClosed, plan) {
    const q = plan ? `?plan=${plan}` : ''
    const res = await this.req('GET', `/content/${contentId}${q}`, { headers: { range: `bytes=${s}-${eClosed}` } })
    const conn = res.headers.get('x-connection')
    if (conn) this.connections.add(conn)
    return res
  }

  // 回报接收事实：同一内容版次与实际范围（半开区间数组）
  async ack(contentId, plan, version, ranges) {
    return this.req('POST', `/content/${contentId}/ack`, { json: { plan, version, ranges } })
  }

  noteReceived(contentId, version, s, e) {
    const r = this.received[contentId] ?? { version, ranges: [] }
    r.version = version
    r.ranges = rAdd(r.ranges, s, e)
    this.received[contentId] = r
    return r
  }

  // 取一段并立即回报接收事实
  async fetchAndAck(contentId, s, eClosed, plan) {
    const res = await this.fetchRange(contentId, s, eClosed, plan)
    if (res.status === 206) {
      const version = res.headers.get('x-content-version')
      const r = this.noteReceived(contentId, version, s, eClosed + 1)
      await this.ack(contentId, plan, version, r.ranges)
    }
    return res
  }

  // 顺序下载 [s, eClosed]，每 chunk 一段；遇错原样抛出（由调用方决定等待/续传）
  async download(contentId, s, eClosed, { chunk = 9, plan } = {}) {
    const got = []
    for (let cur = s; cur <= eClosed; cur += chunk) {
      const end = Math.min(cur + chunk - 1, eClosed)
      const res = await this.fetchAndAck(contentId, cur, end, plan)
      if (res.status !== 206) {
        const err = new Error(`下载中断于 [${cur},${end}]: ${res.status}`)
        err.response = res
        throw err
      }
      got.push([cur, end])
    }
    return got
  }

  resume(transferId) { return this.req('POST', `/transfers/${transferId}/resume`, { json: {} }) }

  async closeConnections() {
    const out = []
    for (const id of [...this.connections]) {
      const res = await this.req('POST', `/connections/${id}/close`, { json: {} })
      out.push({ id, status: res.status })
      this.connections.delete(id)
    }
    return out
  }
}

// ---- CLI ----
async function main() {
  const args = process.argv.slice(2)
  const opt = {}
  const rest = []
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[i + 1]?.startsWith('--') ? true : args[++i]
    else rest.push(args[i])
  }
  const device = opt.device
  if (!device) throw new Error('需要 --device <T1|T2|...>')
  const gateway = opt.gateway ?? 'http://127.0.0.1:8080'
  const stateDir = fileURLToPath(new URL('./state', import.meta.url))
  const statePath = `${stateDir}/${device}.json`
  let saved = null
  try { saved = JSON.parse(await readFile(statePath, 'utf8')) } catch { /* 首次使用 */ }
  const leases = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8')).leases
  const mac = leases.find((l) => l.device === device)?.mac ?? '02:00:00:00:00:00'
  const phone = new Phone({ device, mac, gateway, adminKey: opt['admin-key'] ?? 'rehearsal-admin', state: saved })
  const save = async () => {
    await mkdir(stateDir, { recursive: true })
    await writeFile(statePath, JSON.stringify(phone.snapshot(), null, 2))
  }
  const print = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2))
  const [cmd, ...a] = rest
  const need = (res) => {
    if (res.status >= 400) print(`HTTP ${res.status}`)
    return res.body
  }
  switch (cmd) {
    case 'enroll': print(await phone.enroll()); break
    case 'join': print(await phone.join()); break
    case 'capport': print(need(await phone.capport())); break
    case 'probe': {
      const r = await phone.probe()
      print(`HTTP ${r.status}${r.status === 302 ? ' -> ' + r.headers.get('location') : ''}`)
      break
    }
    case 'claim': print(need(await phone.claim(a[0]))); break
    case 'status': print(need(await phone.status())); break
    case 'flight': {
      const r = await phone.flight()
      print(`HTTP ${r.status} 剩余免费配额 ${r.headers.get('x-free-remaining')}`)
      if (r.status === 200) print(r.body.toString('utf8'))
      break
    }
    case 'meta': print(need(await phone.meta(a[0]))); break
    case 'fetch': {
      const r = await phone.fetchAndAck(a[0], Number(a[1]), Number(a[2]), a[3])
      print(`HTTP ${r.status} 计费 ${r.headers.get('x-charged-bytes')} 去重 ${r.headers.get('x-free-bytes')} 余量 ${r.headers.get('x-plan-available')}`)
      if (r.status === 206) print(r.body.toString('utf8'))
      else print(JSON.stringify(r.body))
      break
    }
    case 'download': {
      const got = await phone.download(a[0], Number(a[1]), Number(a[2]), { chunk: Number(a[3] ?? 9), plan: a[4] })
      print(`完成 ${got.length} 段`)
      break
    }
    case 'ack': {
      const r = phone.received[a[0]]
      print(need(await phone.ack(a[0], a[1], r.version, r.ranges)))
      break
    }
    case 'handoff-request': print(need(await phone.handoffRequest(a[0], a[1]))); break
    case 'handoff-confirm': print(need(await phone.handoffConfirm(a[0], a[1], a[2]))); break
    case 'resume': print(need(await phone.resume(a[0]))); break
    case 'close-connections': print(await phone.closeConnections()); break
    default:
      print('命令: enroll|join|capport|probe|claim|status|flight|meta|fetch|download|ack|handoff-request|handoff-confirm|resume|close-connections')
  }
  await save()
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error(err.message); process.exit(1) })
}
