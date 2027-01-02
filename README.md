# gsc-data-mcp

只读 Google Search Console MCP。客户端可以直接取数，无需模型密钥。服务端每次返回一页，调用方控制请求预算、翻页和结果保存。MCP 不做分析，也不写入站点。

[设计说明](docs/development-plan-and-evals.md) · [Evals](docs/evals.md) · [验收摘要](docs/acceptance.md) · [真实对照](docs/live-comparison.md) · [上游来源](THIRD_PARTY_NOTICES.md)

## 先跑离线验收

需要 Node.js 20.3+、npm，以及生成临时测试证书的 OpenSSL。以下验收使用合成服务账号和回环 TLS 代理，不使用真实 Google 资源。

```sh
npm ci --ignore-scripts
npm test
npm run mutations
```

可选的跨仓测试需要包含 `bin/gsc.mjs` 和 `bin/sources.mjs` 的兼容执行器源码。设置 `SEO_AGENT_ROOT` 指向该目录后运行 `npm run test:seo`。要复现旧包问题，可将可信的旧版包目录传给 `npm run baseline -- /path/to/node_modules/mcp-server-gsc`。

**私有数据**：凭据、代理配置、授权文件、站点数据和运行回执应放在仓库外。不要在公开问题或日志中粘贴真实请求、查询词、报告链接及包含个人目录的错误堆栈。请用合成数据复现问题。

## 只读服务

stdio 客户端以 `node /absolute/path/to/gsc-data-mcp/bin/gsc-data-mcp.mjs` 启动服务，不经过 shell 或 npm 启动提示。设置 `GOOGLE_APPLICATION_CREDENTIALS` 指向仓库外的 Service Account JSON；只申请 `webmasters.readonly`。支持 `HTTPS_PROXY`、`NO_PROXY`。数据请求总时限 `GSC_TIMEOUT_MS` 默认 30000，范围 1 至 300000 毫秒。

OAuth 取令牌沿用 `google-auth-library` 和 `gaxios` 自带的有限重试，不计入数据请求次数 `attempts`。当前锁定版本遇到连续无响应的断线最多重试 2 次，遇到 HTTP `1xx`、`408`、`429` 或 `5xx` 最多重试 3 次，两类共用重试计数。`400 invalid_grant` 不重试。

数据请求中，仅 `list_sites` 在收到 HTTP 响应头前断线（`ECONNRESET`、`ECONNABORTED`、`EPIPE`）时可原样重试一次，两次共用总时限。已收到响应（含正文中断）、超时或取消都不重试。其余四个工具每次调用最多发一次数据请求。不会切换资源或口径。

| 工具 | 用途 |
| --- | --- |
| `list_sites` | 显式列出可见资源；执行器不自动枚举账号。 |
| `search_analytics` | 读取整体或 Web 生成式 AI 表现，每次最多 25,000 行。 |
| `list_sitemaps` / `get_sitemap` | 分别读取地图列表、单份详情，保留原始字段。 |
| `index_inspect` | 读取指定资源下 URL 的索引检查记录，不代表实时抓取。 |

旧搜索调用不传 `scope`、`startRow` 时，仍在 `content[0].text` 中返回 Google 响应体 JSON。显式传任一项返回 `{data, meta}`，其中 `data` 是原文，`meta` 记录口径、偏移、行数与是否达到本页上限。满页不保证有下一页，空表不代表零流量。

工具失败返回 `isError: true` 和 `{error:{code,message,status?,reason?,attempts?,causeCode?}}`。Node 客户端抛出的错误也可读取 `attempts` 和 `causeCode`。`attempts` 是已发起的数据请求次数（0 至 2，不含 OAuth，不代表 Google 已收到）；`causeCode` 仅在能识别安全的底层错误码时提供。成功响应不加这些字段。

### Node 客户端示例

本地调用方可直接导入 `src/client.mjs`。以下示例仅展示一页；运行前必须已获准访问相应资源和窗口。客户端会检查工具声明和返回标记，不接受裸响应冒充 AI。

```js
import { connectGsc } from './src/client.mjs';

const client = await connectGsc();
try {
  const { meta } = await client.callTool('search_analytics', {
    siteUrl: 'sc-domain:example.invalid',
    startDate: '2026-09-01', endDate: '2026-09-07',
    type: 'web', scope: 'generativeAi', dimensions: 'date,page',
    rowLimit: 1000, startRow: 0,
  });
  console.log(meta);
} finally {
  await client.close();
}
```

整体 Web 已包含 AI。旧的 `query,page` 不能直接套用 AI 口径，AI 也没有平均排名。[Google 接口约束](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)与[本项目首版范围](docs/development-plan-and-evals.md)分开看。

## 可选执行器

以下命令在兼容的执行器目录中运行，不是本项目的服务端命令。按执行器的格式准备授权文件，先用 `node bin/sources.mjs plan /private/approved.json --json` 离线检查。确认授权后才执行下面的取数命令，它会向 Google 发出真实请求。

```sh
node bin/gsc.mjs execute /private/approved.json --mcp-root /path/to/gsc-data-mcp --private-dir /private/evidence
```

执行器要求审批文件的 `privateDir` 与参数指向同一个私有目录。目录须在 Git 与部署目录外、权限为 0700；同批次沿用同一目录，不删除历史来重置预算。执行后可用 `node bin/sources.mjs plan /private/evidence/plan.json --json` 离线核对回执。取数与验收服务的[直连对照](docs/live-comparison.md)使用不同审批文件和预算。
