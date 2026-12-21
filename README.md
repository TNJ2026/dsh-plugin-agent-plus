# Agent Plus for DeepSeek Harness

这是 Agent Plus 的插件市场发行分支，包含预构建的定时任务运行文件。使用 [dsh-market](https://github.com/dsh-market/dsh-market) 的已安装页检查并更新。

使用 Desktop 配套的 DSH CLI 安装，保留分支名以跟踪后续发行版本。

```sh
dsh plugin --profile desktop add 'github:TNJ2026/dsh-plugin-agent-plus#codex/market'
```

重启 Desktop，在插件市场的已安装页检查更新，选择 Agent Plus 的更新按钮。升级沿用当前配置档案。无需卸载插件或清空个人上下文。直接安装本地压缩包会切换来源，停止跟踪本分支。

[使用说明和源码](https://github.com/TNJ2026/dsh-plugin-agent-plus/blob/main/README.zh-CN.md)

## 0.38.1

缓存统计标题移除“北京时间”，无状态提示时不再占用额外空间。保留监测关闭、本次启动以来及续期中的提示。
