// 虚拟时钟：信息台与网关共用同一时间轴（与 data/inputs.json 的毫秒时间一致）。
// tick 是时钟的独立发射段：每过一个 tick，出口的发送配额(bytesPerTick)重新装满。
// 时钟只能由管理端推进，保证演练完全确定。
export class Clock {
  constructor({ tickMs = 100 } = {}) {
    this.tickMs = tickMs
    this.now = 0
    this.ticks = 0
    this.tickFns = [] // 每 tick：配额 refill、定期回报
    this.sweepFns = [] // 每个事件点：租约/套餐/暂扣/保留的到期清扫
    this.queue = [] // {at, label, fn}
  }

  onTick(fn) { this.tickFns.push(fn) }
  onSweep(fn) { this.sweepFns.push(fn) }

  at(t, label, fn) {
    this.queue.push({ at: t, label, fn })
    this.queue.sort((a, b) => a.at - b.at)
  }

  // 推进到 to（含），按时间顺序触发 tick、计划事件与清扫，返回期间产生的事件名列表
  advance(to) {
    const events = []
    const sweep = () => { for (const fn of this.sweepFns) events.push(...(fn(this) ?? [])) }
    for (;;) {
      const nextTickAt = (this.ticks + 1) * this.tickMs
      const nextEv = this.queue[0]
      const nextAt = Math.min(nextTickAt, nextEv ? nextEv.at : Infinity)
      if (nextAt > to || !Number.isFinite(nextAt)) break
      this.now = nextAt
      if (nextEv && nextEv.at <= nextTickAt) {
        this.queue.shift()
        events.push(...(nextEv.fn(this) ?? []))
      } else {
        this.ticks++
        for (const fn of this.tickFns) events.push(...(fn(this) ?? []))
      }
      sweep()
    }
    this.now = to
    sweep()
    return events
  }
}
