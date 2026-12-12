# Roz

Roz 是 CloudCLI 中可以持续交办任务的对话入口。用户在主对话里交代要求、回答问题和接收交付；任务由独立会话执行。关掉页面不会取消已受理的工作，进展、决定和产物保存在运行 CloudCLI 的机器上。

| 想了解什么 | 从哪里开始 |
| --- | --- |
| 一句话何时变成任务？如何看初稿、补充要求、停止跟进？ | [产品交互与边界](product-design.md) |
| 谁可以调用哪些工具？任务如何排队、恢复和换执行器？记录写在哪里？ | [架构与实现](architecture.md) |
| 普通会话如何提交、取消和恢复？ | [Session CLI](../session-cli.md) 与 [聊天架构](../architecture/README.md) |

首页 `/` 跳转到 `/roz`。任务列表、详情和设置分别位于 `/roz/tasks`、`/roz/tasks/:id` 和 `/roz/settings`。普通项目的新会话草稿使用 `/workspace`。历史 `/assistant/*` 链接仍重定向到对应 Roz 页面；旧事件锚点也可定位原消息。
