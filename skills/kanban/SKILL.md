---
name: kanban
description: Manage DSH Kanban boards and tasks, orchestrate parallel or dependent agent work, diagnose stalled runs and request human review. 用于看板管理、建卡、指派智能体、并行分工、任务依赖、排查卡住的看板任务和提交人工审核。
---

# DSH 看板协作

按用户意图操作。询问用法、拟写提示词或设计流程时只提供说明。查询进度时只读。明确要求创建或修改时，使用当前会话可用的原生看板工具实际操作。工具按需加载时通过工具目录查找准确名称。缺少权限时说明限制，勿改写存储、冒用用户接口或用普通子智能体代替看板任务。

## 定位和创建

1. 在普通对话先调用 `kanban_list`，从 `boards`、`agents`、`workspaces` 匹配目标，核对 `autoDispatch`。使用返回的 ID。目标有歧义时先澄清。执行会话仅操作绑定看板。
2. 用户要求新建看板时先用 `kanban_create_board`，取 `board.id`。对已有看板或新看板，后续调用显式传 `boardId`，避免误写默认看板。用 `kanban_list` 和 `kanban_show` 核对已有任务。若上次调用结果不明，先回读再补缺，避免重复派发。
3. 按可独立交付的结果拆分工作。独立任务可并行，共享写入同一文件的任务应隔离或串行。用 `kanban_create` 提供 `title`、`body`、`assignee`、`workspaceId`。正文写清范围、约束、验收条件和下游需要的摘要。负责人缺失时保留手动任务或向用户说明，勿擅自换人。同一任务默认复用上次执行会话。用户要求每次新建时，在 `kanban_create` 或 `kanban_update` 中设置 `freshSession: true`，不要同时指定已有会话或来源任务。
4. 用户要求接收任务状态通知时，先从 `kanban_list` 的 `notificationTargets` 核对平台、机器人和群聊或私聊类型。把所选目标的 `id` 传给 `kanban_create.notifyTarget`。目标不明确时先询问，不能用群聊代替私聊。用户要求不通知时传 `null`，未指定时省略以继承看板默认设置。通知仅含标题、状态和任务 ID。
5. 自动派发可能立即启动。先创建前置任务，再在创建下游任务的同一次调用中传入完整的 `parents` ID 数组。例：三人并行核查后汇总，前三项各自创建，第四项传入三项 ID。不要先派发再补依赖。要求最终人工确认时，为最终任务设置 `requireHumanReview: true`，正文明确提交候选摘要后等待人工批准。仅在需要额外智能体审阅时指定 `reviewer`。
6. 回读任务详情验证负责人、工作区、父任务、审核标记和状态。报告看板名、ID、任务 ID、依赖、当前进度和未完成项。区分已创建、已派发和已完成。自动派发关闭时说明需在 Agent Plus 设置中开启或手动推进。

## 管理和排障

- 使用最新 `revision`。用 `kanban_rename_board` 改名，`kanban_archive_board` 的 `archived` 控制归档或恢复。用 `kanban_update` 编辑、改派或补设人工审核。添加或解除依赖用 `kanban_link`、`kanban_unlink`，传 `parent`、`child` 和子任务修订号。冲突时重新读取并核对意图。
- 用 `kanban_show` 检查父任务、等待原因、最近执行、失败信息和待核对标记。先判断是否在等依赖、派发、执行结算或人工操作。用户授权后才停止或重试。运行中用 `currentRunId` 作为 `runId` 调用 `kanban_stop` 或 `kanban_retry`，重试另传任务修订号。阻塞任务重试省略运行 ID。执行智能体仅能控制本次执行。停止后核实结算，待人工核对时保留该状态。
- `kanban_delete_board`、`kanban_delete` 仅发起删除请求。告知用户在目标看板管理或任务详情中确认，不能宣称已删除。默认看板和有运行中任务的看板受保护。

## 执行和交接

执行任务时使用当前任务 ID。完成后用 `kanban_complete` 提交可供下游使用的结果、证据和遗留问题。无法继续时用 `kanban_block` 写明原因和解除条件。需要人工审核时改用 `kanban_request_review`，传 `id` 和 `summary`，普通对话另传最新 `revision`。确认进入 `review` 后停止，等待用户决定。不得自行批准或绕过审核。
