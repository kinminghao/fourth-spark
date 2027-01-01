# 部署运维

## 依赖总览

Vianes 提供**零 Node.js / npm、零 Docker** 的独立单二进制分发（前端资源与 SQL 迁移已全部内嵌），并内置托管 **嵌入式 PostgreSQL 16**。

| 依赖 | 用途 | 必须？ |
|------|------|--------|
| `git` | 仓库与 Worktree 管理 | 是 |
| Agent CLI（OpenCode / Claude Code / Antigravity / Codex） | 驱动代码会话 | 按需（至少安装一个即可运行任务；未安装时服务仍可启动） |
| 外部 PostgreSQL (`DATABASE_URL`) | 替代内置嵌入式 PostgreSQL 16 | 否 |
| Node.js + npm | 备选安装渠道（`npm install -g`） | 否 |
| Docker | 仅老用户数据迁移或遗留 `FOURTH_SPARK_DB_MODE=docker` | 否 |

---

## 桌面应用安装（macOS / Linux / Windows）

GitHub Releases 提供开箱即用的 Electron 桌面客户端（内置 `fourth-spark` 单二进制与嵌入式 PostgreSQL 16 托管，零 Node.js / Docker 依赖）：

| 平台 | 安装包 |
|------|--------|
| macOS Apple Silicon (`arm64`) | `Fourth-Spark-<version>-darwin-arm64.dmg` |
| macOS Intel (`x64`) | `Fourth-Spark-<version>-darwin-x64.dmg` |
| Linux `x64` / `arm64` | `Fourth-Spark-<version>-linux-<arch>.deb`（推荐 Ubuntu/Debian）或 `.AppImage` |
| Windows `x64`（WSL2 桥接） | `Fourth-Spark-<version>-win-x64-setup.exe` |

核心能力与注意事项：
- **首次启动**：启动页会实时展示嵌入式 PostgreSQL 16 下载校验进度与迁移状态；就绪后无缝切换至工作台，并在本地稳定复用端口以保留界面偏好。
- **Windows 原生壳 + WSL2 桥接**：
  - 安装包内随附 Linux `x64` 单二进制，首次启动自动检测本机 WSL2 发行版（自动忽略 `docker-desktop` 等容器系统发行版），通过安全的 `stdin` 流式管道将引擎原子同步至 WSL ext4 的 `~/.fourth-spark/bin/fourth-spark` 并托管内嵌 PostgreSQL 16。
  - 若尚未安装 WSL2、未安装用户发行版或仅有 WSL 1，启动页会展示中文诊断向导，支持**一键以管理员权限安装/升级 WSL2**、复制手动命令、重新检测，或随时点击**切换到远程服务器**作为无需 WSL2 的逃生舱。
  - 当环境关闭 `localhostForwarding` 时，桌面壳会自动降级至 WSL2 `eth0` 虚拟网卡地址直连；如需保持固定 `127.0.0.1` 源站，建议在 `%USERPROFILE%\.wslconfig` 启用 `localhostForwarding=true` 或 `networkingMode=mirrored`。
  - **Windows Defender SmartScreen 提示**：当前阶段 `.exe` 安装包尚未进行付费 EV / Trusted Signing 代码签名，首次运行若弹出 SmartScreen 提示，点击「更多信息 → 仍要运行」即可。
  - 托盘与「引擎」菜单支持**切换 WSL 发行版**、直接打开 `\\wsl.localhost\...` 日志目录以及在 WSL 内**安装 CLI 到 PATH**（创建 `~/.local/bin/fourth-spark` 软链）；仍完全保留下方的纯 WSL 命令行 `install.sh` 独立用法。
- **macOS 未签名首次打开**：当前阶段安装包尚未进行 Apple Developer ID 签名与公证，从浏览器下载后若被 Gatekeeper 拦截，可运行：
  ```bash
  xattr -dr com.apple.quarantine "/Applications/Vianes.app"
  ```
  或在「系统设置 → 隐私与安全性」中点击「仍要打开」。
