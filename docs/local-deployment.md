# 本机部署（macOS / Linux）

从当前工作区构建，将产物安装到独立版本目录，在 macOS 上由用户级 LaunchAgent 后台运行，在 Linux 上由 systemd 用户服务运行。服务不引用开发仓库的文件或 `node_modules`；移动仓库、切换分支不会改变已安装版本。

树莓派上的 clone、开发、首次安装和后台更新步骤见 [Raspberry Pi 开发与部署](raspberry-pi.md)。支持 64 位 Raspberry Pi OS（Debian 12/13）；不支持 32 位 ARM 系统。

## 安装

在仓库目录执行：

```bash
npm run deploy:local
```

macOS 默认提交独立的一次性 LaunchAgent，因此可以直接从 CloudCLI 的 Agent 会话或终端发起。部署任务与 `local.cloudcli` 服务分开运行，停服不会终止部署进程。提交命令退出只代表任务已提交，**不代表部署成功**。任务文件位于日志目录，不安装到登录自启动目录；`RunAtLoad=true`、`KeepAlive=false`，成功或失败后都不自动重试。同一任务具有永久执行记录，即使被再次拉起也不会重复部署。

提交后记录输出的 Status、Log 和 Job，查询最近任务：

```bash
npm run deploy:local -- --status
# 按提交输出中的实际路径查看日志
tail -n 100 /absolute/path/to/deploy-XXXXXX/deploy.log
```

`queued` 表示等待 worker 启动，`running` 表示已开始执行；`succeeded` 表示部署子进程通过检查后退出，`failed` 表示失败。若进程被强制终止，记录可能停留在 `queued` 或 `running`，不能据此认定仍在运行，也不能直接重提。macOS 在前一任务没有终态或存在操作锁时拒绝新的提交。任务失败后先查看日志、服务状态和 `run/activation.json`，按下文恢复流程处理。

Agent 收到“重新部署”时使用上述正式入口。会话恢复后先查询任务状态，检查当前 release、目标 commit 和健康状态；任务已成功时不再次提交。不要用 `launchctl submit`、临时后台 shell 或直接调用 `activate()` 代替部署入口。部署期间不要修改构建工作区。其他活动 Agent 任务、终端和 WebSocket 仍可能因服务重启而中断。

部署在操作锁内比较当前 release 的工作区内容、配置摘要和 Node。相同内容与配置已部署、此前未跳过类型检查且当前服务通过健康检查时，直接成功返回，不重新构建、备份或重启。配置发生变化或旧 release 没有配置摘要时仍会正常部署。需要强制重建时使用 `--clean-install`；`--full-checks` 也会执行一次新的完整部署。只需要让环境配置生效时也可使用独立终端中的 `cloudcli-service restart`。

Linux 保留原有行为：服务内发起时自动交给 systemd 独立任务，也可显式使用 `--background`；普通独立终端默认前台执行。`--status` 查询最近一次后台任务，前台任务以命令退出码和服务验证为准。

安装器优先使用已有 `service.json` 中的 Node；首次安装可使用当前 Node 22/24 LTS，或查找 Homebrew Node 24、`~/.nvm/versions/node/v24.*`。也可以明确指定：

```bash
npm run deploy:local -- --node /absolute/path/to/node
```

不会安装或修改全局 Node。锁定的 `better-sqlite3` 不支持 Node 26，因此部署会切换到找到的受支持 Node 后再安装依赖和构建。运行时固定可执行文件绝对路径与版本；不要删除相应的 nvm/Homebrew 版本。

安装依次执行：

1. 检查安装目录归属和配置，获得部署互斥锁。安装器不覆盖不属于本工具的服务定义或命令；`current` 和 `previous` 只能指向受管的 `releases` 目录内。
2. 在工作区执行 `npm ci --include=dev`，设置 `HUSKY=0`，不改 Git hooks。上次部署安装后 `package-lock.json`、`package.json` 和 Node 版本都没变时，保留现有 `node_modules`。
3. 执行前端 typecheck、lint 和 build。后端类型由 `build:server` 的 tsc（`noEmitOnError`）检查，不单独重复。若 `npm run verify` 已对完全相同的 working tree 通过，跳过前端 typecheck 和 lint。测试在开发阶段完成，部署不再执行 `test:deploy`、`test` 或 `test:client`。
4. 将产物复制到新 release。锁文件、Node、平台和架构与当前版本一致时复制当前版本的生产依赖（完整复制，不用硬链接，保证回滚互不影响），否则单独执行 `npm ci --omit=dev`；随后检查 SQLite、bcrypt 和实际 PTY 操作，复用的依赖检查失败时自动重新安装。
5. 停止本工具管理的旧服务，备份数据库，切换 `current`，启动对应平台的服务。若监听端口被其他进程占用，部署报错，不会停止该进程。
6. 校验服务 PID、应用 marker、`/health` 版本、首页和 JS 资源；成功后保留前一版本。

