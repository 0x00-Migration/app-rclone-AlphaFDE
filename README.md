# Rclone Sync

Rclone Sync 是一个运行在 Dopame OS 上的窗口应用，把 rclone 的本地远端管理、目录浏览、同步执行和传输历史集中到一个可视化界面。应用随构建产物分发官方 rclone v1.76.0，后端通过 AF_UNIX socket 驱动 `rclone rcd`，页面只访问同源 `/api`，不开放任何 TCP 端口。

所有同步进度和结果都来自真实 rclone 进程：字节、速度、ETA、当前文件、错误数取自 `core/stats`，完成状态取自 `job/status`。界面没有模拟进度或伪造数据。

- 应用入口：[`index.html`](index.html)
- 后端：[`server.js`](server.js)
- 前端逻辑：[`src/main.js`](src/main.js)
- 样式：[`src/styles.css`](src/styles.css)
- 应用与 action 配置：[`acde.config.jsonc`](acde.config.jsonc)
- 端到端测试：[`e2e/core.e2e.ts`](e2e/core.e2e.ts)
- 截图目录：[`docs/screenshots/`](docs/screenshots/)

## 核心功能

| 功能 | 入口 | 实现 |
| --- | --- | --- |
| 新建本地目录远端 | Remotes 页面表单 | `config/create`，`type: "local"`；应用保存远端名到绝对路径的映射 |
| 浏览远端目录 | Files 页面 | `operations/list`；进入子目录、返回上级、显示名称/类型/大小/修改时间 |
| 目录同步与实时进度 | Sync 页面 | `sync/sync` 异步任务 + `core/stats` / `job/status` 轮询 |
| 传输历史与错误详情 | History 页面 | JSON 状态持久化；详情含结果、耗时、错误摘要、计划变更和 rclone 日志尾部 |

### 新建本地远端

在 Remotes 页面填写远端名和已存在的本地目录，点击 Create local remote。应用会先校验名称、目录是否存在以及是否重名，再调用 rclone rc 的 `config/create` 创建 `local` 类型远端，并把本地路径映射保存到应用状态。

### 浏览目录

Files 页面按远端列出当前目录的文件夹和文件。文件夹可点击进入，Up one level 返回上级，Refresh folder 重新读取。列表显示大小和修改时间，路径会显示为 `remote:/sub/dir` 形式。

### 同步与实时进度

Sync 页面选择源/目标远端，可选填相对路径和排除规则。开始同步后界面每 800 毫秒读取一次 rclone 的真实统计，显示 Transferred、Speed、ETA、Errors、Current file 和进度条；完成后显示成功或失败原因。

`rclone sync` 会删除目标端多出的文件。建议先执行 Preview changes (dry run)，确认差异后再同步。

### 传输历史

每次预演和真实同步都会写入 History，包含开始/结束时间、源、目标、结果、耗时和错误摘要。详情对话框还展示传输量、速度、错误、规则集、计划、计划变更清单和 rclone 日志摘录。失败任务会保留 rclone 的原始错误信息。

## 新增功能

### 1. 同步预演（dry-run diff）

Sync 页面的 Preview changes (dry run) 会先对源和目标做递归文件列表比较，再用 rclone 的 dry-run 模式执行一次同步。界面展示新增、修改、删除的文件数量和总字节数，确认后点击 Start sync now 才真正写入目标。

实现细节：rclone rc 的 `sync/sync` 不识别顶层 `_dryRun` 参数，因此这里使用 `_config: { "DryRun": true }`。预演不会修改目标目录，这一点由端到端测试验证。

### 2. 排除规则编辑器

Exclusion rules 页面可以创建多个规则集，按 glob 模式、扩展名、目录、最小大小或最大大小添加 include/exclude 规则。规则集保存在应用状态中，可在 Sync 页面或 Plan 表单中选用；同步和预演都会把规则转换成 rclone `_filter`（`ExcludeRule`、`IncludeRule`、`MinSize`、`MaxSize`）后传给 rclone。

### 3. 同步计划

Plans 页面支持手动、按小时间隔、每天固定时间三种计划。计划保存源、目标、排除规则和调度信息，显示上次运行结果和下次运行时间，也可以 Run now 立即执行。调度器在应用后端内运行，每 15 秒检查一次；应用退出后不会继续调度（不使用系统 cron）。

### 4. 传输报告导出

