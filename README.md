# 远程打印工作台

在自有服务器上运行 Bun 服务。Windows 电脑运行 `PrintAgent.exe` 后，主动连接服务端并接收分配给该设备的任务。网页支持编辑文案、添加图片、预览黑白小票和查看任务进度。

## 启动服务

使用 Bun 1.4.4 或兼容版本。服务使用 Bun 内置的 SQLite 和 WebSocket，前端由服务端直接提供。

在项目根目录运行以下 PowerShell 命令进行本机验证。示例会生成随机管理员密钥并在终端显示，重启服务时可重新设置。

```powershell
Set-Location server
$env:PRINT_API_SECRET = bun -e 'console.log(crypto.getRandomValues(new Uint8Array(32)).toHex())'
$env:PRINT_SERVER_HOST = '127.0.0.1'
$env:PRINT_SERVER_PORT = '9100'
Write-Host $env:PRINT_API_SECRET
bun run start
```

打开 `http://127.0.0.1:9100`，使用本次设置的 `PRINT_API_SECRET` 登录。密钥用于管理员网页和受信任的服务端 API 调用，请仅交给管理员。

在 Linux 服务器上，从项目的 `server` 目录运行 `bun run start`，通过进程管理器设置以下环境变量。部署时使用固定的高强度随机密钥和持久数据目录，将 SQLite 文件保存在服务可读写的位置。

| 环境变量 | 用途 |
| --- | --- |
| `PRINT_API_SECRET` | 必填。管理员密钥，建议使用 32 字节随机值。 |
| `PRINT_SERVER_HOST` | 监听地址。通过同机反向代理对外服务时可设置为 `127.0.0.1`。 |
| `PRINT_SERVER_PORT` | 端口，默认 `9100`。 |
| `PRINT_DB_PATH` | SQLite 文件路径，默认当前工作目录下的 `print.sqlite`。 |

公网部署使用 HTTPS，反向代理须转发 `/ws` 的 WebSocket 请求并保留原始 `Host` 和 HTTPS 协议信息。以下是 Caddy 配置示例。

```caddy
print.example.com {
    reverse_proxy 127.0.0.1:9100
}
```

服务按单个 Bun 进程运行。设备连接和浏览器会话在进程内维护，设备凭证、队列和任务历史通过 SQLite 持久化。服务重启后客户端自动重连，浏览器需要重新登录。

## 编译和分发 Windows 客户端

在 Windows 的项目根目录执行以下命令。当前 `go.mod` 要求 Go 1.26.1 或更高版本。

```powershell
Set-Location agent
go build -ldflags='-H windowsgui -s -w' -o ../PrintAgent.exe .
```

`PrintAgent.exe` 是实际运行的便携程序，用户可以直接双击使用。`PrintAgentSetup.exe` 是可选的安装包，负责复制程序、创建快捷方式并设置登录时启动。直接分发 `PrintAgent.exe` 即可使用本项目。

把 `PrintAgent.exe` 放在服务端的项目根目录，与 `server` 目录同级。网页顶部会出现「下载客户端」，下载地址为 `/download/PrintAgent.exe`。也可以把该文件直接发给用户。

## 配对与打印

1. 管理员在「设备管理」中添加设备，保存网页访问密钥。配对码有效期为 15 分钟，只能使用一次。
2. 用户在装好打印机驱动的 Windows 电脑上打开 `PrintAgent.exe`，选择系统中已安装的打印机，输入 HTTPS 服务地址和一次性配对码。客户端显示 `CONNECTED - READY` 后可以接收任务。
3. 用户在浏览器打开同一服务地址，用该设备的网页访问密钥登录。这个密钥只允许查看该设备和它的任务、向该设备提交任务或取消排队任务。管理员可以查看并选择所有设备。
4. 在「创建任务」中编辑文案、添加图片并选择设备实际支持的打印点宽。提交前可查看与发送内容一致的黑白位图预览。

客户端配置和日志在 `%LOCALAPPDATA%\Print Agent`，设备令牌由 Windows DPAPI 保护。旧版共享密钥客户端需要换成新版并重新配对。程序会尝试沿用旧配置中的打印机名称和服务器地址。

需要更换打印机或服务地址时，先从托盘退出客户端，在网页对该设备发起重新配对，然后运行 `PrintAgent.exe -setup` 并输入新码。重新配对会使旧客户端凭证失效，并保留这个设备的网页访问密钥和排队任务。撤销设备会同时使客户端凭证和网页访问密钥失效，并取消尚在排队的任务。

## 打印格式和任务状态

- 网页在浏览器中将文案和 PNG、JPEG、WebP 图片合成为 1 位黑白位图。中文以页面渲染结果发送。可调整图片的黑白阈值。
- 常见选项为 58 mm 的 384 点和 80 mm 的 576 点，请按机型有效打印宽度选择。位图高度上限为 2048 点。服务端把位图转换为分段的 ESC/POS `GS v 0` 指令，适用于实现该命令且能接收 RAW 数据的热敏小票机。具体型号的打印范围和输出效果以设备为准。
- 离线设备的任务会在上线后派发，排队超过 24 小时会自动取消。排队中的任务可手动取消，完成或结束的任务保留最近 7 天的历史信息。
- 「已交给打印队列」表示 Windows 打印队列接受了任务，实际出纸由打印机决定。如果发送后断线、服务重启或等待回执超时，任务会显示「投递结果未知」。这类任务不会自动重发，以免重复出纸。
- 网页支持浅色、深色、跟随系统和自定义主题色。外观设置只保存在当前浏览器。

## API

现有脚本可继续用 `Authorization: Bearer <PRINT_API_SECRET>` 调用接口。

| 接口 | 用途 |
| --- | --- |
| `GET /api/devices` | 获取可访问的设备和在线状态。 |
| `POST /api/print` | 使用 `device_id` 指定目标设备，提交 `content`、`bitmap` 或 `raw_data` 其中之一。 |
| `GET /api/jobs` | 查看最近 100 条可访问的任务状态。 |
| `DELETE /api/jobs/:id` | 取消排队中的任务。 |
| `GET /api/status` | 查看设备和队列汇总。 |

只存在一个可访问设备时，`POST /api/print` 可以省略 `device_id`。`content` 走原有 ESC/POS 文本模式，字符显示依赖机型。`bitmap` 接收 `{width, height, data}`，数据是逐行补齐至整字节的 1 位位图，最高位对应行内最左像素，黑点为 1，并以标准 Base64 编码。`raw_data` 是仅管理员可提交的 Base64 原始打印数据。

## 测试

在 `server` 目录执行 `bun test`。集成测试创建独立的本地服务，并使用代码内的 WebSocket 客户端和临时数据库验证配对、派单和位图编码。