构建或依赖安装失败不会停止现有服务。构建输入是**当前工作区**，包括参与构建的未提交修改；元数据记录 commit、dirty 状态、文件状态列表、锁文件摘要和 Node 版本，但 dirty 构建不能仅凭 commit 复现。

`release.json` 记录本次检查和依赖的来源：`checks`（`ran` / `verified` / `lint-only`）、`devInstall` 和 `prodInstall`（`clean` / `reused`）以及 `treeFingerprint`。怀疑依赖损坏时用 `--clean-install` 强制两次 `npm ci`；`--full-checks` 忽略 `npm run verify` 的记录，照常执行检查。

只有明确排查类型检查故障时才使用 `--skip-typecheck`。该参数只跳过 typecheck，仍执行其他检查，并在 `release.json` 记录例外；正常部署不要使用。

Linux 首次部署前需以普通用户 SSH 登录，并执行 `sudo loginctl enable-linger "$USER"`，使用户服务在开机后和退出 SSH 后继续运行。安装器检查用户服务管理器和 linger，缺少时会报出操作提示，不会自动执行 sudo。ARM64 开发阶段的测试建议使用单 worker，具体命令见树莓派开发指南。

## 首次账号初始化与全地址监听

默认数据库不存在时，安装器为新配置使用 `HOST=127.0.0.1`，避免首次账号被其他机器抢先注册。可以显式使用 `--setup-local`，但它不会覆盖已有配置。

1. 打开 <http://localhost:3001>，由你自己创建账号。
2. 编辑 `~/.config/cloudcli/server.env`，把 `HOST=127.0.0.1` 改为 `HOST=0.0.0.0`。
3. 执行：

   ```bash
   ~/.local/share/cloudcli/bin/cloudcli-service restart
   ```

已有账号的安装可以直接使用 `0.0.0.0`。管理命令在开放监听前会检查账号是否已初始化。`0.0.0.0` 表示全部 IPv4 网卡，不意味着公网可达或 IPv6 双栈。公网访问应额外使用 VPN 或 HTTPS 反向代理；本工具不修改防火墙。

## 目录与配置

| 路径 | 用途 |
| --- | --- |
| `~/.local/share/cloudcli/releases/<id>` | 独立构建产物及生产依赖 |
| `~/.local/share/cloudcli/current` | 当前版本链接 |
| `~/.local/share/cloudcli/previous` | 前一个成功版本链接 |
| `~/.agents/skills/cloudcli` | 自动维护的默认 Skill 软链，随 `current` 切换 |
| `~/.local/share/cloudcli/bin/cloudcli-service` | 与仓库无关的服务管理入口 |
| `~/.local/share/cloudcli/backups` | 部署前 SQLite 一致性备份 |
| `~/.local/share/cloudcli/run` | 操作锁和最近切换记录 |
| `~/.config/cloudcli/server.env` | 应用环境配置 |
| `~/.config/cloudcli/service.json` | Node 绝对路径、版本、服务 PATH |
| `~/Library/Logs/cloudcli` | macOS 标准输出、错误日志 |
| `~/.local/state/cloudcli/logs` | Linux 标准输出、错误日志及后台部署记录 |
| `~/Library/LaunchAgents/local.cloudcli.plist` | macOS 用户级 LaunchAgent |
| `~/.config/systemd/user/local.cloudcli.service` | Linux systemd 用户服务 |
| `~/.cloudcli` | 应用默认数据；部署不搬迁、不清空 |

`server.env` 示例（完成账号初始化后）：

```dotenv
HOST=0.0.0.0
SERVER_PORT=3001
# 默认数据库已经是用户目录下的 .cloudcli/auth.db，不需要重复设置。
# 如需自定义，必须使用绝对路径：
# DATABASE_PATH=/absolute/path/to/auth.db
```

配置使用项目现有的简单解析规则：`KEY=value`，不支持 shell 展开，也不去除引号。不要写 `DATABASE_PATH=~/.cloudcli/auth.db`、`$HOME/...` 或给值添加 shell 引号。文档与终端命令可以正常使用 `~`；安装器写入服务定义、启动脚本的路径会自动转成绝对路径。

每个 release 的 `.env` 链接到固定 `server.env`。后续部署保留已有配置。两份配置文件初次创建时权限为 `0600`。

