---
description: "将 DSH 会话导出为训练 JSONL，并通过 SDK 批量采集模型轨迹。"
kind: "user-guide"
---

# 训练数据导出与批跑

支持 DSH 0.2.3-alpha.4 的 Session v4 日志。先选择要导出的会话，或用一组提示词生成新的会话。导出的文件保存在本地。

## 导出现有会话

在会话输入 `/export`，下载 Session ZIP。使用 Node.js 24.22.3 或 DSH 支持的更新版本。在插件目录安装训练命令的依赖（`npm install --prefix training`），然后运行以下命令。也可用 `--runtime` 指向已安装的同版本 SDK 所在的 `package.json`。在 DSH 源码目录有可用构建产物时，可指向 `apps/cli/package.json`。

```sh
node training/cli.js export --input ./session.zip --output ./sft.jsonl.gz --format sft
```

`--input` 可重复，用于合并多个 ZIP、Session v4 JSONL 或其 gzip、Zstandard 压缩文件。同一个 Session ID 只导出一次。加 `--descendants` 可包含 ZIP 中的子会话。输出路径以 `.gz` 结尾时自动压缩，已有文件会阻止写入。

支持会话导出的 DSH Web 还可以通过已登录页面的 `api/dsh-personal-context/training?sessionId=<ID>&format=sft` 下载单个会话；地址相对于当前 DSH Web 页面。该入口复用宿主的 Session 日志读取，支持宿主已注册的消息投影。离线转换遇到依赖自定义投影的日志会报告重建失败，可改用宿主导出。

## 批量执行提示词

将输入保存为 `prompts.jsonl`，每行一条，`id` 唯一。

```jsonl
{"id":"example-1","prompt":"给出阶段性验收清单。"}
{"id":"example-2","prompt":"将以下会议记录整理成行动项。"}
```

使用已配置模型的 SDK 配置档案，输出到一个尚不存在的目录。

```sh
node training/cli.js batch --input ./prompts.jsonl --output ./training-run \
  --home /absolute/path/to/sdk-home --format trace --concurrency 2
```

每条提示词创建独立 Session。默认串行，`--concurrency` 可设为 1 到 8，并发会话使用同一个 `--cwd`。可用 `--provider`、`--model`、`--max-tokens` 指定模型路由和输出上限，用 `--patch` 加载额外 SDK 配置。批跑会产生模型请求，并沿用所选 SDK 档案的工具和权限。输出目录包含训练数据 `dataset.jsonl.gz`、每条输入的状态 `runs.jsonl` 和原始 `sessions/`。失败的案例不会产生训练样本，任一失败会使脚本返回非零退出码。

## 选择格式

- **`trace`** 每次成功模型请求一行，保存该请求的逻辑消息、请求头、工具定义与工具历史，以及从记录流重建的模型输出。图片或文件沿用 Session 中的附件引用。Fork 的继承段提供上下文，样本从当前 Session 自己的请求开始。
- **`sft`** 每行使用 `messages` 与可选的 `tools`。工具调用的 ID 与后续请求中的工具结果关联。早期 assistant 消息标为 `weight: 0`，末尾输出作为该条样本的训练目标。推理块会被移除，无法表达的图片、文件、工具定义变更和延迟加载工具会跳过该条样本。

导出包含系统提示、对话正文和工具输出。原始轨迹还可能含推理及附件引用。分享或用于训练前先检查、脱敏，并按会话划分训练集和验证集，避免同一会话的不同请求跨集合。
