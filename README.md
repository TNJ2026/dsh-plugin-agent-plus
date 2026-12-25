# Agent Plus for DeepSeek Harness

这是 Agent Plus 的插件市场发行分支，包含预构建的定时任务运行文件。使用 [dsh-market](https://github.com/dsh-market/dsh-market) 的已安装页检查并更新。

使用 Desktop 配套的 DSH CLI 安装，保留分支名以跟踪后续发行版本。

```sh
dsh plugin --profile desktop add 'github:TNJ2026/dsh-plugin-agent-plus#release'
```

重启 Desktop，在插件市场的已安装页检查更新，选择 Agent Plus 的更新按钮。升级沿用当前配置档案。无需卸载插件或清空个人上下文。直接安装本地压缩包会切换来源，停止跟踪本分支。

[使用说明和源码](https://github.com/TNJ2026/dsh-plugin-agent-plus/blob/main/README.zh-CN.md)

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