服务不读取 `.zshrc`，也不继承部署终端的所有环境变量；保留登录会话提供的 `SSH_AUTH_SOCK`，以便 Git 使用 SSH agent。需要的 CLI 目录写入 `service.json` 的 `path`；代理、显式 CLI 路径等写入 `server.env`。`HOME`、`PATH` 由服务配置控制。与默认 npx 启动一致，服务不主动设置 `NODE_ENV`；需要时可在 `server.env` 中显式配置。配置不会打包进 release，也不会输出到部署日志。

旧安装升级后会保留 `server.env`。若其中有旧部署生成的 `NODE_ENV=production`，需删除该行并重启服务，才能采用新的默认行为。设置为 `production` 会让插件安装时的 npm 默认跳过开发依赖，可能导致插件构建缺少 `tsc` 等工具。

## CloudCLI Skill

`npm run deploy:local` 在服务通过健康检查后自动创建 `~/.agents/skills/cloudcli`，指向 `~/.local/share/cloudcli/current/skills/cloudcli` 的绝对路径，无需再手动安装。重复部署会保留相同的软链。即使版本未变、不需重启，也会补建缺失的链接。

安装器逐级创建缺失的 `~/.agents` 和 `~/.agents/skills` 目录。如果其中一级是软链或非目录，或默认位置已有文件、目录、其他软链（包括断链），安装器会在日志中指出冲突路径并跳过，不覆盖原有内容，也不影响服务上线。核实并自行处理冲突后，可重新运行部署命令。新版本缺少 `skills/cloudcli/SKILL.md`、文件为空或路径中有软链时，构建产物不合格，仍会在停服前报错。

如需查看来源或另外安装到自定义路径，先用 `type -a cloudcli` 区分本机版与 npm 版，再以当前用户执行：

```bash
~/.local/bin/cloudcli skill path
~/.local/bin/cloudcli skill install --target "$HOME/my-agent/skills/cloudcli"
```

第一条只输出来源目录。第二条创建额外的软链，不改变默认链接。目标须是 HOME 内、部署根和包目录外的最终链接路径。自定义父目录须已存在，父路径不能含软链。保留输出，供日后核对。

全局 npm 用户仍可用 `cloudcli skill install` 手动安装到默认位置。手动安装（包括 `--target`）只接受完全相同的有效链接，遇到其他占位会保留原状并报错。不要用 sudo。

