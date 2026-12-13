# tech-digest

> Windows 环境请使用 Node.js 24。需要模型评分或生成草稿时，请先配置对应的命令行工具（如 Grok CLI 和 agy），并确保命令在 PATH 中可用。请勿提交本地配置、凭据和运行数据。

每天 18:45 由 Windows 计划任务启动，采集、评分并通过飞书 HTTP 接口投递「AI 硬核技术晚报」，完成后进程退出。22 路活跃信源包括 20 路免费公开源和 2 路 Grok 订阅源。入选线为 7 分，每个业务日最多选出「硬核技术」8 条和「工具项目」6 条。

## 安装和配置

使用 Node.js 24，验收版本为 24.22.2。

```powershell
npm.cmd ci --no-audit --no-fund
npm.cmd run check
```

首次配置时，把 `config/local.example.json` 复制为 `config/local.json` 并填入目标群 `chatId`。飞书凭据保存在独立 JSON 文件，包含 `appId` 和 `appSecret`。可设置 `credentialsFile` 指向该文件，默认使用 `%USERPROFILE%\.agent-secrets\feishu-news-app.json`。可选 `proxy` 只接受 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`。业务时区由 `timeZone` 指定，默认为 `Asia/Shanghai`。

`TECH_DIGEST_CHAT_ID` 和 `TECH_DIGEST_CREDENTIALS` 分别覆盖文件中的 `chatId` 和 `credentialsFile`。状态目录按 `--state-dir`、`TECH_DIGEST_STATE`、`config/local.json` 的 `stateDir`、`NEWS_HOME_STATE`、仓库的 `state/` 依次选择。数据与投递记录共同保存在 WAL 数据库 `digest.sqlite`，进程互斥使用单独的 `collect-mutex.sqlite`，每轮运行记录写入 `runs.log`。已有 `news.sqlite` 的部署需要在启用任务前单独迁移历史数据，以保留已推送标记、归并关系和采集状态。

## 命令

```powershell
node bin/tech-digest.mjs status --json
node bin/tech-digest.mjs preview --out .\state\preview --no-collect
node bin/tech-digest.mjs run --dry-run --no-collect
node bin/tech-digest.mjs run
node bin/tech-digest.mjs collect --public-only
node bin/tech-digest.mjs digest --prepare --json
node bin/tech-digest.mjs digest --json
node bin/tech-digest.mjs sources --json
node bin/tech-digest.mjs ack <id>
```

- `run` 采集、归并并为最终入选条目补写摘要。飞书确认收到卡片后，标记卡上条目和归并成员为已推送。同一天已成功投递时会直接跳过，可用 `--force` 发起重新投递。全源失败且当天没有可用候选时，发送当天最多一张「今天晚报没生成」卡并以退出码 1 结束。`--dry-run` 仍执行投递准备，只生成渲染统计。`--no-collect` 跳过采集，`--date YYYY-MM-DD` 指定业务日期。
- `preview --out <dir>` 生成 `digest.json`、`card.json`、`preview.txt` 和 `preview.html`。默认先采集并准备候选，使用 `--no-collect` 时只读既有状态，可另加 `--prepare` 补写摘要。纯文本预览包含标题、分栏、摘要、分数和原文链接。`preview.html` 是可离线双击打开的单文件网页：报头与当日统计、「全部 / 硬核技术 / 工具项目」筛选、评分徽章、热度指标、原文按钮、可折叠的信源体检，右上角可切换夜间模式（选择记在浏览器本地）。页面不加载任何外部字体、样式、脚本或图片，所有内容经 HTML 转义，只有 http(s) 原文链接会生成可点击链接。
- `status --json` 只读查看当天投递、最近发送、采集和信源健康。普通 `digest --json` 同样只读，可用 `--date YYYY-MM-DD` 指定日期。需要补写摘要时使用 `digest --prepare --json`。
- `collect` 采集、补正文、合并、核查 GitHub 项目并评分。`--public-only` 或 `TECH_DIGEST_PUBLIC_ONLY=1` 跳过两路 Grok 并禁用采集凭据读取。该环境变量优先于 `NEWS_HOME_PUBLIC_ONLY`。
- `bin/news.mjs` 保留 `collect`、`digest`、`sources`、`alerts` 和 `ack` 的兼容入口。`alerts --json` 可读取历史未确认提醒。[输出字段](docs/输出字段.md)

## Windows 计划任务

使用 Windows PowerShell 5.1，从部署目录安装。触发时间采用 Windows 本机时钟，业务日期由 `timeZone` 计算。任务在当前交互式用户下以普通权限运行，错过触发时可补跑，运行上限为 25 分钟。

```powershell
& .\scripts\install-task.ps1 -WhatIf
& .\scripts\install-task.ps1
Get-ScheduledTask -TaskName 'TechDigestEvening'
Get-ScheduledTaskInfo -TaskName 'TechDigestEvening'
node bin/tech-digest.mjs status --json
& .\scripts\uninstall-task.ps1 -WhatIf
```

脚本默认从 PATH 查找 node.exe，请确保版本为 24，也可用 `-NodePath` 指定 Node 24 的绝对路径。`-At '19:00'` 可覆盖默认的 `18:45`，`-StateDir 'D:\Digest State'` 可传入独立状态目录，`-TaskName` 可指定任务名。安装脚本生成 `conhost.exe --headless` 动作，执行一次 `tech-digest run`。确认卸载时运行 `& .\scripts\uninstall-task.ps1`。

## 信源与配额

评分与摘要由 `llm.backend` 控制，默认为 `agy`，可选 `gemini-api` 或 `off`。GitHub 可选凭据来自 `github-readonly.json`（`token` 字段），`gemini-api` 使用 `gemini-api.json`（`apiKey` 字段）。采集与模型凭据目录见 `config/settings.json`。

- HN 与 Show HN 在 Algolia 按 100 分、48 小时过滤，本地再检查热度和 AI 词边界。HN 从硬核栏开始，Show HN 属工具栏。
- `x-grok-builders` 按 `config/x-builders-accounts.json` 中的 25 位活跃实践者执行固定查询，`x-grok-discover` 自由发现硬核主题。两路各自每日最多启动一次并复用当日结果，使用免费 FxTwitter 核验真实作者、正文、时间和指标。
- 每轮最多核查 30 个当天尚无贡献者和发布记录核查结果的 GitHub 仓库，同一业务日复用已核查结果。
- 评分每天最多 200 条，硬核 150 条、工具 50 条。摘要另有每日 30 条额度。`config/rubrics/` 和 `config/score-caps.json` 定义两栏评分及封顶规则。
- HN、Show HN、Lobsters AI、Mario Zechner 的推荐阅读、GitHub 三路、follow-builders 与两路 Grok 可补外链正文。短 X 帖优先补首条站外链接，GitHub 仓库取 raw README。外链逐跳验证 URL 与 DNS，真实连接使用已验证地址。仓库配置启用 `articleBody.allowFakeIpRange`，仅对通过 URL 校验的域名 DNS 结果接受 Clash/Mihomo 的 `198.18.0.0/15` 虚拟地址。AINews 与 follow-builders 的 X 线索可用 `x.body` 补帖文。

仓库测试使用临时状态、假网络与假模型。采集和投递准备结束时清理超过 7 天的模型临时目录。

## 投递排障

收到 `DIGEST_DELIVERY_UNCERTAIN` 时，先核对目标飞书群中对应业务日期的卡片。若卡片已送达，保留待确认记录并核对本地投递回执。只有在确认卡片未送达且当前运行已经退出时，才备份 `<stateDir>/digest.sqlite`，清理 `kv` 表中该日期的 `delivery-pending:<date>` 后重跑。查询与清理语句见[输出字段](docs/输出字段.md#投递结果不确定)。

## License

[MIT](LICENSE) © 2026 cheng-er