History 详情对话框提供 Export CSV 和 Export JSON。报告由后端写入应用数据目录的 `exports/` 子目录，并在对话框中显示完整路径；Download copy 通过同源 `/api/exports/...` 下载，支持时也可以用 Save a copy… 调用系统保存对话框。CSV 使用固定列 `section,name,change,sizeBytes,modTime,details`。

## 界面与截图

截图使用临时目录 `/tmp/rclone-demo` 的真实同步数据，桌面视口为 1440×900，另有 390 宽响应式截图。

[![远端管理](docs/screenshots/01-remotes.png)](docs/screenshots/01-remotes.png)

[![目录浏览](docs/screenshots/02-files.png)](docs/screenshots/02-files.png)

[![同步实时进度](docs/screenshots/03-sync-progress.png)](docs/screenshots/03-sync-progress.png)

[![同步预演](docs/screenshots/04-sync-preview.png)](docs/screenshots/04-sync-preview.png)

全部截图：

| 文件 | 内容 |
| --- | --- |
| [`01-remotes.png`](docs/screenshots/01-remotes.png) | 远端管理 |
| [`02-files.png`](docs/screenshots/02-files.png) | 目录浏览 |
| [`03-sync-progress.png`](docs/screenshots/03-sync-progress.png) | 同步完成与实时统计 |
| [`04-sync-preview.png`](docs/screenshots/04-sync-preview.png) | dry-run 预览对话框 |
| [`05-history.png`](docs/screenshots/05-history.png) | 传输历史 |
| [`06-history-detail.png`](docs/screenshots/06-history-detail.png) | 失败任务详情与 rclone 日志 |
| [`07-rules.png`](docs/screenshots/07-rules.png) | 排除规则编辑器 |
| [`08-plans.png`](docs/screenshots/08-plans.png) | 同步计划 |
| [`09-export.png`](docs/screenshots/09-export.png) | JSON 报告导出 |
| [`10-remotes-dark.png`](docs/screenshots/10-remotes-dark.png) | 深色主题 |
| [`11-remotes-390.png`](docs/screenshots/11-remotes-390.png) | 390 宽响应式布局 |

界面使用原生语义元素：导航和操作是 `button`，输入有明确的 `label`，文件和历史是 `table`，对话框使用 `dialog` 并在打开时聚焦，进度使用带 `role="progressbar"` 和 `aria-valuenow` 的元素。加载、成功、失败状态都在页面内可见。

## 外部程序打包

### 版本与来源

- 程序：rclone
- 版本：v1.76.0（官方 stable）
- 官方下载目录：<https://downloads.rclone.org/v1.76.0/>
- 项目主页：<https://rclone.org/>
- 许可证：MIT，随包文件为 [`vendor/rclone/LICENSE`](vendor/rclone/LICENSE)

### 随包二进制与校验值

当前仓库包含以下平台。`acde.config.jsonc` 的 `backend.files` 设置为 `["vendor/rclone"]`，构建时会把整个目录放进 `.acde/backend/vendor/rclone`；后端用 `import.meta.dir` 拼出随包路径启动，不读取系统 PATH。

| 平台 | 随包路径 | 官方 zip | zip SHA-256 | 安装后二进制 SHA-256 |
| --- | --- | --- | --- | --- |
| macOS arm64 | `vendor/rclone/darwin-arm64/rclone` | `rclone-v1.76.0-osx-arm64.zip` | `e72dc90b70f4947a7b72b61bde4a4fbba5777b2874fb448951ffdde67ebd0ab7` | `da7c43d491e41966f4af7f5f4ac34f7dac2c8866e3675393ef0316ebc57ccd42` |
| Linux arm64 | `vendor/rclone/linux-arm64/rclone` | `rclone-v1.76.0-linux-arm64.zip` | `ee169016675e23a69d77240565133ff7dbc9b33d16fa8f7053d4af39f1eaeb78` | `ee07f4d157b53d7b3e4f428aa292b30c1958525eb43afa49291b9b6e988a0ea3` |
| Linux x64 | `vendor/rclone/linux-x64/rclone` | `rclone-v1.76.0-linux-amd64.zip` | `b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7` | `62e4d3e5432f2c685f1834b8bb342058ff0611c99d048aeb44bb8d8fd611527e` |

