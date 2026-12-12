---
description: "对比 DeepSeek Harness 与 Hermes Agent，并为跨会话记忆、技能沉淀和定时任务的改进排序。"
---

# DeepSeek Harness 与 Hermes Agent 功能对比

[English](hermes-agent-comparison.md) | 中文

DSH 一栏包含 `dsh-plugin-agent-plus` 插件为 DSH 0.2.3-alpha.4 增加的运行记录、纯脚本任务和 IM 投递。[插件定时任务说明](automation.zh.md)。

## 概要

两个项目都提供具备工具调用、会话持久化、任务委派和定时任务的对话 agent（智能体），也都支持 Web、桌面界面和 MCP。Hermes Agent 将跨会话记忆、消息网关和任务结果投递集成在个人助手中。DeepSeek Harness（DSH）提供面向工作区的应用和 agent 运行时，可按配置档案（profile）组合插件、执行策略和 Session（会话）接口。

本文对比 DSH [`0.2.3-alpha.4`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4) 和 [Hermes Agent `1.0.0`](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.0)，核对日期为 2026 年 12 月 10 日。依据包括 DSH 当前检出版本的配置档案定义与包文档，以及 Hermes 的发布说明与官方文档。本文对比有文档依据的功能。模型质量、延迟和第三方集成不在验证范围内。

## 目录

