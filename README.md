# Agent Plus for DeepSeek Harness

这是 Agent Plus 的插件市场发行分支，包含预构建的定时任务运行文件。使用 [dsh-market](https://github.com/dsh-market/dsh-market) 的已安装页检查并更新。

建议在 DSH Market 安装或更新，或使用固定的 GitHub Release 下载地址。Desktop 使用配套 CLI：

```sh
dsh plugin --profile desktop add https://github.com/TNJ2026/dsh-plugin-agent-plus/releases/latest/download/dsh-plugin-agent-plus.tgz
```

重启 Desktop 后，在插件市场的已安装页检查更新。旧 npm、Git 分支和本地文件安装与 GitHub Release URL 是不同安装来源，已有其他来源的安装需明确切换；无需清空个人上下文。

[使用说明和源码](https://github.com/TNJ2026/dsh-plugin-agent-plus/blob/main/README.zh-CN.md)

## 0.42.0

- 加固工具搜索、CLI 适配器、委派、任务看板、记忆与技能管理、会话生命周期及并发控制。
- 后台记忆、技能复盘按各轮实际使用的模型提供商隔离，修复智能体复盘及历史批次处理。
- 移除离线训练数据导出；保留既有个人上下文、记忆、任务看板和定时任务功能。
- 改进自动化运行时包验证及跨版本兼容性；发行包要求 Node.js 22.15+。

## 0.41.0

- 支持在批准前编辑待审批记忆及适用条件；审批仅应用用户实际审阅的内容，过期审批需刷新后重新确认。
- 统一工作区主目录解析，适配环境注册表；不可用的环境不会被错误归属。
- 智能体配置表单中的 CLI 原生权限选项仅显示一次。
- 修复发行包的个人助手预设导出，保证标准模式继承入口可加载。

## 0.40.0

- 个人助手继承 DSH 标准模式工具配置。
- 移除 Agent Plus 内置 IM 投递、看板通知和定时任务结果投递集成，保留任务看板、定时任务本身与个人上下文。
- 清理相关界面、路由与配置；既有 GitHub Release 安装可通过 dsh-market 检查升级。

## 0.39.0

- Soul 编辑和后台记忆审查产生的提案需审批；现有 Soul 快照迁移到系统提示词开头。
- 按需工具加载支持 Agent fork 继承，个人助手会话可独立管理工具策略。
- 跨平台发现并启动 Codex、Claude Code、Antigravity CLI，隐藏未安装的后端。
- 完善看板投递、权限与执行控制，刷新工作区记忆管理。
- 简化缓存与训练设置：保留缓存监测与离线训练工具，移除自动缓存维护和 Web 训练导出。
- GitHub Release 同时提供固定文件名及版本化安装包，dsh-market 可检查官方稳定发行。

## 0.38.3

- 在「自动化任务」中选择任务，打开「消息投递」配置目标和条件，展开查看近 7 天的投递记录。Agent Plus 设置保留全局 IM 开关。
- 「任务运行记录」显示对应回复，长内容可以展开。无法确认归属时会提示查看关联会话。读取历史不会重新执行任务或发送消息。
- 已在 DSH Desktop 0.3.0-rc.4 验证任务详情页集成。

[查看功能截图](https://github.com/TNJ2026/dsh-plugin-agent-plus/tree/main/assets/screenshots)

## 0.38.2

发行分支改名为 `release`。已使用旧分支安装的用户，请执行上方命令切换一次安装来源。后续更新可直接在插件市场完成。

## 0.38.1

缓存统计标题移除“北京时间”，无状态提示时不再占用额外空间。保留监测关闭、本次启动以来及续期中的提示。