`scripts/fetch-tools.mjs` 的流程是：读取官方 `SHA256SUMS`，下载对应 zip，计算 zip 的 SHA-256 并与官方值逐字比较，校验通过后才解压并安装到 `vendor/rclone/<platform>/`。校验不通过会直接以非零状态退出，不会留下不可信的二进制。

### 更新版本

```sh
RCLONE_VERSION=1.76.0 node scripts/fetch-tools.mjs --platform darwin-arm64
RCLONE_VERSION=1.76.0 node scripts/fetch-tools.mjs --platform linux-arm64
RCLONE_VERSION=1.76.0 node scripts/fetch-tools.mjs --platform linux-x64
```

把 `RCLONE_VERSION` 改成新的官方版本即可升级；脚本会重新按官方 `SHA256SUMS` 校验。升级后请同步更新本文件的版本、来源 URL 和两个 SHA-256 值，再执行 `acdev build`。

### 其他平台

脚本还支持 `darwin-x64`（Intel Mac）和 `win32-x64`（Windows x64）：

```sh
node scripts/fetch-tools.mjs --platform darwin-x64
node scripts/fetch-tools.mjs --platform win32-x64
```

脚本需要 Node 18+ 和 PATH 中的 `unzip`。下载后重新构建即可把新平台的二进制带入产物；未随包提供的平台会在启动时返回 `tool_missing`，错误信息会提示对应的获取命令。macOS arm64、Linux arm64、Linux x64 之外的平台目前不预置二进制，这是本仓库的已知限制。

### 运行方式与隔离

后端以如下参数启动私有 rclone daemon：

```text
rclone rcd --rc-addr unix://$ACDE_APP_SOCKETS/rclone.sock --rc-no-auth \
  --config $ACDE_APP_DATA/rclone.conf --log-file $ACDE_APP_DATA/rclone.log \
  --log-level INFO --rc-job-expire-duration 24h --rc-job-expire-interval 5m
```

rclone 的配置、日志、状态和导出报告都放在运行时提供的 `ACDE_APP_DATA` 目录；Unix socket 放在 `ACDE_APP_SOCKETS`。页面只通过同源 `/api` 访问后端，后端再用 `node:http` 的 `socketPath` 访问 rclone。整个链路没有监听公网 TCP 端口，也不读取用户自己的 rclone 配置。

## 快速开始

前置条件：acdev 1.2.3、Bun。首次安装依赖：

```sh
export PATH="$HOME/.acdev/bin:$PATH"
bun install
acdev doctor
```

开发运行（有窗口）：

```sh
acdev dev
```

无显示环境或自动化验证：

```sh
acdev dev --headless
acdev inspect
acdev shot rclone-sync -o /tmp/rclone-sync.png
```

构建与测试：

```sh
acdev check
acdev check --platform linux
acdev build
acdev test
```

`acdev build` 会生成 `.acde/` 包；`acdev test` 会为每个测试启动独立的 headless 会话。

## 总管操作指南

总管可以按无障碍角色 + 名称操作界面。以下名称与 `acdev inspect` / Playwright 的 accessible name 一致。

### 核心流程

1. 新建远端：点击 `button "Remotes"`，填写 `textbox "Remote name"` 和 `textbox "Local folder"`，点击 `button "Create local remote"`。成功状态为 `Created remote <name>`。
2. 浏览目录：点击 `button "Files"`，在 `combobox "Remote to browse"` 选择远端，点击 `button "Open folder <name>"` 进入子目录，点击 `button "Up one level"` 返回；`table "Remote files"` 显示大小和修改时间。
3. 预演：点击 `button "Sync"`，选择 `combobox "Source remote"` 和 `combobox "Destination remote"`，填写 `textbox "Source path"` / `textbox "Destination path"`，点击 `button "Preview changes (dry run)"`；在 `dialog "Dry-run preview"` 中查看差异。
4. 真实同步：关闭预演或直接点击 `button "Start sync"`；`progressbar "Sync progress"` 与 `Transferred`、`Speed`、`ETA`、`Errors`、`Current file` 会实时更新。成功后页面显示 `Sync finished successfully`。
5. 查看历史：点击 `button "History"`，在 `table "Transfer history"` 中点击 `button "Open details for transfer <id>"`；在 `dialog "Transfer details"` 中查看错误、计划和日志，并可用 `button "Export CSV"` / `button "Export JSON"` 导出。
6. 规则与计划：`button "Exclusion rules"` 创建/编辑规则集；`button "Plans"` 创建计划，`button "Run plan <name> now"` 立即执行。