- **旧版桌面端平滑升级**：从旧版 `Fourth Spark.app` 升级至 `Vianes.app` 时，业务数据目录 `~/.fourth-spark` 保持不变，桌面端首次启动还会自动从旧 `Fourth Spark` `userData` 目录无损继承界面偏好与本地存储，无需重新配置。
- **Linux AppImage 说明**：在启用严格 AppArmor 的 Ubuntu 24.04+ 上推荐优先安装 `.deb`；若使用 `.AppImage` 遇到 SUID sandbox 提示，可附带 `--no-sandbox` 启动。
- **系统托盘与多模式**：关闭窗口默认驻留托盘继续运行后端（Linux 缺失托盘扩展时退化为正常退出）；可随时通过托盘菜单**切换到远程服务器**、**查看日志**或一键**安装 CLI 到 PATH**（安全复制至 `~/.fourth-spark/bin/fourth-spark` 并建立软链，不破坏应用包）。

### macOS 本地源码编译安装

无需 Apple Developer 账号或从 GitHub Releases 下载安装包，可直接在本机源码编译打包（通常不带 `com.apple.quarantine` 属性）：

```bash
# 仅构建 .app（最快）并安全备份替换 /Applications/Vianes.app（需先退出正在运行的应用）
bun run desktop:install:mac -- --install

# 构建 .dmg 安装包并复制到桌面（不改动 /Applications）
bun run desktop:install:mac -- --dmg --output-dir "$HOME/Desktop"

# 指定架构（默认自动识别 arm64 / x64）或仅构建 .app 不安装
bash scripts/install-desktop-mac.sh --dir --arch arm64
```

脚本会自动串联 `scripts/build.sh bun-darwin-<arch>` → `stage-sidecar.ts --binary` → `packages/desktop` 构建 → `electron-builder` 打包，并校验内置 sidecar 架构、可执行权限以及无 `com.apple.quarantine`。替换 `/Applications/Vianes.app` 前请确认源码提交不低于已安装版本，避免触发数据库降级拦截。

### 边开发边用（日常版 + 开发版双开隔离）

保持日常 `/Applications/Vianes.app`（`127.0.0.1:3000`、`~/.fourth-spark`）持续运行的同时，使用隔离脚本拉起开发版：

```bash
# 1. 启动隔离开发后端 (:3100) + Vite 前端 (:5174)，Ctrl+C 一键干净退出
bun run dev:isolated

# 2. 按需双开独立开发 Electron 窗口（Remote 模式直连开发 Vite，不抢日常单实例锁）
bun run dev:isolated:desktop

# 也可单独启动各子服务，或开启 --isolated-home 进一步隔离硬编码 HOME 路径
bash scripts/dev-isolated.sh server --isolated-home
bash scripts/dev-isolated.sh web
```

默认隔离项：
- **数据与临时目录**：`FOURTH_SPARK_DATA_DIR=~/.fourth-spark-dev` 与 **`FOURTH_SPARK_TMP_DIR=~/.fourth-spark-dev/tmp`**（关键：隔离 OpenCode 孤儿进程 PID 文件 `pid-map.opencode.json`，防止开发服务误杀日常版 OpenCode 进程）。
- **端口与环境变量**：后端 `127.0.0.1:3100`、Vite `127.0.0.1:5174`（`--strictPort` + `VITE_API_TARGET`）、OpenCode 端口段 `8201–8299`；清除 `DATABASE_URL` 并以 `bun --no-env-file` 启动以防误连日常数据库；自动复用本机已有 `~/.fourth-spark/pg/runtime/16.16.0/bin` 可执行程序（数据目录仍完全独立）。
- **Electron 双开**：使用独立 `~/.fourth-spark-dev-shell` 数据目录、独立 `--user-data-dir`（分离 `SingletonLock`）并自动写入 `remote` 模式 `desktop.json` 指向开发 Vite。
- **`--isolated-home` 说明**：可选将开发后端 `HOME` 设为 `~/.fourth-spark-dev/home`，进一步隔离 `~/.fourth-spark/worktrees`、`~/.fourth-spark/repos` 与 `~/.config/opencode`（代价是需在开发 `HOME` 下单独配置 Agent CLI 登录与 SSH）。

---

## 快速安装（命令行：零 Node/npm、零 Docker）

