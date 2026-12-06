import { readFile } from 'node:fs/promises'

// 载入台架资料（默认 data/inputs.json）。租约/套餐/出口/切换/内容均来自该文件，
// 可用另一份同格式资料替换（与 npm run inspect -- <路径> 读取的格式一致）。
export async function loadScenario(path) {
  const d = JSON.parse(await readFile(path, 'utf8'))
  const leases = d.leases ?? []
  const byFromDesc = (a, b) => b.from - a.from
  return {
    raw: d,
    plans: d.plans ?? [],
    leases,
    paths: d.paths ?? [],
    switches: d.switches ?? [],
    content: d.content ?? [],
    traffic: d.traffic ?? [],
    // 某设备在 now 的有效租约（接入状态按独立租约办理）
    leaseFor(device, now) {
      return leases.filter((l) => l.device === device && l.from <= now && now < l.to).sort(byFromDesc)[0] ?? null
    },
    // 某内网地址在 now 的当前租约（地址允许被不同租约复用）
    leaseAt(address, now) {
      return leases.filter((l) => l.address === address && l.from <= now && now < l.to).sort(byFromDesc)[0] ?? null
    },
  }
}
