# 04 个人上下文运行契约

[工作区文件](03-domain-and-data-model.md)决定下一轮使用的个人上下文。主对话和后台任务各自有执行历史；下表只描述个人上下文，不改变任务要求、上报或产物的传递方式。

| 入口 | 读取与注入 |
| --- | --- |
| 主对话 `runRozChat` | 每轮读取 `instructions`、`profile`、`memory`。有主题时附 `memoryTopics`：主题名、文件名和最多 120 个字符的摘要。不自动附主题正文。 |
| 任务排队、认领与提交 | 读取 `instructions`、`profile` 和最新的 `memoryTopics`。索引为空时省略，`memory` 始终为空字符串。恢复旧运行时也会清空过期正文并刷新索引。 |
| 交办与补充 | 主对话在 `create_task.requirement` 或 `reply_to_task.body` 中点名必读主题，任务用 `read_memory` 按需读取。工具授权和整理流程见[摘要与信任](05-memory-digest-and-trust.md)。 |

Codex 在线程创建时固定工具列表。首次迁移将已有原生线程的 Codex 主绑定标为旧工具版本，下次打开时换绑。未创建原生线程的绑定和任务绑定不受影响。

## 编辑与冲突

`GET /api/roz/settings` 返回当前文件内容、`workspacePath`、`memoryTopics` 和 `contextVersion`。版本为三个主文件内容按固定顺序序列化后的 SHA-256，不依赖修改时间。`PUT /api/roz/settings` 接受部分字段；兼容旧的 POST。客户端提交主文件前先读取最新版本，已知冲突直接提示，不发送过期草稿。提交时仍带上原有版本，服务端在保存时再次比对。版本不一致返回 `409 CONTEXT_CONFLICT`，保留草稿，用户可先复制改动，再点“重新加载最新内容”并合并。省略版本的旧客户端没有这一层并发保护。

主题单独保存，不改变主文件版本。`GET /api/roz/memory/:topic` 返回正文与 `version`；PUT 提交 `content` 和版本（新建传 `null`），DELETE 可带版本，版本冲突同样拒绝。主题名不含扩展名，必须匹配 `^[a-z0-9][a-z0-9_-]{0,63}$`。

设置和主会话工具共用 `roz-context-store.ts`。服务校验文件归属、路径、大小和凭据；变更前将旧内容写入私有历史，再在同目录通过临时文件原子发布，删除也先备份。文件权限为 `0600`，私有目录为 `0700`。这是单文件原子性，不是文件系统和 SQLite 之间的联合事务。工作区搬迁期间拒绝上下文写入，发现符号链接或冲突不切换工作区。运行重试、停止和换绑见[运行可靠性](04-runtime-reliability.md)。