支持 **macOS（Apple Silicon / Intel）**、**Linux（x64 / arm64）** 与 **Windows WSL**：

```bash
curl -fsSL https://raw.githubusercontent.com/kinminghao/fourth-spark/main/scripts/install.sh | bash
```

安装脚本会自动完成：
1. 检测当前 OS 与 CPU 架构（`darwin-arm64` / `darwin-x64` / `linux-x64` / `linux-arm64`）
2. 从 GitHub Releases 下载对应平台压缩包与 `SHA256SUMS.txt` 并执行强制 SHA-256 校验
3. 解压单文件 `fourth-spark` 至 `~/.fourth-spark/bin/fourth-spark`（若 `~/.local/bin` 存在且可写则自动创建软链）
4. 执行 `fourth-spark --version` 验证可用性

常用安装选项：

```bash
# 安装指定版本
curl -fsSL https://raw.githubusercontent.com/kinminghao/fourth-spark/main/scripts/install.sh | bash -s -- --version 0.5.0

# 安装最新 canary 预发布版本
curl -fsSL https://raw.githubusercontent.com/kinminghao/fourth-spark/main/scripts/install.sh | bash -s -- --canary

# 自定义安装目录或仅预检（不写入磁盘）
sh scripts/install.sh --dir ~/.local/bin
sh scripts/install.sh --dry-run
```

支持的环境变量：`FOURTH_SPARK_REPO`（自定义 Release 仓库）、`FOURTH_SPARK_INSTALL_DIR`（默认 `~/.fourth-spark/bin`）。

### 启动服务

```bash
fourth-spark start
```

首次启动会自动下载校验并初始化嵌入式 PostgreSQL 16（视网络约 1–3 分钟），随后执行数据库迁移并在后台启动服务。就绪后访问 **http://localhost:3000**。

### Linux / Windows WSL 命令行用法

- 在 Linux 服务器或 Windows WSL2 中，直接运行 `fourth-spark start`、`fourth-spark status`、`fourth-spark stop` 即可获得完整的一等公民命令行体验。
- **Windows WSL2**：WSL2 会自动将 `localhost` 端口转发到 Windows 宿主，在 WSL 中运行 `fourth-spark start` 后，直接在 Windows 浏览器打开 `http://localhost:3000` 即可。
- **非 root 限制**：PostgreSQL 禁止以 `uid 0`（root）运行，请以普通用户执行；若必须在 root 容器中运行，请通过 `DATABASE_URL` 连接外部 PostgreSQL。

---

## 数据库模式

### 1. 默认：托管嵌入式 PostgreSQL 16

未设置 `DATABASE_URL` 时，Vianes 自动托管本地嵌入式 PostgreSQL 16（仅监听 `127.0.0.1` 动态空闲端口）：

- **数据目录**：`~/.fourth-spark/pg/data/16`（权限 `0700`）
- **运行时缓存**：`~/.fourth-spark/pg/runtime/16.16.0/`（下载后校验官方 SHA-256）
- **自动迁移前备份**：每次执行新迁移前自动备份快照至 `~/.fourth-spark/backups/`
- **运行时状态文件**：`~/.fourth-spark/runtime.json`（记录 `pid`、真实监听 `port`、`host`、`dbMode`、`pgPort`、`pgPid`）
- **优雅停机**：退出时按反向顺序关闭 HTTP 与连接池，并向 `postgres` 发送 `SIGINT`（Fast Shutdown）安全落盘

内网或特殊环境覆盖项：
- `FOURTH_SPARK_PG_MIRROR`：指定自定义 PostgreSQL 二进制镜像前缀
- `FOURTH_SPARK_PG_BIN_DIR`：指向本机已安装的 PostgreSQL 16 `bin` 目录（跳过下载，适用于老旧 glibc/macOS 系统）

### 2. 从旧 Docker 容器无损迁移数据

如果你之前使用 Docker 运行 Vianes（原 Fourth Spark，默认容器名 `fourth-spark-db`），升级到嵌入式 PostgreSQL 16 后可执行：

```bash
# 先确保 fourth-spark 已停止，且旧 Docker 容器处于运行状态
fourth-spark stop
fourth-spark db migrate-from-docker

# 支持自定义容器名或数据目录
fourth-spark db migrate-from-docker --container fourth-spark-db --data-dir ~/.fourth-spark
```

