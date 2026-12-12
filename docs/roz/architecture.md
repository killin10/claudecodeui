# Roz 的架构与实现

## 页面、服务与执行会话

[前端模块](../../src/modules/roz/)把原生聊天嵌入 Roz 页面，叠加任务事件、引用和产物入口。[服务端模块](../../server/modules/roz/)管理任务状态、会话绑定、派发和上报；共用的数据契约在 [shared/roz.ts](../../shared/roz.ts)，多语言资源在 [shared/i18n/roz/](../../shared/i18n/roz/)。任务不依赖某个浏览器标签页或 WebSocket 连接存活。

[Web API](../../server/modules/roz/roz.routes.ts) 使用 `/api/roz`，从登录身份确定 owner。例如 `POST /session` 打开主会话，`GET /tasks`、`GET /tasks/:id` 读取任务，`POST /tasks/:id/commands` 执行管理操作，`GET /events` 按游标补读事件。主对话走原生聊天提交管线，不是往任务详情 POST 一段聊天文字。WebSocket 提示所属用户刷新；页面重连后可从持久记录找回消息。

主对话和每项任务分别绑定 CloudCLI 会话。Task 是用户持续交办的事，Run 是某个修订的一轮执行，submission 是交给 [session-control](../../server/modules/session-control/) 的一次提交。相邻 Run 可以复用同一原生会话，但各自保留输入快照、执行器、模型、推理强度和权限模式。仅调整强度或权限不需要换会话；切换执行器、模型，或原生历史已不可用时，新绑定从本机消息、问题和已有产物衔接，不改写旧运行记录。

## 两组工具，各有调用方

[`roz-mcp.ts`](../../server/modules/roz/roz-mcp.ts) 的 `tools/list` 按当前绑定返回以下工具。主会话负责任务管理，任务会话只能上报自己的工作。

| 调用方 | 工具 | 用途 |
| --- | --- | --- |
| 主会话 | `create_task`、`list_tasks`、`get_task` | 创建任务、定位候选、读取当前问题和修订号 |
| 主会话 | `read_artifact`、`reply_to_task` | 按 ID 读取不可变产物或片段；把用户答复或补充交给原任务 |
| 主会话 | `manage_task`、`delete_task` | 改期、暂停、恢复、停止；显式要求删除时单独发起清理 |
| 主会话 | `list_activity_digests`、`list_sessions`、`search_sessions`、`read_session` | 从摘要查到来源，再按权限检索或分页读取脱敏历史 |
| 任务会话 | `notify_user`、`ask_user`、`deliver_result` | 分别表示通知后继续、等待用户决定、完成交付。问题和交付均可携带文件引用和版本化产物 |

[上报协议](../../server/modules/roz/roz-report.ts)要求每个独立事件使用不同 `eventKey`，只有重试同一次上报才复用。回执与任务状态、问题、产物和时间线在事务中写入；同键同参数返回原回执，不同参数冲突。前台 Run 结束后，后台工作仍可通过当前任务绑定的私有客户端上报。停止、删除或被替换的绑定不能用旧凭据推进新工作。`/api/roz-mcp` 是有凭据校验的回环 JSON-RPC 入口，与登录用户的 Web API 分开。

| Roz 执行器 | 原生接入方式 |
| --- | --- |
| [OpenCode V2](../../server/modules/providers/list/opencode/roz-host.provider.ts) | 私有宿主挂载 `cloudcli_roz` 远程 MCP 服务，向原生会话注入指令和上下文。后台上报与任务会话绑定。参见 [OpenCode V2 说明](../opencode-v2.md)。 |
| [Codex](../../server/modules/providers/list/codex/codex-roz.provider.ts) | app-server 在线程创建时注册动态工具，服务端桥接到当前提交的 MCP 处理器。工具定义过时的绑定需要轮换。 |
| [Antigravity](../../server/modules/providers/list/antigravity/antigravity-roz.provider.ts) | 按轮预检可用工具，通过 ACP 绑定传入 HTTP MCP 服务、受信工具名和上下文；共享目录不是共享凭据。 |
| [Pi](../../server/modules/providers/list/pi/pi-roz.provider.ts) | 按轮预检，经扩展接入作用域内的 MCP 工具；角色指令和结构化上下文追加到系统提示，用户输入保持独立。 |

