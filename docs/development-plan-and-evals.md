# gsc-data-mcp 设计说明与 Evals

配套文件：[验收用例与判据](evals.md)。

**gsc-data-mcp 是 GSC 的只读数据源。** 客户端无需调用模型即可读取整体搜索、生成式 AI 搜索、站点地图和网址检查数据。

## 设计依据

服务端保留五个只读工具，支持 Web AI 和显式分页。数据分析由调用方完成。

- **以 ahonn 为起点。** 按 [mcp-server-gsc 0.3.0](https://registry.npmjs.org/mcp-server-gsc/0.3.0) 的有效只读调用和原始响应做兼容基准。npm 的 `gitHead` 指向 [1acde25](https://github.com/ahonn/mcp-server-gsc/blob/1acde251b6e827d2e9233c26f38c280d29f39bcb/src/index.ts)。记录上游版本，按需同步，不跟随主分支整包升级。
- **参考 sonnivasquez 的校验逻辑。** 借鉴 [1.3.2 的组合规则](https://github.com/sonnivasquez/gsc-mcp/blob/v1.3.2/src/gsc/analytics-rules.ts)，按 Google 契约实现。不直接换包，是因为它[默认只展示 50 行](https://github.com/sonnivasquez/gsc-mcp/blob/v1.3.2/src/gsc/tools.ts)，其余依赖[临时数据集](https://github.com/sonnivasquez/gsc-mcp/blob/v1.3.2/src/gsc/datasets.ts)，而且[站点地图只保留部分字段](https://github.com/sonnivasquez/gsc-mcp/blob/v1.3.2/src/gsc/client.ts)。不适配就换包，调用方可能拿前 50 行当成全部结果。
- **不要照搬旧版的容错。** 本地离线复现：0.3.0 能接受但丢弃 `scope` 和 `startRow`；[权限报错后的重试](https://github.com/ahonn/mcp-server-gsc/blob/1acde251b6e827d2e9233c26f38c280d29f39bcb/src/search-console.ts)会把 `https://example.com/blog/` 换成 `sc-domain:example.com`。两种情况都可能返回看似可信、实际范围不对的数据。新实现必须原样执行请求，做不到就明确失败。

## 首版范围

只暴露五个工具：`list_sites`、`search_analytics`、`list_sitemaps`、`get_sitemap`、`index_inspect`。沿用 stdio、`GOOGLE_APPLICATION_CREDENTIALS`、Service Account 和代理配置；授权只申请 `webmasters.readonly`。沿用已有域名资源和 URL 前缀资源的精确值，不推测授权范围。

不提供 `submit_sitemap`、`detect_quick_wins` 或混有分析的 `enhanced_search_analytics`。原增强查询的纯取数需求迁移到 `search_analytics`，不承诺旧包所有工具可直接替换。没有独立的 `geo_*` 工具，不计算 AI 占比、趋势、归因、排名或优化建议。

### 从计划到取数，不经过模型

普通 Node 程序可以通过 MCP SDK 和 stdio 调用服务，无需重复实现 Google 的鉴权与查询。离线计划中的 `READY` 只表示可以开始执行，不表示已取得数据。

1. **计划。** 保留 `plan` 纯离线行为。由程序读取已批准的项目配置与任务模板，确定资源、日期、筛选、口径、分页策略和请求上限。缺少必要信息时列出缺项，不让模型猜测。
2. **执行。** 显式启动取数后，执行器重新核对授权、生产环境、任务状态和剩余预算。只对满足条件的 GSC 任务调用 `tools/call`。MCP 每次读取一页；默认单页，只有预先允许续页且预算足够时，执行器才按偏移继续。无人值守不等于默认定时采集。
3. **留证。** 执行器把响应按页保存到已获准的项目私有目录，按原任务 `key` 自动生成回执，记录原件位置、实际范围、请求次数和结果状态。原始数据不经过模型上下文，也不进入公共仓库。保留已取页；遇到预算耗尽、断页或失败时明确记录缺口，不能登记为完整成功。
4. **复用与分析。** 将回执交回原调度逻辑。相同范围内可复用且仍有效的证据不重复请求。后续分析按需读取获准的数据，模型不可用也不影响本次采集结果。

### 调用方与服务端的分工

- **调用方决定查什么。** 它核对授权资源、日期窗口、目标市场和设备，分配请求预算，决定是否翻页，保存证据并进行分析。预览站不能借用生产站数据。
- **MCP 只执行确定的请求。** 它校验参数、读取一页数据、返回原始响应或明确错误。规划用的 `verify` 和 `scopeRef` 留在调用方，不传给 Google。`scopeRef` 标识已核对的取证范围，不是搜索口径参数 `scope`。
- **兼容优先级。** 默认对接 `search_analytics`、`list_sitemaps`、`index_inspect`。另两个工具供核对资源和读取地图详情，不自动增加每次审计的请求数。

### 一次请求，一个口径

使用 `dimensions: "query,page"` 的整体搜索请求不能直接改成 AI 口径。需要 AI 证据时另起一条不含查询词的请求。两次请求分别计入预算、分别记录，不能共用同一份回执。以下为合成示例。

```json
{
  "siteUrl": "sc-domain:example.com",
  "startDate": "2026-12-01",
  "endDate": "2026-12-07",
  "type": "web",
  "scope": "generativeAi",
  "dimensions": "date,page",
  "rowLimit": 1000,
  "startRow": 0
}
```

| 请求 | 约定 |
| --- | --- |
| 不传 `scope` 或传 `overall` | 维持整体口径，保留旧类型 `web / image / video / news`。整体 Web **已包含**生成式 AI，不能与 AI 数据相加，也不能称为非 AI。 |
| `scope: "generativeAi"` | 首版只开放 `web`（默认）。可不分组，或按 `date / page / country / device` 分组，支持页面、国家、设备筛选。拒绝查询词维度、查询词过滤、搜索外观及未开放的类型，不删参数重试。 |
| 时间、维度及筛选 | 起止日按 Google 太平洋时间，含首尾。AI 历史始于 2026-05-18，首版对更早的起始日明确报范围错误，不裁日期。保留逗号分隔维度输入，按顺序转为数组。普通搜索的 `regexFilter` 明确映射为查询词 `includingRegex`，与 `queryFilter` 同传则拒绝，不再静默忽略。 |
| 单页读取 | `rowLimit` 默认 1,000，整数 1 至 25,000；`startRow` 默认 0，非负整数。每次只取一页，不自动拼接。满页可从当前偏移加返回行数继续请求，不代表一定有下一页；短页或空页也不证明覆盖了所有搜索。 |

Google 的[接口定义](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)和[生成式 AI 公告](https://developers.google.com/search/blog/2026/12/search-console-api-ai-platforms)是能力依据。AI 数据包括点击、曝光和 CTR，不提供查询词和平均排名。此处的 GEO 不包括第三方 AI 平台引用。Google 也支持 `webMultimodal` 和 `discover` 的 AI 数据；推迟这两项是项目取舍，不是上游缺失。

### 如何辨认返回的数据

- **旧调用不变。** 未显式传入 `scope` 和 `startRow` 的搜索请求，以及其他四个工具，成功时仍在 `content[0].text` 返回 Google 响应体 JSON。按调用方原始入参判断，不能让服务端默认值改变旧格式。
- **新调用带标记。** 只要显式传入 `scope` 或 `startRow`，同一位置就固定返回 `{data, meta}`。其中 `data` 为完整响应体，`meta` 记录最终请求的 `requestedScope`（省略时为 `overall`）、`startRow`、`rowLimit` 及本页的 `returnedRows`、`limitReached`。标记由适配器生成，**不是 Google 对口径或完整性的保证**。调用方先检查工具声明，再核对标记；收到旧服务的裸数据或标记不符，不得认作 AI 结果。
- **原文不动。** 不筛字段，不重算 CTR，不补日期、排名或零值。字段缺失、`null`、空数组和数值 0 各自保留。没有行只能说明本次请求未返回行，不能写成零曝光。`returnedRows` 只数本页实际行数；`limitReached` 仅表示该行数等于 `rowLimit`。
- **错误与空表分开。** 参数错误、权限不足、配额限制、网络错误、上游异常分别返回可识别的错误。保留可用的 HTTP 状态和原因，提供数据请求次数和可识别的脱敏底层错误码。
- **认证与数据请求分开计数。** OAuth 取令牌沿用依赖库自带的有限重试，不另加重试，也不计入 `attempts`。取令牌最终失败时返回 `AUTHENTICATION`，数据请求次数为 0。
- **数据请求仅资源列表可重试。** 只有 `list_sites` 在收到响应头前遇到 `ECONNRESET`、`ECONNABORTED` 或 `EPIPE` 时，才可在同一数据请求时限内原样重试一次。已收到 HTTP 响应、超时或取消均不重试。其余四个工具每次调用最多发一次数据请求，不改资源、口径、日期或筛选条件。

## 开发顺序

| 阶段 | 交付物 | 何时可以继续 |
| --- | --- | --- |
| 0. 固定基准 | 记录上游版本与代码来源，保存旧工具声明、合法请求和响应样本。先写丢参数、换资源的失败用例。 | 旧实现能触发指定失败。随复用代码保留 [MIT 声明](https://github.com/ahonn/mcp-server-gsc/blob/master/LICENSE)；若引入第二个项目代码，另核对 [Apache-2.0 第 4 条](https://www.apache.org/licenses/LICENSE-2.0)与 [NOTICE](https://github.com/sonnivasquez/gsc-mcp/blob/v1.3.2/NOTICE)。 |
| 1. 恢复只读取数 | 在本仓库接入五个工具，锁定只读授权、精确资源和原始返回。 | 旧调用回放、站点地图详情、URL 检查与错误路径通过。 |
| 2. 增加 Web AI | 增加可选口径、单页偏移、元数据与组合校验；提供不依赖模型的 Node 客户端示例。 | [离线 Evals](evals.md) 全过，故意植入的错误均被拦住。 |
| 2A. 程序化执行 | 调用方通过独立执行器复用计划、预算与回执，不改变 `plan` 语义。 | 模拟上游、禁用模型时，可以一次执行完成取数、按页保存、回填和重新规划。 |
| 3. 数据对照 | 获授权后，用独立名称运行候选包，与 Google 直连对照，回放旧客户端请求。 | 有稳定的非空 AI 证据，且旧调用没有退化。 |
| 4. 执行器接入验收 | 在隔离配置中用实际执行器验收，私下记录双方版本和脱敏回执。 | 数据对照和[接入用例](evals.md)均通过，才提出切换申请。 |

离线开发无需等待站点授权。获得授权后，优先做 [Evals](evals.md) 中“真实对照”第 1 步的小范围直连核对。真实响应与样本不符时先核查差异、修正契约或实现，再重跑离线用例。

**后续候选，不阻塞首版：** 其他搜索类型、品牌分类、多值筛选、小时与未定稿数据，按实际取数需求逐项增加。多站点批取、定时任务和 JSON/CSV 导出另行评估。分析、监控和历史仓库不进入 MCP。

## 交付边界

MCP 可独立交付。只有程序能完成从计划到回执的全过程，才算执行器离线接入完成。私有数据访问、启用和发布分别确认。
