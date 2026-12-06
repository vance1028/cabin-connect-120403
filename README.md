# 机上双出口接入与流量续用

台架使用本地合成端点模拟客舱终端、机上网关及地面内容源。素材由 assets 中的文件提供。所有时间使用毫秒。

[设备资料](protocol.md) 说明输入格式和台架约定，合成记录见 `data/inputs.json`。

使用 Node.js 22.14.0，运行依赖来自 Node.js 标准库。

- `npm ci --offline --ignore-scripts --no-audit` 核对锁文件。
- `npm run build` 检查资料浏览脚本的语法。
- `npm run inspect` 列出本地来件类型及条数。可用 `npm run inspect -- <本地JSON路径>` 读取另一份同格式资料。
- `npm test` 核对合成资料的关键事实并检查本机 TCP 资料传输。

可用 `docker build -t cabin-connect .` 构建固定版本环境，再运行 `docker run --rm --network none cabin-connect`。

# 客舱接入服务（可本地演练）

在台架资料之上，本仓库提供一个可实际运行的客舱接入服务：手机模拟端真实地走 HTTP 查状态、领取套餐、按 Range 访问合成内容，并在出口切换后继续使用；服务台按套餐凭据对账。

```
origin/origin.mjs    合成内容源（地面侧独立进程）：Range 内容、暂停/续发、确认收到
src/gateway.mjs      机上网关：接入事实、CAPPORT、探测流程、套餐、双出口、暂扣/对账
src/domain.mjs       领域核心（虚拟时钟驱动，全部确定性）
sim/phone.mjs        手机模拟端（库 + CLI）
scripts/rehearse.mjs 端到端演练：按 data/inputs.json 时间轴重放整个场景
```

## 快速开始

- `npm run rehearse` —— 一键演练：拉起内容源与网关，按台架时间轴（2120 旧出口断开 → 2140 新出口上线 → 4600 旧出口恢复 → 4650 迟到回报 → 服务台对账）驱动 47 项断言。
- `npm test` —— 包含上述演练在内的全部测试。
- 手动演练：先 `npm run start:origin` 与 `npm run start:gateway`（两个终端），再用手机 CLI，例如：

```
npm run phone -- --device T1 enroll          # 登记设备（机队预置，管理端）
npm run phone -- --device T1 join            # 挑战-应答，拿到可验证的接入事实
npm run phone -- --device T1 probe           # 旧终端探测：限用时 302 到入口
npm run phone -- --device T1 claim QX-P9-…   # 凭服务台签发的凭据领取套餐
npm run phone -- --device T1 fetch map-A 0 8 P9   # 按 Range 取一段（闭区间）
npm run phone -- --device T1 status          # 免费余量 / 外网余量 / 可续中断
```

管理端（`X-Admin-Key: rehearsal-admin`）：`POST /admin/clock {to}` 推进虚拟时钟、`POST /admin/exits/:id/online`、`POST /admin/exits/:id/flush`（旧出口按连接期上报）、`GET /admin/state`。DHCP 租约与切换时刻直接来自 inputs 资料（换一份同格式资料即可换场景）。
服务台（`X-Desk-Key: rehearsal-desk`）：`POST /desk/vouchers` 签发凭据、`GET /desk/plans/:code` 按凭据查看接入/交付/暂扣/释放、`GET /desk/late-reports` 旧来件收件箱、`POST /desk/reconcile` 实际对账。

## 关键约定

- **接入事实**：设备加入时用登记公钥应答挑战，网关签发签名事实（`GET /.well-known/cabin-key` 可核验）。接入状态按独立租约办理；同一内网地址换租后属于另一台设备，身份只认事实与租约，不认地址。领取、交接等敏感操作还需设备私钥对请求签名。
- **CAPPORT 与探测**：`GET /capport` 按 RFC 8908 返回 captive、user-portal-url、bytes-remaining；旧浏览器走 `GET /generate_204`，可访问时 204，需先领取时 302 到本地入口。
- **区间**：HTTP Range 用闭区间；台账与状态一律半开区间 `[s,e)`；`overlap` 表示两出口均观察到的字节区段。
- **旧出口（connection-counters）**：只按 boot+connection 回报 cumulative。已发未报的字节先记“待核验”，出口断开时转为**暂扣**（不重复许给新会话）；恢复后的迟到回报进服务台收件箱，对账时按连接授予日志映射回内容范围，旅客已收到的片段只占用一次套餐，其余释放。
- **新出口（piece-acks）**：终端回报接收事实（同一内容版次+实际范围）后，出口提交 contentId、range、terminalAck 并确认计费。新出口只在实有容量内接续：套餐与链接各有保留带宽（字节/tick）与过期条件，本 tick 用尽则下一 tick 重试。
- **免费到达信息**：`/flight` 由机上数据提供，本地配额（按租约、按窗口）与外网出口分别核对，出口断开时仍可用。
- **续传判定**：`POST /transfers/:id/resume` 结合旧出口已掌握的投递范围（暂扣中）、套餐可核实余量与实际使用者（套餐授权设备）给出 continue / wait / deny / already-complete。
- **虚拟时钟**：所有时间（租约、套餐 due、tick、暂扣期限）由管理端推进，与 inputs 资料同一时钟；tick 是时钟的独立发射段，出口 bytesPerTick 按实际字节每 tick 重置。

演练与台架资料的对应：现场产生的三条来件记录（relay-a cumulative=27 @1970、relay-b range=[20,39] terminalAck @2300、relay-a 迟到 cumulative=34 @4650）与 `data/inputs.json` 的 traffic 逐条对应，重叠区段 overlap=[20,34) 在对账时标出。