执行器清单以共享契约中的 `rozProviders` 为准，普通聊天支持的 provider 不一定支持 Roz。会话摘要是另一项能力：普通会话的模型摘要默认关闭，目前无工具、无 MCP 的摘要生成仅支持 Pi。

## 数据与文件分别保存什么

[数据库定义](../../server/modules/database/repositories/roz.db.ts)中有九张 Roz 领域表：

| 表 | 记录 |
| --- | --- |
| `roz_profiles` | 每位用户的设置、暂停与配额、工作区标识和迁移进度 |
| `roz_tasks` | 要求、完成条件、修订号、生命周期和后续执行配置 |
| `roz_triggers` | 任务的定时条件、下次触发时刻和启用状态 |
| `roz_sessions` | 主会话或任务的绑定代次、目录及 CloudCLI session ID |
| `roz_runs` | 每轮冻结的输入、执行配置、优先级、submission ID、状态和可用的用量数据 |
| `roz_timeline_entries` | 主对话与任务消息、事件及其来源 |
| `roz_interactions` | 待处理问题、关联事件和用户决定 |
| `roz_artifacts` | 按任务版本保存的标题和正文 |
| `roz_output_files` | 执行器上报的文件路径与新建或修改标记，不是文件正文备份 |

九张表之外，[`session_digests`](../../server/modules/database/repositories/session-digests.db.ts) 用单表按会话保存摘要、增量游标、待办及重试状态；[`idempotency_receipts`](../../server/modules/database/repositories/idempotency-receipts.db.ts) 按用户、作用域和键保存请求指纹与结果。摘要便于找到来源，不能代替任务交付或批准记录。

磁盘上有三个不同用途的目录：

- 数据库旁的 `roz-workspaces/` 保存托管工作区。用户可选择自己的工作目录，任务也可单独指定 `cwd`。
- 工作目录内的 `.cloudcli-roz/` 包含归属标识 `identity`、`instructions.md`、`profile.md`、`memory.md` 以及 `artifacts/<taskId>/<version>.md`。SQLite 是任务和运行记录的来源，不存在一份包含所有运行历史的工作区 JSON 快照。
- 数据库旁的私有目录 `roz-report-clients/` 放共享脚本 `report.cjs` 和每个会话单独的令牌文件。客户端不放入任务工作目录，令牌不写入脚本或命令参数。

[工作区迁移](../../server/modules/roz/roz-workspace.ts)先预览，重名但内容不同的文件须改名或更换目标。请求落盘后暂停领取该用户的新 Run，等会话创建和活动 Run 收尾，再复制、校验和写入元数据；保留源文件。只有此后才切换目录并调整排队轮次。执行器不能迁移原生会话时，后续轮次可从本机记录建立新绑定。

## 普通会话摘要

在 Roz 设置的「会话摘要」页可以查看当前分片进度、上次和下次扫描时间，或展开明细处理某个会话。冷却中和退避重试中是待处理会话的子集，不应与待处理数相加。最近 20 条运行记录按账号保存在内存中，重启会清空；摘要、游标和重试时间保存在 `session_digests`；忽略会话不再创建摘要占位行。

`session_extensions.digest_excluded` 保存单会话覆盖：1 强制排除，0 强制参与，NULL（含没有扩展行）跟随规则。去重合并保留覆盖，分叉不继承。账号的摘要设置中，`excludedProjects` 默认空数组，匹配绝对目录及其子目录而非同名前缀；`excludeScheduledSessions` 默认 false，打开后跳过绑定未删除定时任务的会话。两条规则同时命中时显示项目规则。侧栏菜单可改变单会话覆盖；在摘要明细中选择「恢复跟随规则」即可清除覆盖。

以下接口都需要登录，限定当前账号可见的普通会话，不包含 Roz 主会话和任务会话：