### 自动化定位示例

```ts
await app.getByRole('button', { name: 'Remotes' }).click()
await app.getByRole('textbox', { name: 'Remote name' }).fill('demo')
await app.getByRole('textbox', { name: 'Local folder' }).fill('/tmp/rclone-demo/source')
await app.getByRole('button', { name: 'Create local remote' }).click()

await app.getByRole('button', { name: 'Files' }).click()
await app.getByRole('combobox', { name: 'Remote to browse' }).selectOption('demo')
await app.getByRole('button', { name: 'Open folder docs' }).click()

await app.getByRole('button', { name: 'Sync' }).click()
await app.getByRole('combobox', { name: 'Source remote' }).selectOption('demo')
await app.getByRole('combobox', { name: 'Destination remote' }).selectOption('backup')
await app.getByRole('button', { name: 'Preview changes (dry run)' }).click()
await app.getByRole('dialog', { name: 'Dry-run preview' }).getByRole('button', { name: 'Start sync now' }).click()
await expect(app.getByText(/Sync finished successfully/)).toBeVisible()
```

## 总管 Actions

4 个 action 都声明在 [`acde.config.jsonc`](acde.config.jsonc)，页面通过 `acde:actions` 的 `actions.handle(name, handler)` 注册，和 UI 使用同一套后端 `/api` 路由。`acdev action` 返回的 JSON 顶层还会带 `approved` 字段（本机会话为 `false`），下面示例省略该字段。

| Action | 输入 | 成功输出 | 说明 |
| --- | --- | --- | --- |
| `create_local_remote` | `{name, path}` | `{name, path}` | 创建 `local` 类型远端；目录必须已存在 |
| `list_remote` | `{remote, path}` | `{entries: [{name, isDir, size, modTime}]}` | `path` 可为空字符串表示远端根目录 |
| `sync_directory` | `{source, destination}` | `{jobId}` | 启动后台真实同步，目标端多余文件会被删除 |
| `get_transfer_status` | `{jobId}` | `{state, bytes, speed, eta, errors, ...}` | 轮询直到 `success` 或 `failed` |

调用示例：

```sh
export PATH="$HOME/.acdev/bin:$PATH"
mkdir -p /tmp/rclone-demo/source /tmp/rclone-demo/destination

acdev action rclone-sync create_local_remote '{"name":"demo","path":"/tmp/rclone-demo/source"}'
acdev action rclone-sync create_local_remote '{"name":"backup","path":"/tmp/rclone-demo/destination"}'
acdev action rclone-sync list_remote '{"remote":"demo","path":""}'
acdev action rclone-sync sync_directory '{"source":"demo:docs","destination":"backup:docs"}'
acdev action rclone-sync get_transfer_status '{"jobId":"h_mxe0cd7s_a1b0ae30"}'
```

本机实测的真实返回示例：

```json
{
  "ok": true,
  "output": {
    "entries": [
      { "name": "docs", "isDir": true, "size": 0, "modTime": "2026-12-08T08:44:32.533617721+08:00" },
      { "name": "cache.tmp", "isDir": false, "size": 12, "modTime": "2026-12-08T08:50:04.446572490+08:00" }
    ]
  }
}
```

```json
{
  "ok": true,
  "output": {
    "name": "readme_demo",
    "path": "/tmp/rclone-demo/src"
  }
}
```

```json
{
  "ok": true,
  "output": {
    "state": "success",
    "bytes": 0,
    "totalBytes": 0,
    "speed": 0,
    "eta": null,
    "errors": 0,
    "error": "",
    "currentFile": "",
    "progress": 100,
    "startedAt": "2026-12-08T01:15:30.664Z",
    "finishedAt": "2026-12-08T01:15:31.162Z"
  }
}
```

传入不存在的 job ID 会以非零状态退出并返回：

```json
{
  "error": {
    "code": "not_found",
    "message": "Transfer job not found."
  }
}
```

`sync_directory` 使用 `remote:path` 形式；远端名必须是已创建的远端。它不接受过滤规则（规则由 UI/计划使用），每次都会执行真实同步。

## 实现说明

