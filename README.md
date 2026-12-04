# 机上双出口接入与流量续用

台架使用本地合成端点模拟客舱终端、机上网关及地面内容源。素材由 assets 中的文件提供。所有时间使用毫秒。

[设备资料](protocol.md) 说明输入格式和台架约定，合成记录见 `data/inputs.json`。

使用 Node.js 22.14.0，运行依赖来自 Node.js 标准库。

- `npm ci --offline --ignore-scripts --no-audit` 核对锁文件。
- `npm run build` 检查资料浏览脚本的语法。
- `npm run inspect` 列出本地来件类型及条数。可用 `npm run inspect -- <本地JSON路径>` 读取另一份同格式资料。
- `npm test` 核对合成资料的关键事实并检查本机 TCP 资料传输。

可用 `docker build -t cabin-connect .` 构建固定版本环境，再运行 `docker run --rm --network none cabin-connect`。
