# 03 领域与数据模型：任务身份不随会话变化

**Task 是交办的聚合根，Run 是某一轮的执行记录，Session 是执行载体。** 换会话不换任务；一轮成功也不能替任务作出交付或批准决定。

## 关系与不变量

下图是领域关系，不是外键图。Profile 表示用户配置的聚合根；与 Task、回执之间的连线表示同一用户的范围，不要求先有一行配置才能建任务。

```mermaid
erDiagram
  Profile ||--o{ Task : "按用户管理"
  Profile ||--o{ SessionBinding : "划定主对话与任务范围"
  Profile ||--o{ IdempotencyReceipt : "限定回执作用域"
  Task |o--o{ SessionBinding : "历代绑定，主对话无任务"
  SessionBinding ||--o{ Run : "承载轮次"
  SessionBinding |o--o| Session : "分配执行会话"
  Task |o--o{ Run : "关联任务轮次"
  Task ||--o{ Trigger : "约定触发条件"
  Trigger |o--o{ Run : "到期派发"
  Task |o--o{ TimelineEntry : "关联消息或事件"
  Task ||--o{ Interaction : "跟踪用户决定"
  Task ||--o{ Artifact : "保存正文版本"
  Task ||--o{ OutputFile : "引用实际文件"
  Session ||--o| SessionExtension : "扩展会话属性"
  Session ||--o| SessionDigest : "普通会话的增量摘要"
```

- **Profile 管默认值，Task 管当前约定。** 任务持有要求、完成条件、修订号和生命周期。Trigger 决定何时再处理；Interaction 记录问题是否仍待回答。时间线能还原谁在何时说了什么，不能拿一句消息替代当前问题或决定。
- **Run 保留本轮输入。** 排队时保存请求、修订和执行配置，认领时补齐当前问题和最新产物，形成该轮执行的输入快照。后续补充创建新轮，不回写旧轮来假装它早已知道新要求。一次原生提交是执行手段，不是新的 Task。
- **每个范围有当前绑定。** 主对话与各任务分别选用绑定；新代次负责接手，旧代次保留来源。Run 能指出自己使用的绑定，换模型不会把过去的工作归给新模型。
- **交付可追溯到版本。** Artifact 正文按任务追加版本，已交付版本不可变；Output File 只是上报时的路径及变更性质。文件后来被编辑，不会产生一份新的数据库正文快照。

## Task：存储状态与展示状态

图示常见主路径；暂停、终止和删除可从多个状态发起，其共同条件列在图后。

```mermaid
stateDiagram-v2
  [*] --> queued : 受理即办或周期任务
  [*] --> running : 受理一次性任务，等到期
  queued --> running : 认领轮次
  running --> waiting : 提问，等待用户
  waiting --> queued : 回复并续办
  running --> queued : 上报时还有后续轮
  running --> completed : 满足条件并交付
  completed --> queued : 用户要求续修订
  running --> paused : 暂缓后续派发
  paused --> queued : 恢复时有排队轮次且无活动轮次
  running --> stopping : 请求停止且仍有活动轮次
  stopping --> stopped : 停止已确认
  stopping --> completed : 用户要求结束并已收尾
  stopping --> interrupted : 无法确认终止
  stopped --> queued : 用户显式重开
  running --> failed : 执行失败且尚无有效上报
  running --> interrupted : 执行中断，结果待核实
  failed --> queued : 用户补充后续办
  interrupted --> queued : 核实后用户续办
```

- `queued`、`running`、`waiting` 均可暂停。暂停不撤销在途轮次；恢复时先看活动轮次、排队工作和待答问题，再看计划和上轮结果，不是一律重新执行。
- 停止不从 `completed` 重做清理。无活动轮次时可直接 `stopped`；`stopping` 期间不接收续办。`completed` 可在原任务续修订，`stopped` 必须显式重开，两者都不覆盖旧稿。
- 删除是另一个维度，而非名为 `deleted` 的存储状态。明确删除后先标记待清理并阻断派发，再核实退出、保全产物并归档会话；已删除任务不可重开。不能确认清理结果时保留问题供核实。
- **展示状态不能驱动调度。** 对存为 `queued` 或 `running` 的任务，先看是否有待答问题，再看轮次是否已开工。没有未结轮次而下次触发尚未到，显示 `scheduled`；仍在办理、没有下次触发且等异步上报，显示 `awaitingResult`。两者都不写成新的生命周期状态。

## Run：只结算本轮

```mermaid
stateDiagram-v2
  [*] --> queued : 后台轮次排队
  [*] --> active : 主对话交互轮次已开始
  queued --> active : 取得执行资格
  queued --> cancelled : 执行前撤销
  active --> succeeded : 本轮正常返回
  active --> failed : 执行失败
  active --> cancelled : 已取消
  active --> interrupted : 执行中断或结果不明
```

终态只说明本轮的结果。正常重启时，仍有资格的活动轮次可续用原 Run；续修订则排新的 Run，不把终态改回活动态。具体竞争规则见[运行可靠性](04-runtime-reliability.md)。

## 各类数据以哪里为准

| 位置 | 职责与边界 |
| --- | --- |
| SQLite | 图中的九类领域记录（Profile 至 OutputFile）保存 Roz 业务状态；`session_digests` 保存普通会话摘要与进度，`session_extensions` 保存会话扩展，`idempotency_receipts` 保存幂等回执。结构化决定以数据库事务为准；原生会话历史用于复核执行过程，不替代任务账目。 |
| 工作目录内的 `.cloudcli-roz/` | 用户可读的身份标识、指令、资料、记忆和版本化产物副本。资料、指令和记忆可编辑；修改产物副本不是修订已交付正文的方式。 |
| `roz-workspaces/` 或自选目录 | 默认工作区由 CloudCLI 托管，用户可选自己的位置，任务也可指定工作目录。迁移分两阶段：预检冲突、暂缓新派发，待会话创建和在途轮次到达稳定点后复制校验；成功才切换目录、调整排队工作。保留源文件，不能迁移的原生会话另建绑定。 |
| 独立私有目录 `roz-report-clients/` | 存放运行期上报客户端和隔离凭据，不随任务工作区复制或交付。 |