该命令会使用 `pg_dump -Fc` 导出快照到 `~/.fourth-spark/backups/`，再恢复至嵌入式 PostgreSQL 16 并校验表数量；**不会修改或删除原有 Docker 容器与卷**。

### 3. 外置 PostgreSQL（可选）

设置 `DATABASE_URL` 后，Vianes 自动切换为外置数据库模式，不再下载或启动嵌入式 PostgreSQL：

```bash
export DATABASE_URL="postgresql://fourth_spark:password@127.0.0.1:5432/fourth_spark"
fourth-spark start
```

> 遗留兼容：如需临时沿用旧的 Docker Compose 模式，可显式设置 `FOURTH_SPARK_DB_MODE=docker`（需本机安装 Docker 与 Docker Compose）。

---

## 备选安装方式：npm

如果环境中已有 Node.js / npm，仍可通过 npm 安装：

```bash
npm install -g fourth-spark
fourth-spark start
```

npm 会通过平台专属 `optionalDependencies` 子包自动安装预编译单二进制（零 `postinstall` 脚本）：

| 平台 | npm 平台子包 | GitHub Release 产物 |
|------|--------------|---------------------|
| macOS arm64 | `fourth-spark-darwin-arm64` | `fourth-spark-darwin-arm64.tar.gz` |
| macOS x64 | `fourth-spark-darwin-x64` | `fourth-spark-darwin-x64.tar.gz` |
| Linux x64 | `fourth-spark-linux-x64` | `fourth-spark-linux-x64.tar.gz` |
| Linux arm64 | `fourth-spark-linux-arm64` | `fourth-spark-linux-arm64.tar.gz` |
| Windows x64 | `fourth-spark-windows-x64` | `fourth-spark-windows-x64.zip` |

---

## 安装 Agent 运行时（按需）

Vianes 支持多款 Agent CLI，至少安装一个即可开展对话任务：

- **OpenCode CLI**：`brew install opencode-ai/tap/opencode`（macOS）或 `curl -fsSL https://opencode.ai/install | bash`（Linux）
- **Claude Code CLI**：`npm install -g @anthropic-ai/claude-code`
- **Antigravity (`agy`)** / **Codex (`codex`)**：按各自官方文档安装即可

---

## CLI 命令详解

### `fourth-spark` / `fourth-spark serve`

前台启动服务（`Ctrl-C` 优雅停机），默认托管嵌入式 PostgreSQL 16：

```bash
fourth-spark serve [--port PORT] [--host HOST] [--data-dir DIR] [--no-update-check] [--managed-by-desktop]
```

- `--port PORT` — 监听端口（支持 `0` 由系统分配空闲端口，默认 `3000`）
- `--host HOST` — 绑定地址（如 `127.0.0.1`，默认所有网卡）
- `--data-dir DIR` — 自定义数据目录（默认 `~/.fourth-spark`）
- `--no-update-check` — 跳过启动更新检查
- `--managed-by-desktop` — 桌面壳受管模式：
  - 禁用 stdout 普通日志（全部写入日志文件/stderr），仅通过 stdout 输出带 `__FOURTH_SPARK_EVENT__ ` 前缀的 NDJSON 握手帧（`phase` / `ready` / `error` / `stopping`，`protocol: 1`）
  - 监听 `stdin` 的 `{"type":"shutdown"}` 指令触发优雅停机，并启用 `stdin` EOF Watchdog 防止父进程异常退出产生孤儿进程或残留 PG

### `fourth-spark start`

后台守护启动（支持 `--port`、`--host`、`--data-dir`、`--no-update-check`）：

1. 检查 `~/.fourth-spark/runtime.json` 避免重复启动
2. 以 detached 模式拉起 `fourth-spark serve`
3. 轮询 `runtime.json` 与 `/api/health` 直到就绪（首次下载 PG 给足 180s 等待窗口）
4. 输出真实 `PID`、`URL`、数据库状态与日志路径

### `fourth-spark stop`

优雅停止后台服务（支持 `--data-dir`）：

