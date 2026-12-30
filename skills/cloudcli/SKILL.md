---
name: cloudcli
description: Use when 用户要查找、发起或继续 CloudCLI 普通会话，查询 Roz 任务与运行记录，管理沙箱，查看配置，更新 CLI，或部署、回滚和恢复 CloudCLI 本机服务。不用于 Browser 会话、其他项目部署或其他产品的 CLI。
---

# CloudCLI 操作导航

先用 `type -a cloudcli` 确认调用的是哪一份安装。普通会话和 Roz 查询都连接运行中的服务，不要另起服务或直接读写数据库。以所选版本的 `cloudcli session --help`、`cloudcli roz --help` 和 `cloudcli sandbox help` 为准。下列大写占位符需要替换。

使用用户的 `CLOUDCLI_API_KEY` 或权限为 `0600` 的 `~/.config/cloudcli/cli.json`。先核对服务地址。缺少密钥时请用户在设置中创建并配置，不打印密钥，不借用 Roz 运行凭据。

## 普通会话

先查项目和 provider，用 CloudCLI 的 `sessionId` 核对会话，不用 provider 原生 ID。匹配不唯一时先问用户。

```sh
cloudcli session list --search TITLE --max-items 20
cloudcli session show --session-id SESSION_ID
```

只有需要新会话时才创建。项目路径是服务端已有的绝对目录。创建不会运行模型。发送时的消息文件在 CLI 所在机器上。

```sh
cloudcli session create --provider codex --project-path /absolute/server/project --client-token CREATE_TOKEN
cloudcli session send --session-id SESSION_ID --message-file ./prompt.txt --client-token SEND_TOKEN
cloudcli session submission wait --session-id SESSION_ID --submission-id SUBMISSION_ID
cloudcli session submission show --session-id SESSION_ID --submission-id SUBMISSION_ID
```

- 每次创建或发送前为该请求保存独立的 token。网络中断、结果不明时用原请求和原 token 重试，避免重复执行。
- `send` 只表示接收。保存 `sessionId` 和 `submissionId`，用 `wait` 等待完成或用 `show` 核对状态和结果。查询成功不等于任务成功。超时或 Ctrl-C 只结束本地等待。
- 需要输入或审批时请用户到界面处理。归档不等于永久删除，只有用户明确授权才能永久删除。参数、分页和退出码见对应版本源码仓的 `docs/session-cli.md`。

## Roz 任务

有效的用户 API key 只能读取本人名下的 Roz 任务。可在列表命令加 `--search TITLE` 按标题筛选，再用任务 ID 查详情和运行记录。

```sh
cloudcli roz task list --max-items 10
cloudcli roz task show --task-id TASK_ID
cloudcli roz task runs --task-id TASK_ID --max-items 10
```

排查异常时，先用 `show` 查看 `summary`、待答的 `question` 和 `latestSessionId`。用 `runs --output table` 快速定位失败时间和会话，再用默认 JSON 查看 `error` 和 `events` 里的汇报正文。没有新运行时，检查 `show` 的 `sensor.recent`，探针失败不会创建运行记录。

密钥缺失、无效或已停用时，先核对凭据（HTTP 401，CLI 退出码 4）。Roz 只读不代表该 key 对普通会话也只读。详见对应版本源码仓的 `docs/roz-cli.md`。

设置定时任务、续办、审批或交付请回到 Roz 主会话或任务页面。Agent 通过受角色和本次运行授权约束的 Roz MCP 操作，不用普通会话的 `send` 代替续办。

## 沙箱与本机服务

- 沙箱先查帮助，用 `cloudcli sandbox ls` 查看现有沙箱。传入工作目录会创建并启动沙箱。
- `cloudcli status`（别名 `info`）显示配置和数据位置，不代表服务健康。直接运行 `cloudcli` 会启动服务。`cloudcli update` 更新全局 npm 包，不部署源码。
- 部署前明确目标机器和 CloudCLI 仓库。先读目标仓库的 `AGENTS.md` 和 `docs/local-deployment.md`，找不到就停止。按手册使用 `npm run deploy:local`，不要自行切换版本或调用内部激活函数。
- 后台提交不等于部署完成。保存任务状态与日志路径，按手册核对任务、当前版本和 `/health`。会话中断后先查原任务再决定是否重试。回滚、恢复和卸载也按目标仓库手册执行。
