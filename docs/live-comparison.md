# 获批后的只读对照

这是 [真实对照判据](evals.md) 的独立执行入口，不是通过记录。日常的 `node --test test/compare.test.mjs` 只用临时密钥和本地 TLS 模拟 Google；不会读取真实站点或启动模型。

## 完整对照的授权与预算

先取得对**这一个资源、已定稿的太平洋时间窗口、站点地图详情、待检查 URL 及请求上限**的明确批准。审批文件放在仓库外的私有目录，不把凭据放进文件。以下为合成示例：

```json
{
  "siteUrl": "https://example.invalid/blog/",
  "startDate": "2026-06-05",
  "endDate": "2026-06-11",
  "feedpath": "https://example.invalid/blog/sitemap.xml",
  "inspectionUrl": "https://example.invalid/blog/article",
  "budget": 1
}
```

资源也可用精确的 `sc-domain:example.invalid`。URL 前缀必须以 `/` 结尾。地图和检查 URL 均须属于该资源。日期含首尾，不能早于 2026-05-18，结束日必须早于太平洋时间今天。日期已结束不保证数据已定稿，审批人仍须核对。

在获批的运行环境中设置 `GOOGLE_APPLICATION_CREDENTIALS` 指向只读服务账号密钥，按需沿用代理。**以下命令会实际请求 Google**：

```sh
node evals/compare.mjs --authorized /private/approved.json
```

只接受上述显式参数及六个字段，不从工作目录自动加载配置。不传审批文件、指定 URL 越出资源范围或预算不足都不启动认证。下文“不重试”指数据请求；OAuth 取令牌沿用依赖库的有限重试，不计入数据请求预算或 `attempts`。脚本不替代人工审批，也不管理跨次预算：

- `budget: 1`：只发一次 Web AI 无维度合计直连探针，不启动 MCP。非空且曝光为正时记 `PROBE_ONLY`，不代表对照通过。
- `budget: 2..18`：不足以完整对照，零请求。
- `budget >= 19`：先探针，再执行下表六组，最多 19 次数据调用。另跑一次探针再跑完整对照，合计最多 20 次，须分别有足够的剩余授权。OAuth 认证另计。

## 单独复测 URL 检查

只对明确获批的资源和 URL，使用独立的三字段审批文件。预算必须为 3，认证另计。不能复用完整对照的审批或已用完的预算。以下为合成示例：

```json
{
  "siteUrl": "sc-domain:example.invalid",
  "inspectionUrl": "https://example.invalid/",
  "budget": 3
}
```

```sh
node evals/compare.mjs --authorized /private/inspection.json --inspection-only
```

只跑 URL 检查的直连 A → stdio MCP → 直连 B，不探测 AI，不查地图，不重试。检查的是 Google 索引记录，不测试实时网页，也不使用搜索数据的日期窗口。两种模式都输出以下诊断：

- **同次保真 `fidelity`**：用一次性密钥，分别计算 MCP 的 HTTP 客户端收到的 JSON 和 stdio 客户端解析结果的 HMAC。只忽略对象键序，保留数组顺序、空值、缺失与扩展字段。比较的是解析后的 JSON，不是网络字节。请求越界、重复或收到有效响应后输出失真即失败，不会被直连漂移掩盖。
- **跨次一致 `coreStatus`**：比较 `indexStatusResult` 的 `verdict`、`coverageState`、`robotsTxtState`、`indexingState`、`pageFetchState`、`googleCanonical`、`userCanonical`、`lastCrawlTime`。仅 `corePresent` 列出三份记录都有的非空字符串字段。缺失和显式 null 不同。缺少有效判定记 `UNVERIFIED`，核心字段变化记 `INCONCLUSIVE`。
- **差异 `differences`**：分别列出 A-B、A-MCP、MCP-B 的差异字段名。报告链接、引荐地址、地图、抓取设备及其他辅助信息的变化不单独否决单项复测；未知键归为 `other`。不输出字段值、动态键名或响应摘要。
- **失败定位 `error`**：请求失败时记录阶段（如 `DIRECT_A`、`MCP`、`DIRECT_B`）、白名单错误码和直连可用的 HTTP 状态码。不输出上游报错正文或动态原因。

单项复测须同次保真和跨次一致均通过才返回 `PASS`。这不表示网址已收录：Google 三次都报告未收录也能验证正确传输。单项复测不替代完整对照。

观测器仅在验收子进程预加载，依赖锁定的 gaxios 7.3.1 适配器。按顺序核对准备发送的数据请求；缺少观测证据不能通过。临时私有目录只记录状态和一次性校验值，退出时清理。升级依赖后先跑离线正反例。审批文件不自动失效，用完后移除，不重复执行。

## 完整对照与结论

每组依次执行 **Google 直连 A → 本仓库 stdio MCP → Google 直连 B**。直连请求独立构造，仅复用只读鉴权和传输。搜索均为 Web、无筛选、偏移 0；不续页、不加总明细、不读取查询词、不枚举站点或地图。遇到阻断即停，不重试或扩大范围。

| 用例 | 固定条件 |
| --- | --- |
| `overall.total`、`generativeAi.total` | 无维度，`byProperty`，行数上限 1。两组合计稳定且满足 0 < AI 曝光 < 整体曝光才通过 `scopeIsolation`。 |
| `overall.detail`、`generativeAi.detail` | `date,page`，`byPage`，行数上限 100。两组都要返回窗口及资源内的非空明细。 |
| `sitemap`、`inspection` | 指定 `feedpath` 的 `get_sitemap`；指定 `inspectionUrl` 的 `index_inspect`，语言 `en-US`。 |

客户端先核对工具能力和口径、偏移、行数标记。对照 Google 原文时仅忽略对象键序和搜索结果行序，每次只匹配一个完整行，重复次数、维度键顺序、嵌套数组、缺失字段、聚合方式及元数据均参与比较。

只有全部 `PASS` 才以 0 退出。空样本记 `UNVERIFIED`，不作零流量解释。直连漂移、并列行在满页边界替换、范围不符或两组合计曝光相等记 `INCONCLUSIVE`；AI 曝光更高记 `PAUSED`，须先核查。直连稳定但 MCP 原文不一致记 `FAIL`。请求或解析失败不能通过。重测需重新确认窗口和剩余预算。

**完整模式 v2 的唯一跨次例外**是 `inspectionResult.inspectionResultLink`。Google 将它定义为[网址检查报告链接](https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult)。本项目按[官方示例](https://developers.google.com/search/blog/2022/01/url-inspection-api)限定为 HTTPS 的 `search.google.com/search-console/inspect` 地址，要求唯一的 `resource_id` 与获批资源相同，且有唯一的非空 `id`。这是本地验收条件，不是假设上游永久采用该格式。只解析，不打开链接，不推断报告内容。

回执保留原始两两差异和 v1 完整响应判定 `strictStatus`。三份链接均合规时 `linkStatus` 为 `PASS`，否则不能通过。只在同次保真及核心字段均通过、移除该路径后其余全部内容一致时，允许链接值不同，记入 `exception`。即使只有中间一次上游响应不同，其他字段漂移仍记为无结论。单项复测不使用这项例外，旧回执不追溯改判。

标准输出为一条脱敏 JSON，含候选代码及依赖锁文件的构建指纹、资源类型、预算、已尝试的数据调用次数、用例状态和差异来源及字段类别。调用开始即计一次，认证或连接失败时不代表 Google 已收到该数据请求。脚本不保存原文；审批文件、站点和日期对应关系只在私有环境留存。通过对照不代表已批准发布、切换或修改现有配置。