- 前端：原生 ES modules，无框架、无 CDN；`src/api.js` 统一封装同源 API，保留后端的 `code`、`message`、`nextStep`。
- 后端：`server.js` 导出 `fetch` 处理 `/api/*`，管理 rclone 子进程、任务状态、JSON 持久化和计划调度。
- 任务轮询：每 800 毫秒读取 `job/status` 与 `core/stats`；`core/stats` 使用 `_group` 与历史记录 id 绑定，避免不同任务的数据串扰。
- 计划调度：后端每 15 秒执行一次 `checkSchedules`；interval 范围为 1 到 10080 分钟，daily 使用 24 小时 `HH:MM`。
- 安全校验：源和目标必须是不同的目录，且不能互相包含；路径解析后必须仍位于远端根目录内，防止 `..` 逃逸。
- 历史容量：最多保留 100 条；单条任务最多保存 5000 个文件/差异项，超出时标记 truncated。
- 应用状态：`state.json`、`rclone.conf`、`rclone.log`、`exports/` 都在 `ACDE_APP_DATA` 下；Unix socket 在 `ACDE_APP_SOCKETS/rclone.sock`。

## 验证

本机实测（2026-12-08，macOS arm64）：

```text
$ acdev check
ok: rclone-sync, app (acde.config.jsonc)
ok: macos (desktop, standalone): every required capability is there

$ acdev check --platform linux
ok: rclone-sync, app (acde.config.jsonc)
ok: linux (session, desktop, standalone): every required capability is there

$ acdev build
acdev: built app rclone-sync into .acde

$ acdev test
3 pass
0 fail
36 expect() calls
acdev test: 3 tests in 1 file: 3 passed, 0 failed
```

`acdev build` 会提示 backend 约 241 MB，这是随包的三个平台官方 rclone 二进制导致的预期告警，不是缺失文件。

端到端测试覆盖：

1. `core UI: create remote, browse folders, sync and see history`：通过 UI 创建两个远端、浏览子目录、返回上级、真实同步、验证目标文件与多余文件删除、查看历史。
2. `actions: create remote, list remote, sync directory, poll transfer status`：通过 action 完成创建、列目录、同步、轮询状态，并验证不存在的 job 返回 `not_found`。
3. `new features: dry-run preview, exclusion rules, plans and report export`：验证 dry-run 不写目标、排除规则生效、计划 Run now、历史详情和 CSV 报告内容。

## CI

仓库使用 [`.github/workflows/check.yml`](.github/workflows/check.yml)，在 `ubuntu-24.04` 上安装 acdev 1.2.3，执行 `bun install --frozen-lockfile`、`acdev check --platform linux` 和 `acdev build`，并上传 `.acde/` 构建产物。CI 只做配置检查和构建，不运行需要图形会话的端到端测试；端到端测试在本机用 `acdev test` 运行。

## 已知限制

- 随包二进制覆盖 macOS arm64、Linux arm64、Linux x64；Intel Mac 和 Windows x64 需要先运行 `scripts/fetch-tools.mjs` 再构建。所有平台都需要 `unzip` 才能执行获取脚本。
- 只支持本地目录类型的远端，不提供 S3、WebDAV、OAuth 等远程后端。
- `rclone sync` 会删除目标端多余文件，且没有撤销功能；请先使用 dry-run 预览。
- 应用内计划只在后端运行时调度，应用退出后不会执行；没有使用系统 cron。
- 历史最多 100 条，文件/差异列表最多 5000 项；超出的内容会被截断而不是写入磁盘。
- 导出报告保存在应用数据目录，应用不会自动清理旧的导出文件。
- 构建产物较大（约 241 MB），因为同时携带三个平台的 rclone 二进制；这是有意的跨平台取舍。
- 本地 API 没有额外认证，但只通过应用内的 AF_UNIX socket 和同源 `/api` 暴露，不监听 TCP。

## 目录结构

```text
acde.config.jsonc          应用、窗口、后端和 4 个 action 的声明
index.html                 语义化页面结构
src/main.js                视图、表单、进度、对话框和 action 处理器
src/api.js                 同源 API 封装
src/styles.css             浅色/深色主题与响应式布局
server.js                  rclone rcd 生命周期、同步、历史、计划、导出
e2e/core.e2e.ts            3 个端到端测试
scripts/fetch-tools.mjs    官方二进制下载、SHA-256 校验与安装
vendor/rclone/             随包二进制、许可证
docs/screenshots/          验收截图
```