1. 读取 `~/.fourth-spark/runtime.json` 获取主进程 `pid` 与嵌入式 PG `pgPid`
2. 向主进程发送 `SIGTERM` 并等待最多 20 秒完成优雅关停（超时降级 `SIGKILL`）
3. 若主进程退出后 `pgPid` 仍存活，补发 `SIGINT`（PostgreSQL Fast Shutdown，等待最多 10 秒）防止孤儿 PG 占锁数据目录
4. 仅当 `dbMode === "docker"` 时执行 `docker compose down`

### `fourth-spark status`

查看服务状态（支持 `--data-dir`）：

- 读取 `~/.fourth-spark/runtime.json` 中的真实监听端口与 PID（不再写死探测 3000 端口）
- 检测 HTTP `/api/health` 可达性与版本
- 按 `dbMode` 检测数据库状态（embedded 模式检查 `pgPid` 与 `pg_isready`/TCP 连通性；external 显示外置状态）
- 显示日志文件路径

### `fourth-spark upgrade`

```bash
fourth-spark upgrade [--canary] [--force]
```

- 独立安装模式：从 GitHub Release 下载目标平台压缩包与 `SHA256SUMS.txt`，强制校验 SHA-256（失败即中止并清理临时文件，绝不覆盖现有二进制），校验通过后原子替换单二进制；重启服务后由新二进制自动完成迁移。
- npm 安装模式：自动调用 `npm update -g fourth-spark`。

### `fourth-spark db migrate-from-docker`

从旧版 Docker PostgreSQL 容器无损迁移数据到嵌入式 PostgreSQL 16。

---

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | Server 监听端口（可被 `--port` 覆盖） |
| `FOURTH_SPARK_HOST` | (空) | 主 server 绑定地址；空表示所有网卡 |
| `FOURTH_SPARK_DATA_DIR` | `~/.fourth-spark` | 数据、日志、嵌入式 PG 与 `runtime.json` 根目录 |
| `DATABASE_URL` | (空) | 外置 PostgreSQL 连接串；留空则自动启用嵌入式 PG 16 |
| `FOURTH_SPARK_PG_MIRROR` | GitHub Releases | 自定义嵌入式 PG 16 下载镜像地址 |
| `FOURTH_SPARK_PG_BIN_DIR` | (空) | 手动指定本机 PostgreSQL 16 `bin` 目录 |
| `FOURTH_SPARK_DB_MODE` | (空) | 设为 `docker` 可临时启用遗留 Docker Compose 模式 |
| `FOURTH_SPARK_NO_UPDATE_CHECK` | (空) | 设为 `1` 跳过版本更新检查 |
| `FRONTEND_ORIGIN` | `http://localhost:5173` | CORS 允许的前端来源 |
| `EXTRA_ORIGINS` | (空) | 额外 CORS 来源，逗号分隔 |
| `DEFAULT_VARIANT` | `max` | 默认模型变体 |
| `STATIC_DIR` | 内嵌资产 | 指定外部前端静态目录（开发调试覆盖用） |
| `APP_VERSION` | git commit hash | 版本号（构建时注入） |

---

## CI/CD 与构建流程

GitHub Actions 工作流（`.github/workflows/release.yml`）由 `v*` tag 触发：

1. **build**：5 平台并行运行 `bash scripts/build.sh $TARGET`（构建前端 → 生成内嵌资产清单 → `bun build --compile` 输出全自包含单二进制），打包为 `.tar.gz` / `.zip`
2. **build-desktop**：复用 `build` 产出的单二进制，通过 `electron-builder` 打包 macOS（`darwin-arm64`/`darwin-x64` `.dmg`）、Linux（`linux-x64`/`linux-arm64` `.AppImage`/`.deb`）与 Windows（`win-x64` NSIS `.exe`，随包 `fourth-spark-linux-x64` 用于 WSL2 桥接）桌面安装包
3. **release**：汇总全部 CLI 归档与桌面安装包，生成统一 `SHA256SUMS.txt` 并一并发布到 GitHub Release
4. **publish-npm**：仅拉取 `fourth-spark-*` 归档，运行 `scripts/assemble-npm-platforms.sh` 组装并发布 npm 平台子包与主包
