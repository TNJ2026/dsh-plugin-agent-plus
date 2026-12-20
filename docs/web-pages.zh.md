# 网页按需读取

开启 Agent Plus 提示词缓存监测时，顶层 `web_fetch` 成功返回的长文本会生成预览。预览和每次 `web_read` 均按 DeepSeek V4 分词表限制在 4,096 tokens 内，包含来源、不可信内容提醒和下一段位置。其他模型的分词可能不同。短页原样通过。若回读工具不可用或保存失败，保留原工具结果。

同一会话可将 Continue 中的 page 和 offset 传入 `web_read`，无需重新联网。offset 是从零开始的 UTF-16 位置。每个长页保存到当前 profile 的 `personal-context/web-pages/<会话摘要>/<page>.json`，其中 body 是抓取服务返回的原文，text 是工具渲染结果。回读范围以 text 为准。若抓取服务或宿主已截断，预览会标明。文件可能含敏感信息，仅当前用户可读写，保留到手动删除。删除后无法回读。

在功能设置的提示词缓存统计中展开“网页按需读取”。仅统计返回用量的普通模型请求。预览节省按完整工具文本与预览的 token 差计算，回读成本按回读片段长度计算。同一片段随历史再次输入时再次计入。根据请求末尾到片段的距离和 API 报告的缓存用量估算冷热单价，消息封装和缓存边界可能影响精度。缺少价格或缓存用量时仅累计 token。净节省是两者未舍入金额之差，未模拟额外工具声明、推理输出和对话轮次。未发送全文的账单无法直接观测。

单列的新回读请求总费用按该批次实际输入、缓存、输出用量及配置单价计算，包含同批其他工具和上下文。此项属于普通请求费用，不能再次从净节省扣除。

分词表来自 [DeepSeek-V4-Flash tokenizer.json](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/blob/main/tokenizer.json)，以 gzip 保存于 lib/prompt-cache/deepseek-v4，附原 MIT 许可证。运行时无需下载。
