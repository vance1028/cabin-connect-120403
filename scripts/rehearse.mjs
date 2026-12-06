import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { verify } from '../src/crypto.mjs'
import { call, rTotal, rUnion } from '../src/util.mjs'
import { Phone } from '../sim/phone.mjs'

// 端到端演练：按 data/inputs.json 的时间轴驱动虚拟时钟，
// 手机模拟端实际查状态、领套餐、访问合成内容，并在出口切换后继续使用。
const ROOT = fileURLToPath(new URL('..', import.meta.url))

function spawnProc(script, env) {
  const p = spawn(process.execPath, [script], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  p.stderr.on('data', (d) => process.stderr.write(`[${script}] ${d}`))
  return new Promise((resolve, reject) => {
    let buf = ''
    p.stdout.on('data', (d) => {
      buf += d
      const m = /READY (\d+)/.exec(buf)
      if (m) resolve({ proc: p, port: Number(m[1]) })
    })
    p.on('exit', (code) => reject(new Error(`${script} 提前退出: ${code}`)))
  })
}

export async function runRehearsal({ inputsPath = `${ROOT}data/inputs.json`, quiet = false } = {}) {
  const results = []
  const check = (name, cond, detail = '') => {
    results.push({ name, ok: !!cond, detail })
    if (!quiet || !cond) console.log(`${cond ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  }
  const say = (msg) => { if (!quiet) console.log(`\n== ${msg}`) }

  const origin = await spawnProc(`${ROOT}origin/origin.mjs`, { ORIGIN_PORT: '0' })
  const gateway = await spawnProc(`${ROOT}src/gateway.mjs`, {
    CABIN_PORT: '0',
    CABIN_ORIGIN: `http://127.0.0.1:${origin.port}`,
    CABIN_INPUTS: inputsPath,
  })
  const gw = `http://127.0.0.1:${gateway.port}`
  const og = `http://127.0.0.1:${origin.port}`
  const admin = (path, json) => call(gw, 'POST', `/admin${path}`, { headers: { 'x-admin-key': 'rehearsal-admin' }, json })
  const deskPost = (path, json) => call(gw, 'POST', `/desk${path}`, { headers: { 'x-desk-key': 'rehearsal-desk' }, json })
  const deskGet = (path) => call(gw, 'GET', `/desk${path}`, { headers: { 'x-desk-key': 'rehearsal-desk' } })
  const clockTo = async (to) => {
    const r = await admin('/clock', { to })
    if (!quiet && r.body.events?.length) console.log(`  [时钟 ${to}] ${r.body.events.join('；')}`)
    return r.body
  }

  try {
    say('准备：服务台签发套餐凭据，设备登记入网')
    const vP9 = (await deskPost('/vouchers', { planId: 'P9' })).body.code
    const vP10 = (await deskPost('/vouchers', { planId: 'P10' })).body.code
    const t1 = new Phone({ device: 'T1', mac: '02:00:00:00:00:11', gateway: gw })
    const t2 = new Phone({ device: 'T2', mac: '02:00:00:00:00:12', gateway: gw })
    const t3 = new Phone({ device: 'T3', mac: '02:00:00:00:00:13', gateway: gw })
    await Promise.all([t1.enroll(), t2.enroll(), t3.enroll()])
    const gwKey = (await call(gw, 'GET', '/.well-known/cabin-key')).body.publicKey

    say('t=0：T1 加入网络（可验证的接入事实），领取套餐 P9')
    await clockTo(0)
    await t1.join()
    check('T1 获得租约 L1 与地址 192.0.2.3', t1.fact.lease === 'L1' && t1.fact.address === '192.0.2.3', JSON.stringify(t1.fact))
    const factPayload = Buffer.from(t1.token.split('.')[0], 'base64url').toString('utf8')
    check('接入事实可被网关公钥核验', verify(gwKey, factPayload, t1.token.split('.')[1]))
    let cap = await t1.capport()
    check('领取前 CAPPORT 报告限用状态 captive=true', cap.body.captive === true && !!cap.body['user-portal-url'])
    let pr = await t1.probe()
    check('旧终端探测 /generate_204 被 302 到本地入口', pr.status === 302 && (pr.headers.get('location') ?? '').includes('/portal'))
    const claim1 = await t1.claim(vP9)
    check('T1 凭套餐凭据领取 P9（185 字节）', claim1.status === 200 && claim1.body.bookedBytes === 185)
    cap = await t1.capport()
    check('领取后 captive=false 且 bytes-remaining=185', cap.body.captive === false && cap.body['bytes-remaining'] === 185)
    pr = await t1.probe()
    check('探测流程恢复 204', pr.status === 204)
    const fl0 = await t1.flight()
    check('免费到达信息可用（机上数据）', fl0.status === 200 && fl0.body.toString('utf8').includes('QX44'))

    say('t=500：T1 经旧出口 relay-a 下载 map-A [0,26]（27 字节）')
    await clockTo(500)
    await t1.download('map-A', 0, 26, { chunk: 9, plan: 'P9' })
    let st = (await t1.status()).body
    let p9 = st.plans.find((p) => p.id === 'P9')
    check('旧出口只按连接期累计：已发未报 27 字节记为待核验', p9.inflightBytes === 27 && p9.confirmedBytes === 0, JSON.stringify({ inflight: p9.inflightBytes, confirmed: p9.confirmedBytes }))

    say('t=1970：旧出口按连接期上报累计量')
    await clockTo(1970)
    await admin('/exits/relay-a/flush', {})
    st = (await t1.status()).body
    p9 = st.plans.find((p) => p.id === 'P9')
    check('累计回报 cumulative=27 到账，确认 27 字节', p9.confirmedBytes === 27 && p9.inflightBytes === 0)

    say('t=2000：T1 再取 [27,33]（7 字节，尚未回报）')
    await clockTo(2000)
    await t1.fetchAndAck('map-A', 27, 33, 'P9')
    st = (await t1.status()).body
    p9 = st.plans.find((p) => p.id === 'P9')
    check('账户显示已确认 27 + 待旧出口核验 7', p9.confirmedBytes === 27 && p9.inflightBytes === 7)

    say('t=2100：T3 加入，P9 经本人确认交给 T3')
    await clockTo(2100)
    await t3.join()
    const hr = await t3.handoffRequest('P9', vP9)
    check('T3 持套餐凭据发起交接', hr.status === 200 && hr.body.handoff)
    const hc = await t1.handoffConfirm('P9', hr.body.handoff, 'share')
    check('T1（本人）确认交接，T3 获得授权', hc.status === 200 && hc.body.device === 'T3')

    say('t=2120：relay-a 突然断开（切换事件）')
    await clockTo(2120)
    const r503 = await t1.fetchRange('map-A', 34, 39, 'P9')
    check('旧出口断开，在途访问中断并记录可续传', r503.status === 503 && r503.body.transfer, `transfer=${r503.body.transfer}`)
    const x1 = r503.body.transfer
    st = (await t1.status()).body
    p9 = st.plans.find((p) => p.id === 'P9')
    check('在途 7 字节转为暂扣（待旧出口核验），不重复许给新会话', p9.withheldBytes === 7 && p9.availableBytes === 151, JSON.stringify({ withheld: p9.withheldBytes, available: p9.availableBytes }))
    const tx1 = st.transfers.find((t) => t.id === x1)
    check('状态里能查到哪次中断可续', tx1 && ['wait', 'continue'].includes(tx1.resume.decision), tx1 && `decision=${tx1.resume.decision}`)
    const flOutage = await t3.flight()
    check('出口断开期间免费内容仍可用（本地配额独立）', flOutage.status === 200)

    say('t=2140：relay-b 上线；DHCP 换租，192.0.2.3 交给 T2')
    await clockTo(2140)
    await t2.join()
    check('T2 拿到同一内网地址（租约 L2）', t2.fact.address === '192.0.2.3' && t2.fact.lease === 'L2')
    const capT2 = await t2.capport()
    check('按地址查到的限用状态属于 T2 而非 T1（不串户）', capT2.body.captive === true)
    const stT1 = await t1.status()
    check('T1 的旧接入事实随租约结束失效', stT1.status === 401)

    say('t=2150：T2 领取 P10（80 字节）')
    await clockTo(2150)
    const claim2 = await t2.claim(vP10)
    check('T2 领取 P10', claim2.status === 200 && claim2.body.bookedBytes === 80)

    say('t=2200：内容源暂停/续发；T3 的中断可判定续传')
    await clockTo(2200)
    await call(og, 'POST', '/control/pause')
    const rPaused = await t3.fetchRange('map-A', 20, 39, 'P9')
    check('内容源暂停时访问失败并记录中断', rPaused.status === 503 && rPaused.body.error === 'origin-unavailable' && rPaused.body.transfer)
    const x2 = rPaused.body.transfer
    await call(og, 'POST', '/control/resume')
    const dec = (await t3.resume(x2)).body
    check('续传判定：结合旧出口投递范围、套餐剩余与实际使用者',
      dec.decision === 'continue' && dec.chargedBytes === 13 && rTotal(dec.freeRanges) === 7 && rTotal(dec.oldPathPending) === 7,
      `decision=${dec.decision} charged=${dec.chargedBytes} free=${JSON.stringify(dec.freeRanges)} oldPending=${JSON.stringify(dec.oldPathPending)}`)

    say('t=2300：T3 经新出口 relay-b 续取 [20,39]，终端确认收到')
    await clockTo(2300)
    const rT3 = await t3.fetchRange('map-A', 20, 39, 'P9')
    check('跨出口再送：已收到的 7 字节去重免费，只计 13 字节',
      rT3.status === 206 && Number(rT3.headers.get('x-charged-bytes')) === 13 && Number(rT3.headers.get('x-free-bytes')) === 7)
    t3.noteReceived('map-A', rT3.headers.get('x-content-version'), 20, 40)
    await t3.ack('map-A', 'P9', rT3.headers.get('x-content-version'), t3.received['map-A'].ranges)
    st = (await t3.status()).body
    p9 = st.plans.find((p) => p.id === 'P9')
    check('P9 确认 40 字节、暂扣仍 7、可用 138', p9.confirmedBytes === 40 && p9.withheldBytes === 7 && p9.availableBytes === 138, JSON.stringify({ confirmed: p9.confirmedBytes, withheld: p9.withheldBytes, available: p9.availableBytes }))
    const decX1 = (await t3.resume(x1)).body
    check('T1 中断的那一段已被同一套餐覆盖（already-complete）', decX1.decision === 'already-complete')

    say('t=2400：新出口实有容量——保留带宽与过期条件')
    await clockTo(2400)
    let rCap = await t2.fetchRange('pkg-demo', 0, 31, 'P10')
    check('保留带宽占满时拒绝接续（path-reserved）', rCap.status === 429 && rCap.body.error === 'path-reserved', JSON.stringify(rCap.body))
    await t3.closeConnections()
    rCap = await t2.fetchAndAck('pkg-demo', 0, 31, 'P10')
    check('T3 释放链接后 T2 在实有容量内接续', rCap.status === 206)
    const rTick = await t2.fetchRange('pkg-demo', 32, 63, 'P10')
    check('本 tick 出口容量用尽则下一 tick 重试（tick-capacity）', rTick.status === 429 && rTick.body.error === 'tick-capacity')

    say('t=2500：P10 正常使用——不为别人的不确定用量下线')
    await clockTo(2500)
    await t2.fetchAndAck('pkg-demo', 32, 63, 'P10')
    await t2.fetchAndAck('pkg-demo', 64, 79, 'P10')
    const rOver = await t2.fetchRange('pkg-demo', 80, 95, 'P10')
    check('P10 套餐 80 字节用完后拒绝（quota-exceeded）', rOver.status === 403 && rOver.body.error === 'quota-exceeded')
    st = (await t2.status()).body
    const p10 = st.plans.find((p) => p.id === 'P10')
    st = (await t3.status()).body
    p9 = st.plans.find((p) => p.id === 'P9')
    check('P9 的 7 字节暂扣未影响 P10：P10 确认 80 字节照常', p10.confirmedBytes === 80 && p9.withheldBytes === 7)

    say('t=2600：免费内容本地配额与外网出口分别核对')
    await clockTo(2600)
    const f1 = await t2.flight()
    const f2 = await t2.flight()
    const f3 = await t2.flight()
    check('T2 免费本地配额用尽后 429 并告知重置时间', f1.status === 200 && f2.status === 200 && f3.status === 429 && f3.body.resetAt > 2600)
    const fT3 = await t3.flight()
    check('T3 的免费配额独立，不受影响', fT3.status === 200)

    say('t=4600/4650：relay-a 恢复，旧来件迟到一个节拍进入服务台收件箱')
    await clockTo(4650)
    const late = (await deskGet('/late-reports')).body.lateReports
    check('服务台收到旧出口最终累计回报 cumulative=34（final）',
      late.length === 1 && late[0].record.cumulative === 34 && late[0].record.final === true && late[0].status === 'pending',
      JSON.stringify(late.map((l) => l.record)))
    st = (await t3.status()).body
    p9 = st.plans.find((p) => p.id === 'P9')
    check('对账前账户保持：确认 40、暂扣 7', p9.confirmedBytes === 40 && p9.withheldBytes === 7)

    say('t=4700：服务台对旧来件实际完成对账')
    await clockTo(4700)
    const rec = (await deskPost('/reconcile', {})).body.results
    check('对账：重复片段只占用一次，暂扣 7 字节释放',
      rec.length === 1 && rTotal(Object.values(rec[0].released).flat()) === 7 && rTotal(Object.values(rec[0].confirmed).flat()) === 0,
      JSON.stringify(rec))
    st = (await t3.status()).body
    p9 = st.plans.find((p) => p.id === 'P9')
    check('对账后：确认 40、暂扣 0、可用 145', p9.confirmedBytes === 40 && p9.withheldBytes === 0 && p9.availableBytes === 145)
    const overlap = Object.values(rec[0].overlap)[0]
    check('两出口均观察到的重叠区段 overlap=[20,34)', JSON.stringify(overlap) === JSON.stringify([[20, 34]]), JSON.stringify(overlap))

    say('服务台按套餐凭据查看接入、实际交付、暂扣与释放')
    const dossier = (await deskGet(`/plans/${vP9}`)).body
    check('档案含接入事实（T1/L1、T3/L3）',
      dossier.access.some((a) => a.device === 'T1' && a.lease === 'L1') && dossier.access.some((a) => a.device === 'T3' && a.lease === 'L3'))
    check('档案含实际交付、暂扣、释放与终端接收事实',
      dossier.deliveries.length >= 3 && dossier.withholds.length === 1 && dossier.withholds[0].status === 'settled'
      && dossier.releases.some((r) => r.reason === 'cross-exit-dedup') && dossier.terminalFacts.length >= 3)
    check('终端接收事实与出口记录一致（T1 实际收到 [0,34)）',
      rTotal(dossier.terminalFacts.filter((f) => f.device === 'T1').map((f) => f.ranges).reduce((a, b) => rUnion(a, b), [])) === 34)

    say('合成内容源确认收到的范围与网关一致')
    await new Promise((r) => setTimeout(r, 50)) // 确认收到的回报为尽力送达，留一拍真实时间
    const ogState = (await call(og, 'GET', '/control/state')).body
    const acked = ogState.acks.filter((a) => a.contentId === 'map-A').reduce((acc, a) => rUnion(acc, a.ranges), [])
    check('内容源确认 map-A 已交付 [0,40)', rTotal(acked) === 40, JSON.stringify(acked))

    say('来件记录与台架资料 data/inputs.json 对应')
    const records = (await deskGet('/ledger?type=CUMULATIVE_REPORT')).body.ledger
      .concat((await deskGet('/ledger?type=PIECE_ACK')).body.ledger)
      .concat((await deskGet('/ledger?type=LATE_REPORT')).body.ledger)
    const fixture = JSON.parse(await readFile(inputsPath, 'utf8')).traffic
    const r1 = records.find((r) => r.type === 'CUMULATIVE_REPORT' && r.plan === 'P9')
    const r2 = records.find((r) => r.type === 'PIECE_ACK')
    const r3 = records.find((r) => r.type === 'LATE_REPORT')
    check('记录1：relay-a cumulative=27 @1970（对应台架来件）',
      r1 && r1.path === 'relay-a' && r1.cumulative === fixture[0].cumulative && r1.at === fixture[0].at && r1.lease === 'L1')
    check('记录2：relay-b range=[20,39] terminalAck @2300',
      r2 && r2.path === 'relay-b' && JSON.stringify(r2.range) === JSON.stringify(fixture[1].range) && r2.terminalAck === true && r2.at === fixture[1].at && r2.lease === 'L3')
    check('记录3：relay-a 迟到 cumulative=34 @4650',
      r3 && r3.path === 'relay-a' && r3.cumulative === fixture[2].cumulative && r3.at === fixture[2].at)

    say('t=4950/5100：套餐到期条件')
    await clockTo(4950)
    const rExp10 = await t2.fetchRange('pkg-demo', 80, 95, 'P10')
    check('P10 到期（due=4900）后拒绝', rExp10.status === 403 && rExp10.body.error === 'plan-expired')
    await clockTo(5100)
    const rExp9 = await t3.fetchRange('map-A', 40, 49, 'P9')
    check('P9 到期（due=5100）后拒绝', rExp9.status === 403 && rExp9.body.error === 'plan-expired')

    const failed = results.filter((r) => !r.ok)
    console.log(`\n演练完成：${results.length - failed.length}/${results.length} 项通过`)
    if (failed.length) console.log('未通过：\n' + failed.map((f) => `  ✗ ${f.name} ${f.detail}`).join('\n'))
    return { total: results.length, failed: failed.length, failures: failed, results }
  } finally {
    origin.proc.kill()
    gateway.proc.kill()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const idx = process.argv.indexOf('--inputs')
  const inputsPath = idx >= 0 ? process.argv[idx + 1] : undefined
  runRehearsal({ inputsPath }).then((r) => process.exit(r.failed ? 1 : 0)).catch((err) => {
    console.error('演练失败：', err)
    process.exit(1)
  })
}