| 接口（前缀 `/api/roz/digests`） | 用途 |
| --- | --- |
| `GET /status` | 返回回溯窗口内的计数、小时配额、`running`、`activeJob`、扫描时间、最近错误与流水。 |
| `GET /items?status=pending&limit=30` | 返回 `{items}`；支持 all、pending、ready、failed、excluded，最多 100 条。pending 包含还没有摘要行的会话；每行的 excludeReason 和 excludeOverride 分别给出排除来源及显式覆盖。 |
| `POST /sessions/:sessionId/rerun` | 清除游标和失败状态，立即优先排队。202 表示已受理，不表示生成完成；已忽略的会话须先恢复。 |
| `GET /sessions/:sessionId` | 返回 `{excluded, override, reason}`；reason 为 manual、project、scheduled 或 null。只允许读取可见的普通会话。 |
| `PATCH /sessions/:sessionId` | `excluded` 传 true 强制排除，false 强制参与（即使命中规则），null 清除覆盖；返回与 GET 相同的最新状态。 |
| `POST /backfill` | 立即扫描，`retryFailed:true` 会重新排队失败条目。 |

常规扫描间隔为 15 分钟。每个会话一轮最多处理 5 片；本轮有进展、仍有可处理候选且小时配额未用尽时，worker 在 30 秒后续跑。主动重跑不等冷却，但仍检查会话是否正在对话并遵守模型配额。服务端每次会话处理和扫描结束各输出一行 `[Digest]` 日志，不记录标题、提示词或正文。

未发送消息的占位会话不进入候选、明细或热点列表。判断时同时检查原生 ID、历史文件路径、SQLite 消息以及已更换的原生会话绑定，避免漏掉没有 JSONL 文件的历史记录。任务不调用摘要模型：产物列表优先展示正式交付和源码、文档，过程日志仍可被搜索。

## 派发、竞争与恢复

- **同任务有序，不同任务可并行。** [worker](../../server/modules/roz/roz-worker.ts) 先协调活动 Run，再按优先级和序号认领。主对话独立按序处理，同一任务不能越过更早的排队或活动 Run。[条件更新](../../server/modules/database/repositories/roz-runs.db.ts)在认领时再次检查资格、账号暂停、每日额度和并发数；`maxConcurrentRuns = 0` 不设账号并发上限。一次扫描的领取批量不是全局并发上限。
- **时间由 CloudCLI 管理。** 周期检查使用五字段 cron 与 IANA 时区，一次性任务使用带时区的 `runAt`，二者互斥；`deadline` 单独保存。到期推进触发时刻和排队在事务内处理。离线错过的周期最多补一次，再从当前时间计算下一次；无变化不重复通知。Roz 复用[现有调度](../scheduled-tasks.md)的时间计算，不在执行器里复制一份计划。
- **答复绑定当前决定。** 更新先校验 owner 和 revision；回答问题还须匹配 `questionId`。普通补充不冒充回答。两个客户端答同一个问题，旧修订不会再排一轮。运行中收到的新要求持久排队；旧轮可以留下版本化草稿，但有新轮待办时，交付只记为进展，不能把整个任务标为完成。
- **提交回执与任务结果分开。** 创建会话用基于绑定 ID 的稳定 token；worker 把提交入队和保存 submission ID 放在同一事务。重新扫描时先按已有 ID 查状态，不因断线再派一份。原生 submission 成功只代表本轮返回；没有显式上报就不推断任务完成。
- **重启不是重新交办。** 先恢复 submission，再开放新认领。[正常重启续办](../../server/modules/roz/roz-session.ts)消费原生会话的重启标记，在原 Run 和会话上重新提交，沿用该轮执行配置与工具回执，轮换凭据。若已有用户补充排队，优先处理补充。已交付、等回复或已停止的任务不因此重开；异常中断或取消结果不明时保留可核实的状态，不盲目重放副作用。
- **停止先阻止新工作。** 服务取消排队并记录停止意图；worker 检查在途 submission、取消前台并核对原会话后台工作。迟到回包不能推翻停止或结束决定。关闭服务先停止认领，再等待在途处理收尾。

相应回归用例在[后端 Roz](../../server/modules/roz/tests/)、[数据库](../../server/modules/database/tests/)和[前端 Roz](../../src/modules/roz/tests/)测试目录，分别覆盖工具权限与重放、并发与恢复、存储升级及页面交互。
