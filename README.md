# 远程打印工作台

Bun 服务提供 Vue 工作台、HTTP API、客户端下载和 Agent WebSocket。Windows 上的 `PrintAgent.exe` 主动连接服务，将任务送入指定的 Windows 打印队列。

## 一次监听一个端口

需要 Bun 1.4.4 或兼容版本。从 `print` 目录运行。首次准备前端依赖和构建产物时执行以下命令。

```powershell
Push-Location web
bun install --frozen-lockfile --ignore-scripts
Pop-Location
bun run build
```

下面的命令在当前 PowerShell 会话生成本地管理员密钥并启动服务。

```powershell
$env:PRINT_API_SECRET = bun -e 'console.log(crypto.getRandomValues(new Uint8Array(32)).toHex())'
Write-Host $env:PRINT_API_SECRET
bun run start
```

工作台在 `http://127.0.0.1:9100/login`，选择「密钥登录」。同一台电脑上的 Agent 配对时使用 `http://127.0.0.1:9100`。

`bun run dev` 会构建前端并以监听模式运行后端，服务仍然只开 `9100`。改完 Vue 文件后执行 `bun run build` 并刷新页面。`web` 目录里的 `bun run dev` 是可选的 Vite 热更新服务，默认占用 `5173`，会代理请求到 Bun。

## 远程部署

构建前端后，一起部署根目录的 `package.json`、`server` 和 `web/dist`，保留目录层级。用 `bun run start` 启动单个 Bun 进程。浏览器会话与连接保存在进程内，任务、凭证、账号和模板保存在 SQLite。

| 环境变量 | 用途 |
| --- | --- |
| `PRINT_API_SECRET` | 必填。管理员密钥，生产环境使用固定的高强度随机值。替换后重启以轮换密钥。 |
| `PRINT_SERVER_HOST` | 默认 `127.0.0.1`。同机反向代理使用此地址。 |
| `PRINT_SERVER_PORT` | 默认 `9100`。 |
| `PRINT_DB_PATH` | SQLite 文件。默认 `server/print.sqlite`。生产环境指定服务可读写的持久路径。 |
| `PRINT_WEB_DIST` | 可选的工作台构建产物路径。默认使用 `web/dist`。 |
| `PRINT_TRUST_LOOPBACK_PROXY` | HTTPS 由同机反向代理终止时设为 `1`，由代理写入 `X-Forwarded-Proto` 并保留原始 `Host`。 |

远程访问使用 HTTPS 和 wss。下面是同机 Caddy 示例，启动 Bun 时设置 `PRINT_TRUST_LOOPBACK_PROXY=1`。Caddy 处理 TLS 和 `/ws` 升级，后端监听回环地址。

```caddy
print.example.com {
    reverse_proxy 127.0.0.1:9100
}
```

## Windows Agent 和第一次试打

在 `print` 目录用 Go 1.26.1 或以上版本构建便携客户端。

```powershell
Push-Location agent
go build -ldflags='-H windowsgui -s -w' -o ../PrintAgent.exe .
Pop-Location
```

`PrintAgent.exe` 可以直接双击运行。放在服务端项目根目录后，工作台可从 `/download/PrintAgent.exe` 下载。可选的 Inno Setup 安装包负责创建快捷方式和设置登录时启动。

1. 管理员在「设备状态」添加设备。配对码 15 分钟内有效，只能使用一次。
2. 在已安装打印机驱动的 Windows 电脑上启动 Agent，选择打印机，填入服务地址和配对码。
3. 在工作台选择在线设备并提交「打印测试页」。试打页用 ASCII 字符检查基本的打印和走纸。
4. 管理员在「用户管理」开通账号并分配设备。普通用户可操作获授权的设备及自己的任务和模板。

客户端配置和最近一次打印回执保存在 `%LOCALAPPDATA%\Print Agent`，设备凭证由 Windows DPAPI 保护。需要更换打印机或服务地址时，在工作台重新配对，退出托盘程序后运行 `PrintAgent.exe -setup`。设备撤销后，Agent 凭证和设备访问密钥失效，排队任务会取消。

## 功能与优先级

| 模块 | 优先级 | 已支持 |
| --- | --- | --- |
| 打印内容 | P0 | 试打页、结构化小票及模板变量、58/80 mm 行宽、ESC/POS 样式、UTF-8/GB18030、二维码和 Code 128。 |
| 打印内容 | P1 | 份数、切纸和走纸选项、Logo 位图、浏览器黑白位图预览、服务端文字排版预览、管理员原始指令直传。 |
| 任务可靠性 | P0 | 持久队列、幂等、分阶段状态、回执超时、安全重试、重连补发排队任务及补报已落盘的回执。 |
| 任务可靠性 | P1 | 普通和加急任务。加急任务优先于排队中的普通任务。 |
| 设备管理 | P0 | 稳定设备 ID、目标设备路由、一次性配对、30 秒心跳和在线状态。 |
| 设备管理 | P1 | Agent 版本上报、设备撤销。 |
| 安全与运维 | P0 | 设备权限隔离、密钥轮换、回环之外强制加密传输、任务历史、结构化事件日志及 `/healthz`。 |

