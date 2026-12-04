# 设备资料

终端通过 DHCP 事件得到 {device,mac,address,lease,from,to}，地址允许被不同租约复用。稳定套餐凭据只能由服务台或旅客领取。CAPPORT 结果依据 RFC 8908 返回 captive、user-portal-url、bytes-remaining，旧浏览器探测路径使用 GET /generate_204，已能访问返回 204，需先领取时返回指向本地入口的 302。到达信息从机上数据提供，可识别其路径为 /flight。互联网内容仅使用合成端点，地址与访问连接从本机提供。
通过源端请求的每份内容有 contentId，HTTP Range 按字节、闭区间使用。overlap 表示可能在两出口均观察到的字节区段。旧出口的记录按 boot 与 connection 加 cumulative 区分，跨连接时无法默认对不同片段去重。新出口提交 contentId、range、terminalAck。终端对资源接收事实回报同一内容版次与实际范围。套餐额度和出口 bytesPerTick 都按实际字节，tick 是信息台同一虚拟时钟的独立发射段。接入状态与外网账号按独立租约办理。
