# AI-data-crawler

通过 GitHub Issues、AI agent 和 GitHub Actions，将数据爬取需求转化为可审查的爬虫。

## 使用流程

1. 在 Issues 中选择数据爬取需求模板，填写内容领域、时间跨度、地域范围、预设源站、数据字段、更新频率和 AI agent。
2. 需求分析工作流查找并验证源站，提交需求文档及源站清单 PR。审阅并合并后，需求 issue 关闭，工作流为各源站创建子 issue。
3. 所选 agent 分析页面渲染方式和可用 API，选择 JSDOM、Playwright 或 KoAJAX，实现基于 `mobx-restful-migrator` 的爬虫及 10 条样例数据，提交 PR 审核。
4. 爬虫合并后按需求中的频率定时运行，数据追加至源站域名和页面路径对应的 YAML 文件。仓库可在后台配置 webhook，接收包含源站信息和新增数据的通知，无需在 issue 中填写。

## 初始化配置

在由此模板创建的仓库中启用 Issues、Actions 及创建 PR 的权限，确保默认分支允许 Actions 推送数据；启用 GitHub Copilot coding agent 后才能指派 Copilot 子任务。配置仓库 Actions secrets：

- `AUTOMATION_TOKEN`：能访问本仓库的令牌，需具备 Contents、Issues、Pull requests 和 Actions 的写权限；用于创建 PR、关联子 issue、指派 agent 和触发工作流。指派 Copilot 时还需授予令牌适用的 Copilot 请求权限。
- 所选 AI 厂商对应的凭据：`COPILOT_TOKEN`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`ANTHROPIC_API_KEY`、`QODER_PERSONAL_ACCESS_TOKEN`、`MOONSHOT_API_KEY` 或 `KILO_CONFIG_CONTENT`。只需配置会使用到的厂商。
- `WEBHOOK_URL`：可选的后台通知地址；不配置时跳过通知。每次数据成功推送后，向该地址 POST JSON，包含 `source`（源站 URL）和 `records`（本次抓取的数据）。

定时任务以 UTC 为准：每小时、每天 00:00、每周一 00:00 或每月 1 日 00:00。也可在 Actions 中手动运行爬取工作流；GitHub 定时任务可能延迟，错过的多个周期合并为一次补采。数据文件以 JSON 数组形式写入 `.yml`（JSON 是 YAML 的子集），重复抓取的记录也会追加。源地址含查询参数时，文件名附加查询哈希以避免覆盖；单次爬虫标准输出上限为 64 MiB。

需求 PR 的 `sources.yml` 也采用 JSON 格式的 YAML，审阅时请保持该格式。合并的爬虫通过 `crawlers/` 中的 JSON 清单登记源站、频率和脚本；脚本通过标准输出返回 JSON 数组。Playwright 爬虫的清单还须注明所需浏览器，以便工作流安装。

如需求分析或源站实现工作流失败，可在 Actions 中重新运行失败的任务；也可手动触发相应工作流并填写 issue 编号。源站实现派发成功不代表实现任务已成功，应检查该任务的运行状态和 PR。
Webhook 在数据推送后发送；通知失败不会回滚数据，重新运行爬取会再次采集和追加，而不是单独重发上次通知。

本地使用 Node.js 22 运行 `node --test tests/*.mjs` 可执行自动化测试；实际 AI、GitHub 和源站集成还需相应凭据和网络。

## 风险提示

AI agent 会读取需求、源站页面及其内容并运行命令。恶意或错误内容可能影响生成结果、触发提示词注入或泄露 agent 能访问的凭据；合并前请审阅源站、代码和数据。请仅配置必要的最小权限凭据，保护 webhook 和 AI 服务密钥，并自行评估数据采集的授权、隐私和网站使用条款。