安装不更改 Agent 的发现配置。请在新会话中核对来源，旧会话可能已缓存内容。全局 npm 包则跟随同一前缀内的升级。切换前缀或发行方式前，按[移除说明](../README.md#cloudcli-agent-skill)核实原链接后再换源。

## 服务管理

```bash
~/.local/share/cloudcli/bin/cloudcli-service status
~/.local/share/cloudcli/bin/cloudcli-service start
~/.local/share/cloudcli/bin/cloudcli-service stop
~/.local/share/cloudcli/bin/cloudcli-service restart
~/.local/share/cloudcli/bin/cloudcli-service enable
~/.local/share/cloudcli/bin/cloudcli-service disable
~/.local/share/cloudcli/bin/cloudcli-service logs
~/.local/share/cloudcli/bin/cloudcli-service releases
```

- `stop`：停止当前服务，防止自动重启立即拉起；保留下一次登录/开机自启设置。
- `disable`：停止服务并持久关闭自动启动。
- `start` / `enable`：启动服务并恢复自启；服务已运行时验证健康状态。
- `restart`：停止再启动，配置改动在此时生效。
- `logs`：显示末尾 100 行后持续跟随，按 Ctrl-C 退出。

macOS LaunchAgent 在**用户登录后**启动，不保证注销后运行，也不阻止系统睡眠。Linux 使用 systemd 用户服务及 linger，在开机后自动启动，不依赖 SSH 会话存活。启动命令直接运行编译后的后端，不运行 `npm start`、Vite 或构建命令。

发生版本更新或重启时，活动终端、WebSocket 和 agent 任务可能中断，建议先等待任务结束。

## 回滚与失败恢复

```bash
~/.local/share/cloudcli/bin/cloudcli-service rollback
# 或指定 releases 命令列出的 ID
~/.local/share/cloudcli/bin/cloudcli-service rollback <release-id>
```

回滚也会先停止服务并备份当前数据库。目标版本记录的数据库 schema 必须与当前数据库一致；schema 比对不证明所有数据语义兼容，因此跨业务迁移前仍需评估。

Skill 跟随磁盘上的 `current`。健康检查期间可能短暂读到候选版，不能据此判断服务已恢复。回滚到没有 Skill 的旧版时，管理命令仅提示暂时不可用，不阻止兼容的回滚。旧 CLI 可能没有 `skill` 命令。保留链接即可在切回带 Skill 的版本后恢复。

新版本启动失败时：

- 数据库 schema 未变化：尝试恢复旧代码并验证；**不恢复数据库**，不覆盖新数据。
- 数据库 schema 变化：停止服务，记录 `run/activation.json` 的 `manual-recovery-required` 状态，阻止下次登录自动运行失败版本，提示备份位置。
- 首次安装失败：停止服务并移除 `current`，保留 release 和数据供排查。

恢复成功后 Skill 跟随旧版。数据库结构变化或自动恢复失败时，`current` 可能仍指向候选版。核对实际指针和 `run/activation.json`。首次失败移除指针后，已有链接也会暂时失效。

手工恢复流程：先 `disable`，检查 `activation.json` 和日志，选择兼容代码或经确认的数据库备份。恢复备份可能丢失备份之后的数据，必须单独决定；服务停止后再处理 SQLite 数据库及关联 WAL/SHM。确认完成恢复后，归档 `activation.json`，再执行显式回滚或重新部署。工具不会自动覆盖数据库备份。

若进程中断留下 `run/operation.lock`，读取其中 `owner.json` 的 PID，确认操作已不在运行后才手工删除锁。不要在另一个部署运行时强制解锁。

macOS 另有 `run/deployment-submit.lock` 保护任务提交，处理残留锁时同样先检查其中的 PID。`run/deployment-latest` 指向最近任务目录。提交报错时查看该目录的 `submission-error.txt`，因为 bootstrap 超时仍可能已启动任务；提交错误不会覆盖 worker 的执行结果。使用输出的精确 Job 查看 `launchctl print <Job>`，结合 PID、日志和操作锁确认状态。确认任务和部署子进程均已结束后，才可卸载该临时 Job、归档 `deployment-latest` 并重新提交；不要删除任务目录中的 `started.json` 来重跑旧任务。正常结束的临时 Job 不会自动重启或下次登录自启，可在核验后用 `launchctl bootout <Job>` 卸载。数据库备份不受这些任务清理操作影响。

受控启动时，超过 10 MiB 的日志会轮转并保留 3 份；这不是持续的日志大小硬限制。保留最近 3 个成功版本，且不自动删除 `current`、`previous` 指向的版本。

部署或回滚时，工具在成功写入数据库备份后清理旧备份，默认保留 10 份，包括本次备份和按文件名时间戳排序的最近 9 份旧备份。备份失败或未生成新备份时，不清理旧备份。清理只针对 `backups` 目录下符合自动命名格式（如 `2026-01-02T03-04-05-678Z-auth.db`）的普通文件。需要长期保留的备份请改名或移到其他目录。

## 卸载

卸载会自动清理受管的 `~/.agents/skills/cloudcli`。只有两级父目录都是真实目录，且链接原文与 `~/.local/share/cloudcli/current/skills/cloudcli` 展开后的绝对路径完全相同，才算受管。手动创建的相同链接也会被清理。其他文件、目录、软链和自定义 `--target` 路径不受影响。

自定义链接在卸载后可能断开。如需移除，先核对父目录、`test -L` 和 `readlink` 原文。只在与安装时保存的绝对来源完全一致且确认要移除时，才对链接本身执行 `unlink`。不要加尾随斜杠或递归删除。来源无法确认时保留。

```bash
~/.local/share/cloudcli/bin/cloudcli-service uninstall --yes
```

删除对应平台的服务定义、管理脚本、版本目录和版本链接。保留配置、日志、数据库备份以及 `~/.cloudcli` 和其他 CLI 的数据。卸载后仍保留安装归属标记，便于使用原配置重新安装。

## 验证与限制

```bash
~/.local/share/cloudcli/bin/cloudcli-service status
curl --fail http://127.0.0.1:3001/health
lsof -nP -iTCP:3001 -sTCP:LISTEN
# macOS
launchctl print gui/$(id -u)/local.cloudcli
# Linux
systemctl --user status local.cloudcli.service
```

首次部署还应人工检查账号登录，以及所使用 provider 的一次实际调用。安装器的 PTY 检查证明终端原生模块可用，不等于所有 CLI 已认证。自动启动需要实际注销登录或重启后确认。

应用原有 Web/CLI 更新入口保持不变，仍可能安装上游 npm 包。**本安装的更新使用仓库里的 `npm run deploy:local`，不要使用应用自带的上游更新按钮。**

部署脚本的回归测试入口为 `npm run test:deploy`。macOS 可用 `CLOUDCLI_TEST_LAUNCHD=1 npm run test:deploy` 额外运行真实 launchd 隔离测试：创建临时模拟服务和假部署程序，验证发起进程停止后任务继续、完成后不自动重启、重复拉起不重复执行。测试不停止真实 CloudCLI 服务，结束后卸载自己的测试 Job。真实应用的停服切换仍需在实际发布时验收。