设备按 ID 路由。可以按门店为设备命名并为各账号分配设备。

「黑白位图」模式适合打印 Logo 或图片，可在提交前预览浏览器生成的黑白像素。支持 PNG、JPEG、WebP，图文合计最高 2048 点。常见打印宽度为 384 点和 576 点。服务端将 1 位位图编码成 ESC/POS `GS v 0` 指令。

「ESC/POS 文本」模式按 58 mm 的 32 列或 80 mm 的 48 列换行，中文占 2 列，双倍字体会减半每行列数。可选择换行或超过指定行数后截断。金额变量支持千分位和两位小数，时间变量接收带时区的 ISO 8601 时间，默认按 `Asia/Shanghai` 打印。二维码最多 512 个 UTF-8 字节。Code 128 接收可打印 ASCII，58 mm 最多 12 个字符，80 mm 最多 20 个字符。实际字体、编码、条码、切纸和出纸效果取决于机型及打印机配置。

批量提交、外部失败通知、指标面板、告警、缺纸/开盖探测、开钱箱、IP 自动发现、服务端图片预处理及多租户计费等产品化功能暂缓。

## 任务状态和日志

- `queued` 排队中。设备重连后可继续派发。排队满 24 小时后取消，每台设备最多 100 个未结束任务。
- `sent` 已下发，等待 Agent 回执。服务端最多等待 120 秒。Agent 最多等待 Windows 打印队列 45 秒。
- `acked` Windows 打印队列已接收。物理出纸由打印机决定。
- `error` 提交失败。确认尚未写入打印数据的失败最多下发 3 次，前两次失败后分别等待 2 秒和 4 秒。
- `timed_out` 等待回执或 Windows 队列提交超时，出纸结果未知。
- `uncertain` 断线、进程重启或 Windows 提交中断时未能确认结果。这类任务和超时任务会保留状态供核对。Agent 重连时可补报已记录的明确结果。
- `cancelled` 任务在排队阶段被取消。

任务历史保留最近 7 天。服务端向标准输出写入结构化事件，包含任务 ID、设备 ID、发起者 ID、类型和结果等元数据。小票正文、变量、密钥和 Agent 返回的自由文本错误不会写入日志。

## API

脚本使用 `Authorization: Bearer <token>`。可以用 `POST /api/devices/:id/operator-key` 轮换某台设备的密钥。轮换后旧密钥和用它登录的网页会话失效。

| 接口 | 用途 |
| --- | --- |
| `GET /healthz` | 检查进程和 SQLite 是否可读。 |
| `GET /api/devices` | 获取可访问的设备和在线状态。 |
| `POST /api/print` | 提交任务。`device_id` 指定目标设备，`priority` 可选 `normal` 或 `urgent`。 |
| `POST /api/print/preview` | 提交 `{ "receipt": {...} }`，获取文字排版的 `columns`、`lines` 和 `truncated`。 |
| `GET /api/jobs` | 查看最近 100 条可访问的任务，包括优先级和尝试次数。 |
| `DELETE /api/jobs/:id` | 取消排队中的任务。 |
| `GET /api/status` | 查看设备和队列汇总。 |
| `/api/users` | 管理员维护账号和设备授权。 |
| `/api/templates` | 管理个人小票模板。 |

`POST /api/print` 的内容字段使用 `receipt`、`test_page: true`、`content`、`bitmap` 或 `raw_data` 其中一种。`content` 是纯文本，`bitmap` 接收 `{width, height, data}`，每行补齐至整字节，最左像素在最高位，黑点为 1，整体用标准 Base64 编码。`raw_data` 接收标准 Base64，仅管理员可用。

结构化小票请求示例。

```json
{
  "device_id": "替换为设备 ID",
  "receipt": {
    "text": "{{store}}\n订单 {{order_no}}\n实付 {{amount}}\n{{time}}\n收银员 {{cashier}}",
    "paper_width": 58,
    "encoding": "gb18030",
    "currency": "CNY",
    "time_zone": "Asia/Shanghai",
    "variables": {
      "store": "城东店",
      "order_no": "A1001",
      "amount": 1234.5,
      "time": "2026-11-19T08:30:00Z",
      "cashier": "小王"
    },
    "qr_code": "{{order_no}}",
    "copies": 1,
    "cut": "partial",
    "overflow": "truncate",
    "max_lines": 200
  }
}
```

脚本可用 `Idempotency-Key` 传入业务单号，允许 1 至 128 位字母、数字和 `._:-`。同一发起者、设备和键在任务保留期内重复提交相同请求时返回原任务 ID 和 `replayed: true`，内容或优先级有变化时返回 `409`。工作台会为同次提交的失败重试保持同一个键。

## 本地验证

从 `print` 目录执行 `bun run test` 和 `bun run build`。集成测试使用临时数据库和模拟 Agent，覆盖任务恢复、重试、回执、路由、密钥和权限。Agent 目录运行 `go test .` 和 `go vet .`。实际出纸和设备指令需用本地打印机试打。