- [共有功能与差异](#capabilities)
- [按使用场景选择](#use-cases)
- [开发参考](#developer-references)
- [DSH 可借鉴的功能](#recommendations)

<a id="capabilities"></a>
## 共有功能与差异

| 功能 | DeepSeek Harness | Hermes Agent |
| --- | --- | --- |
| 使用入口与部署 | 提供 Web 工作区界面、Electron 桌面端和单次运行的无界面 CLI（命令行界面）。同一启动器选择配置档案并加载插件包。[DSH CLI](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/apps/cli/README.zh.md)、[桌面端](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/apps/desktop/README.zh.md)。 | 提供 CLI/TUI、桌面端、Webapp 和消息网关。桌面端和 Webapp 可以在登录后发现 Hermes Cloud 主机。远程 Hermes agent 可在获得授权后访问桌面端所在的本机。[1.0 发布说明](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.0)、[官方文档](https://hermesagent.com/docs)。 |
| 跨会话记忆与技能 | 持久化 Session 历史，加载文件系统中的技能和项目指令。个人记忆可通过单独配置的 MCP 服务加入，例如 Memorix、Engram 或 Reference Memory。随发行版提供的配置档案默认未启用此类服务。[技能](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/skill/skill-filesystem/README.zh.md)、[MCP 记忆](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/mcp-memory.zh.md)。 | 内置记录事实的 `MEMORY.md`、记录偏好的 `USER.md`、历史会话检索和可由 agent 更新的技能系统。也支持外部记忆提供方。[记忆](https://hermesagent.com/docs/user-guide/features/memory)、[技能](https://hermesagent.com/docs/user-guide/features/skills)。 |
| 消息机器人 | 可选的实验性 IM 插件包提供飞书、Lark 和 QQ 机器人。Telegram 适配器和存储组件独立提供，使用时需要自定义配置档案并设置消息准入规则。[IM 插件包](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/experimental/im-bundle/README.zh.md)、[Telegram 存储](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/experimental/im-telegram-store/README.zh.md)。 | 内置消息网关，支持接入 Telegram、Discord、Slack、WhatsApp、Teams 等平台。发行版包含网关，各平台需分别配置。[消息平台](https://hermesagent.com/docs/user-guide/messaging)、[1.0 发布说明](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.0)。 |
| 定时任务与投递 | 自动化任务支持 RRULE 和 Cron 等重复规则。指令可投递到当前 Session、首次创建并在后续运行中复用的新 Session，或每次运行新建的 Session。界面可以查看收件箱投递回执。[定时任务指南](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/schedule.zh.md)。 | Routines 可以在新会话中运行 agent，将结果发回发起任务的聊天、投递到指定平台，或写入本地文件。Cron 也支持纯脚本任务，无需模型推理。[Cron](https://hermesagent.com/docs/user-guide/features/cron)。 |
| subagent 与协作 | 可委派给本地 DSH subagent，也可按需接入 Codex、Claude Code 和 ACP 等提供方。按需启用 Agent Teams 后，subagent 树共用持久化任务板，记录任务归属和依赖。工作流工具运行 JavaScript，可并行或按流水线委派任务。[subagent](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/subagent/subagent/README.zh.md)、[Agent Teams](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/team/agent-team/README.zh.md)、[工作流](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/workflow/workflow/README.zh.md)。 | 支持并行和后台委派，被中断的后台 subagent 可在各自的会话和工作树中继续。1.0 发布说明还列出了跨主机的多 agent 群聊。[1.0 发布说明](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.0)。 |
| 工作区与执行 | Web 界面以用户选择的目录作为工作区，支持文件操作和命令执行。工具审批遵循当前配置档案的权限与沙盒策略。[Web 界面](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/index.zh.md)、[沙盒策略](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/sandbox/sandbox-policy/README.zh.md)。 | 内置终端后端包括本机、Docker、SSH，以及 Modal、Daytona 等托管环境。工具集、命令审批和执行后端均可配置。[配置](https://hermesagent.com/docs/user-guide/configuration)、[工具](https://hermesagent.com/docs/user-guide/features/overview)。 |
| 浏览器、桌面自动化与语音 | 浏览器与计算机操作服务可接入可选提供方。实验包涵盖浏览器控制、原生桌面自动化及语音能力，实际可用性取决于配置档案和宿主机权限。[浏览器操作](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/browser-use/browser-use/README.zh.md)、[计算机操作](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/computer-use/computer-use/README.zh.md)、[实验包](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/experimental/README.zh.md)。 | 浏览器工具和语音工作流属于官方文档列出的产品功能，包括浏览器导航、CLI 语音交互和 Discord 语音频道。实际可用性取决于工具提供方和平台配置。[工具](https://hermesagent.com/docs/user-guide/features/overview)、[语音模式](https://hermesagent.com/docs/user-guide/features/voice-mode)。 |
| 模型与扩展 | 支持 DeepSeek 和其他提供方，也可配置自定义 OpenAI 兼容端点。Cordis 插件可提供工具、服务和界面，按顺序叠加的插件包和覆盖配置决定使用哪些实现。MCP 客户端可连接外部工具服务器。[模型提供方](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/providers.zh.md)、[DSH CLI](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/apps/cli/README.zh.md)、[架构](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/architecture.zh.md)、[MCP 客户端](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/mcp/mcp-client/README.zh.md)。 | 支持托管模型和本地模型。插件和钩子可扩展工具、集成和记忆，并可通过产品配置接入 MCP 服务。[配置](https://hermesagent.com/docs/user-guide/configuration)、[功能概览](https://hermesagent.com/docs/user-guide/features/overview)、[MCP](https://hermesagent.com/docs/user-guide/features/mcp)。 |
| 编程接口 | Python 与 TypeScript SDK 通过 JSON-RPC 调用 Session API，专用自动化配置档案提供 ACP（Agent Client Protocol）。Session 持久化可使用 JSONL 或 SQLite 提供方，模型可见输入记录为 Session 事件。[Python SDK](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/python-sdk.zh.md)、[TypeScript SDK](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/sdk/client/README.zh.md)、[CLI 模式](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/apps/cli/README.zh.md)、[Session 持久化](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/session/session-persistence/README.zh.md)。 | Python 应用可以嵌入 `AIAgent`。外部程序可使用 ACP、TUI 网关的 JSON-RPC 接口或 OpenAI 兼容 HTTP API。源码也提供批量执行提示词的工具。[编程接口](https://hermesagent.com/docs/developer-guide/programmatic-integration)、[Python 库](https://hermesagent.com/docs/guides/python-library)。 |

<a id="use-cases"></a>
## 按使用场景选择

- 如果需要一个能跨会话记住偏好、定期把报告发到聊天应用的个人助手，Hermes 在同一个发行版内提供记忆、消息接入和投递。DSH 可通过分别配置记忆与 IM 组件覆盖其中一部分需求。[Hermes 记忆](https://hermesagent.com/docs/user-guide/features/memory)、[Hermes Cron](https://hermesagent.com/docs/user-guide/features/cron)、[DSH 记忆](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/mcp-memory.zh.md)、[DSH IM](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/experimental/im-bundle/README.zh.md)。
- 如果要把工作区 agent 嵌入自有应用，并为它定义权限策略、工具提供方和 Session 控制，DSH 提供配置档案组合与专用的 Python 和 TypeScript SDK。Hermes 支持在 Python 进程中嵌入 agent，也向外部客户端提供 ACP 和 HTTP 接口。[DSH 架构](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/architecture.zh.md)、[Hermes 集成](https://hermesagent.com/docs/developer-guide/programmatic-integration)。

<a id="recommendations"></a>
## DSH 可借鉴的功能

P0 是首批实施项，P1 在其基础上推进，P2 等实际使用证明确有需求后再做。P0 的记忆和定时任务可以并行推进。记忆能改善日常对话的连续性，任务运行记录能让用户确认无人值守的任务是否完成。

| 优先级 | 建议 | 首个验收条件 |
| --- | --- | --- |
| P0 | 增加有作用域的跨会话记忆，支持写入审批和按需检索。 | 在 Session A 批准一条项目记忆，在同一工作区的新 Session 中读到该条目，同时确认无关工作区无法读取。 |
| P0 | 在自动化任务页面展示每次定时运行的结果。 | 指令进入收件箱后发生模型错误，页面显示运行失败并链接到目标 Session。入队后、执行前重启，页面明确显示待处理或中断。 |
| P1 | 提供由用户发起的技能沉淀入口，把已验证的流程保存为技能。 | 审阅并批准一份项目技能的更新提议，在新 Session 中用已保存的技能完成该流程。 |
| P1 | 支持按需开启定时任务结果的外部投递。 | 模拟目标投递失败，结果仍能在 DSH 中查看，页面显示投递失败，重试发送时不重新运行 agent。 |
| P2 | 扩展后台学习，并支持由宿主明确授权的纯脚本定时任务。 | 在记忆或技能试点中统计提议采纳率、重复率与模型成本。纯脚本任务验证配置的执行权限，并将脚本结果写入同一套运行记录。 |

### 跨会话记忆

Hermes 在会话开始时载入一份精简的记忆快照，agent 也可以按需搜索旧会话。它支持暂存待审批的写入，并展示学习记录。DSH 可先支持经用户批准的配置档案级偏好，以及限本工作区使用的项目经验。新 Session 的初始上下文只载入少量已批准、普遍适用的条目。项目经验按相关性和适用条件检索，并提供来源与修订信息供审核。执行替换或删除前，确认原条目仍与审批时一致。将实际提供给模型的记忆记入 Session 事件，避免后续编辑改变对历史请求的理解。[Hermes 记忆](https://hermesagent.com/docs/user-guide/features/memory)、[DSH 架构](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/architecture.zh.md)。

可以用本地 `dsh-plugin-agent-plus` 插件做试点。其源码已实现审批、来源与修订记录、适用条件和按需记忆检索。试点独立于发行版自带的配置档案。DSH 也已有工作区范围的实验性 Session 搜索组件，可用历史检索找依据，用已批准的记忆条目保留长期偏好和事实。[DSH Session 搜索](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/experimental/session-search/README.zh.md)、[DSH MCP 记忆](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/user/guide/mcp-memory.zh.md)。

个人上下文插件试点为同一配置档案的会话共用每日模型请求额度。启用后，两轮显式纠正可以提前触发复盘。审批列表继续记录提议采纳、重复与模型用量。

### 技能沉淀

Hermes 的 `/learn` 可将对话或参考材料整理成技能。DSH 现已提供由用户显式调用的 `/learn`，用于沉淀已经验证的流程。它在对话中展示目标路径与完整草稿或差异，默认保存到项目范围，个人范围需要用户明确选择。Agent 在保存前请求用户确认具体提议。先在新 Session 中验证复用，再试点由反复纠正触发的后台提议。[Hermes 技能](https://hermesagent.com/docs/user-guide/features/skills)、[DSH Agent 预设技能](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/preset/agent-preset/README.zh.md)。

个人上下文插件试点新增了需手动开启的后台技能提议。个人聊天的一轮对话正常完成且至少调用五次工具后，插件用单独的模型请求对照当前技能目录复盘这一轮，最多提出一项新技能，或对已有可编辑技能给出完整修订。用户在「个人上下文」批准前不会写入任何文件，新技能由用户选择保存到项目或个人范围。更新只在文件仍与复盘时的版本一致时生效。试点使用独立的每日请求额度，并记录采纳、重复与模型用量。

### 定时任务

Hermes 和 DSH 都分别显示任务执行和结果投递的状态。DSH 保存指令进入 Session 收件箱的回执，观察接收该指令的轮次，并显示运行状态、可用的回复或错误摘要与会话入口。[Hermes Cron](https://hermesagent.com/docs/user-guide/features/cron)、[DSH 定时与投递](automation.zh.md)。

DSH 支持每个任务配置一个 IM 投递目标。运行记录分别显示执行结果和发送结果。确认发送失败时可重试同一份已保存的摘要。发送中断时显示结果未知。[Hermes Cron](https://hermesagent.com/docs/user-guide/features/cron)、[DSH IM 插件包](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/experimental/im-bundle/README.zh.md)。

DSH 纯脚本任务由配置者确认文件摘要和执行目录，宿主在只读隔离中执行。任务运行记录保存退出码和有长度限制的输出。脚本执行无需模型或 Session。[已授权脚本任务](automation.zh.md)。

<a id="developer-references"></a>
## 开发参考

两个项目都支持在脚本中调用工具。DSH 的程序化工具调用（PTC）让脚本中的工具调用通过共用的执行流程，另有工作流工具编排 subagent。Hermes 通过 `execute_code` 支持在 Python 中组合工具，通过 `delegate_task` 提供后台委派。[DSH 工具执行](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/tool-execution-pipeline.zh.md)、[DSH 工作流](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/workflow/workflow/README.zh.md)、[Hermes 工具](https://hermesagent.com/docs/user-guide/features/overview)、[Hermes 1.0 发布说明](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.0)。
