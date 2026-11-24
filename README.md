# 鲸鱼量化 · A股量化交易系统

一个**本地优先、零第三方依赖**的 A 股量化交易工作台：行情、多因子选股、策略、回测、组合风控、模拟盘、归因分析、AI 投研助手，全部跑在一个 Node 进程里。

它由两部分组成，同一个服务、同一个界面：

- **量化工作台**：东方财富行情（腾讯兜底）→ 前复权 K 线 → 多因子选股 / 策略信号 → 组合风控 → 真实 A 股规则回测（T+1 / 涨跌停 / 停牌 / 佣金 / 印花税 / 滑点）→ 模拟盘实时撮合 → 策略归因拆解；
- **AI 对话与 Agent**：原来的 DeepSeek 网页端。Agent 现在能直接调用 `quant_quote` / `quant_backtest` / `quant_screen_factors` / `quant_explain` 等量化工具，用真实数据回答问题，而不是凭记忆编造价格。

![量化工作台 · 行情](screenshots/quant-market.png)

数据不出本机：行情落 SQLite（`quant.db`），策略、回测、账户都在本地。不需要 Node 之外的运行时，也不需要装数据库。

## 量化工作台是什么

| 页面 | 能做什么 |
| --- | --- |
| **行情** | 自选池实时行情、日线/60分/15分 K 线（蜡烛 + 成交量 + MA5/10/20）、全市场涨跌幅榜、按代码或名称加自选 |
| **选股** | 多因子截面打分（动量 + 低波动 + 均线偏离），134 只 / 58 行业的选股池，可一键再打分、加自选、直接回测 |
| **回测** | 8 个内置策略参数化配置，自选池或全市场池组合回测，组合风控开关，净值/回撤/月度收益三联图 + 归因面板 |
| **模拟盘** | 实时行情驱动的虚拟账户，交易时段每 30 秒撮合，T+1 与涨跌停同样生效，委托被拒会写明原因 |
| **策略** | 内置策略的参数说明与保存复用，一键拿去回测 |

![策略回测](screenshots/quant-backtest.png)

![多因子选股](screenshots/quant-screen.png)

### 组合风控与归因

回测/模拟盘都能挂一层**只做减法**的风控：

| 规则 | 作用 |
| --- | --- |
| `maxWeight` | 单票权重上限，压集中度 |
| `maxPositions` | 最大持仓数，按权重取前 N |
| `industryCap` | 单行业暴露上限，超限按行业等比例压缩 |
| `targetVol` | 目标年化波动，用 Σwᵢσᵢ 估计组合波动并整体缩放敞口 |
| `corrCap` | 高相关去重，同涨同跌的票只留一只 |
| `maxDrawdown` | 回撤熔断，跌破阈值后敞口降到设定比例 |

真实数据上的效果（134 只池、2025-01 起、同一个因子策略）：

| | 总收益 | 最大回撤 | 夏普 | 平均敞口 |
| --- | --- | --- | --- | --- |
| 无风控 | -0.37% | -35.16% | 0.16 | 100% |
| 启用风控 | **+3.81%** | **-12.56%** | **0.23** | 43.3% |

同期沪深300 为 +3.75%。风控没有提高选股能力，它做的是**把回撤从 35% 压到 12.6%，让策略活到能赚钱的时候**——这也是为什么它值得单独做一层。

**策略归因**（回测结果页自动生成）：按标的拆解已实现盈亏与贡献占比、按自然月给收益、按行情环境（基准上涨日/下跌日/震荡）统计表现、成本拆解（佣金/印花税/占比）、持仓暴露时间与进出场效率。

![模拟盘](screenshots/quant-paper.png)

### 数据与规则怎么定的

- **数据源**：东方财富公开接口（K 线、快照、榜单），无需 API Key、无需 token；
- **复权**：统一用**前复权**。最新价等于真实价，所以"一手多少钱、最低佣金 5 元、涨跌停价"都是真实口径；老数据偶有负价（累计分红超过股价），同步时按 `close > 0` 过滤；
- **交易日历**：用上证指数（`1.000001`）的日线反推，有 K 线就是交易日，不依赖第三方节假日表；
- **撮合**（刻意保守，宁可低估收益）：
  - T 日收盘出信号，T+1 日**开盘**成交，不使用当日收盘价，避免未来函数；
  - 买入按开盘价上浮滑点、卖出下浮；一字涨停买不进、一字跌停卖不出、停牌不成交；
  - T+1：当日买入当日不可卖；
  - 费用：佣金万 2.5（最低 5 元，双边）、印花税 0.05%（仅卖出）、过户费 0.001%（双边）；
  - 最小交易单位 100 股，清仓允许卖零股；
  - 调仓阈值带：偏离目标权重不足 15% 不交易，避免每天为几十块钱来回摩擦。

### 内置策略

| ID | 名称 | 思路 |
| --- | --- | --- |
| `ma_cross` | 双均线交叉 | 快线上穿慢线持有，下穿清仓 |
| `rsi_reversal` | RSI 超跌反转 | RSI 跌破超卖线买入，升破超买线卖出 |
| `boll_breakout` | 布林带突破 | 收盘破上轨追多，破中轨离场 |
| `momentum_rank` | 动量轮动 | 按回看涨幅排名，持有最强 TopN |
| `macd_trend` | MACD 趋势 | DIF > DEA 且位于零轴上方时持有 |
| `channel_breakout` | 通道突破 | 创 N 日新高买入，跌破 M 日新低卖出 |
| `factor_rank` | 多因子打分 | 动量 + 低波动 + 均线偏离截面合成，持有得分 TopN |
| `buy_hold` | 买入持有 | 等权持有，用来校验引擎口径 |

### 架构

```text
server.mjs            HTTP 服务 / 聊天 / Agent 工具循环（原有）
quant/
  db.mjs              node:sqlite schema 与仓储（行情、策略、回测、账户）
  market.mjs          东财客户端（K 线/快照/榜单/搜索）+ 腾讯兜底 + 限流重试 + 涨跌停判定
  calendar.mjs        交易日历、交易时段状态机
  sync.mjs            长任务同步（股票列表、日线），带进度与重试
  pool.mjs            选股池（134 只 / 58 行业）+ 行业与估值补全
  screen.mjs          多因子截面打分
  factors.mjs         因子库（动量/反转/波动/流动性/均线偏离/RSI）+ winsorize/zscore/rank 合成
  indicators.mjs      技术指标（SMA/EMA/RSI/MACD/ATR/BOLL/…）
  metrics.mjs         绩效指标（年化/回撤/夏普/索提诺/卡玛/月度/alpha/beta）
  strategies.mjs      策略注册表（参数声明 + prepare + decide）
  risk.mjs            组合风控（权重/持仓数/行业/波动率/相关性/回撤熔断）
  engine.mjs          回测引擎（A 股撮合规则 + 预热窗口 + 风控层）
  attribution.mjs     策略归因（标的/月份/行情环境/成本/暴露/进出场效率）
  paper.mjs           模拟盘（实时 tick + 历史回放 + 调度器）
  api.mjs             /api/quant/* 路由
  tools.mjs           Agent 量化工具（quant_quote / quant_backtest / quant_screen_factors / quant_explain / …）
charts.js             canvas 图表库（K 线/净值/回撤/热力图/柱状/迷你线）
quant.js              工作台前端控制器
quant.css             工作台样式（复用 styles.css 主题变量）
```

详细的接口、字段与扩展方式见 **[docs/QUANT.md](docs/QUANT.md)**。

### 测试

```powershell
npm test
```

101 个用例，覆盖指标数值、绩效口径、A 股撮合规则（T+1 / 涨跌停 / 停牌 / 止损 / 现金非负）、因子计算与截面合成、组合风控六条规则、归因口径、模拟盘回放与量化工具，全部用合成数据，不联网。

### 已知边界

- 只做**日线及以上**周期的策略撮合；分钟级 K 线能看，但回测引擎不按分钟撮合；
- 回测按"日收盘决策、次日开盘成交"建模，不做盘中择时与盘口撮合；
- 撮合不考虑涨停板排队、成交量冲击与分红税细项；
- **选股池是内置的 134 只大中盘样本（58 个行业），不是全市场**——东财的全市场列表接口限流严重且不稳定，多因子截面选股用这个可交易的流动性样本反而更实在；
- **估值因子（PE/PB）只用于实时选股，不进入回测**：快照只能拿到当前 PE/PB，拿它回测历史等于引入未来函数；
- 数据源有兜底：东财 K 线失败会自动切腾讯（日线）；成交额字段缺失时流动性过滤自动跳过，不会误杀整池；
- 模拟盘是**虚拟账户**，不接券商，不产生真实委托。

## 原聊天与 Agent 能力

> 这是一个本地优先的非官方界面，不是 DeepSeek 官方客户端。界面使用 DeepSeek 名称与鲸鱼标识用于展示目的。

![首页](screenshots/home-light.png)

![对话](screenshots/chat-light.png)

![Agent 执行轨迹](screenshots/agent-light.png)

![Agent 产出预览](screenshots/artifact-preview.jpg)

![上下文洞察](screenshots/context-insights.jpg)

![完全权限风险确认](screenshots/full-access.jpg)

![壁纸与玻璃面板](screenshots/wallpaper-glass.jpg)

## 功能

| 默认：对话 | 需要时：Agent |
| --- | --- |
| 流式回答、Markdown、代码高亮与复制 | 多轮工具循环，最多 15 轮 |
| 对话模型可选 Flash / Pro；支持深度思考 | 联网搜索、读取/列出/写入文件、任务计划 |
| 联网搜索与引用来源 | 写文件前 diff 审批，可拒绝 |
| 历史记录、搜索、导出、主题、移动端 | 自动 `.bak` / `.bak.1` 备份，原子写入 |
| 从 chat.deepseek.com 导入历史对话 | 导入为普通对话或 Agent 会话 |
| 上下文洞察（简化版） | Token 组成、工具调用、产出文件、上下文增长 |
| 图片附件与看图 | 上传/粘贴图片、缩略图、全屏预览、Flash 图像理解 |
| 无限壁纸、毛玻璃面板、参数调节 | 产出文件可预览 / 下载 / 打开所在文件夹 |
| 侧栏一键切换到量化工作台 | 量化工具：实时行情、日线摘要、回测、榜单、自选池 |

Agent 只在 Agent 入口创建的对话里启动，不会在普通聊天里擅自调用工具。

迭代优化：长回答的 Markdown 在 `markdown-worker.js` 中解析，不阻塞主线程；联网搜索结果带 5 分钟内存缓存；壁纸库按可视区域懒加载缩略图，启动时只加载当前壁纸原图；量化行情带 3 秒快照缓存、K 线 30 秒缓存，回测指标一次性预计算（10 年 × 300 只标的仍在秒级）。

## Windows EXE（推荐普通用户）

发布页：

**https://github.com/Apple-TWININGS/WEB-DEEPSEEK-with-Agent/releases/latest**

### 安装/使用

1. 从 Releases 下载 **`DeepSeek-Web.exe`**（约 88 MB）。
2. 放到一个你有写权限的文件夹，例如 `D:\Apps\DeepSeek-Web\`。
3. 双击运行。不需要安装 Node.js，也不需要管理员权限。
4. 程序会启动本地服务并自动打开：
   `http://127.0.0.1:4173`
5. 第一次运行会打开浏览器；如果没有自动打开，手动访问上面的地址。
6. 在页面右上角 **设置 → 模型服务** 填入 DeepSeek API Key，即可从演示模式切换到真实模型。

运行时会出现一个命令行窗口，**关闭窗口或按 Ctrl+C 就会停止本地服务**。这是正常行为，不是安装器残留。

## 手机 / 局域网访问

默认只监听 `127.0.0.1`，手机打不开。双击：

```text
start-lan.cmd
```

它会：

1. 把服务绑定到 `0.0.0.0:4173`；
2. 自动生成一个 10 位访问口令（也可以用 `ACCESS_PASSWORD` 固定）；
3. 在控制台打印手机地址、二维码和口令；
4. 在电脑上打开 `http://127.0.0.1:4173`。

手机和电脑连同一个 Wi-Fi，扫码打开地址，再输入控制台显示的口令即可。登录状态保持 7 天，重启服务后需要重新登录。

安全提醒：

- 这是局域网直连，没有云账号；只在可信 Wi-Fi 使用。
- 不要直接把 4173 端口映射到公网；外网访问请用 Tailscale/ZeroTier 或带认证的反向代理。
- `Origin: null`（file://、沙箱 iframe）和跨站 `Sec-Fetch-Site` 会直接拒绝；但同源校验不能替代访问口令。

### Windows SmartScreen

EXE 目前**没有代码签名**，Windows 可能显示“Windows 已保护你的电脑”：

```text
更多信息 → 仍要运行
```

如果你介意未签名程序，可以按下面的“从源码运行”方式使用。

### 数据目录

EXE 版本的数据不放在 EXE 旁边，而是：

```text
%LOCALAPPDATA%\DeepSeek Web\
  secrets.json          API Key
  agent-workspace\      Agent 可写工作区与产出文件
```

- 升级：关闭旧窗口，用新的 `DeepSeek-Web.exe` 覆盖旧文件即可，数据保留。
- 卸载：关闭窗口，删除 EXE；如不再需要数据，再手动删除 `%LOCALAPPDATA%\DeepSeek Web`。
- 想使用便携数据目录，可以在启动前设置：

```powershell
$env:DEEPSEEK_WEB_DATA = "D:\DeepSeekData"
.\DeepSeek-Web.exe
```

- 如果 4173 端口已被另一个实例占用，再启动 EXE 会直接打开已有页面。

### 校验下载

发布页同目录提供 `DeepSeek-Web.exe.sha256`。下载后可校验：

```powershell
Get-FileHash .\DeepSeek-Web.exe -Algorithm SHA256
```

## 从源码运行

需要 **Node.js 20+**，没有第三方运行时依赖。

```text
双击 start.cmd
```

或者：

```powershell
cd deepseek-web
node server.mjs
# 打开 http://127.0.0.1:4173
```

首次启动没有 API Key 时进入**演示模式**：回答由本地示例生成，不请求外部模型。点击右上角“演示模式”或设置图标，在“模型服务”里填入 Key 即可切换为真实模型。

Key 也可以由环境变量提供：

```powershell
$env:DEEPSEEK_API_KEY = "sk-..."
node server.mjs
```

### 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 空 | 优先生效；其次读取 `secrets.json` |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | 可指向兼容 OpenAI Chat Completions 的服务 |
| `DEEPSEEK_FLASH_MODEL` | `deepseek-flash` | Flash 对话模型 |
| `DEEPSEEK_PRO_MODEL` | `deepseek-v4-pro` | Pro 对话模型 |
| `DEEPSEEK_AGENT_MODEL` | `deepseek-v4-pro` | Agent 工具循环模型 |
| `PORT` | `4173` | 本地端口 |
| `HOST` | `127.0.0.1` | 监听地址。改成 `0.0.0.0` 前请阅读安全说明 |
| `DEEPSEEK_WEB_DATA` | 源码目录 / EXE 的 `%LOCALAPPDATA%` | 数据目录覆盖 |
| `DEEPSEEK_WEB_OPEN_BROWSER` | EXE 为 `1` | 设为 `0` 可禁止自动打开浏览器 |
| `ACCESS_PASSWORD` | 局域网自动生成 | 自定义访问口令；留空则局域网模式随机生成 |
| `SEARCH_PROVIDER` | `auto` | `auto` / `searxng` / `serper` / `tavily` / `ddg` / `bing` |
| `SEARXNG_URL` | 空 | 自建 SearXNG 地址，例如 `http://127.0.0.1:8080` |
| `SERPER_API_KEY` | 空 | serper.dev 的 Google 搜索 API Key |
| `TAVILY_API_KEY` | 空 | Tavily Search API Key |

源码模式下，页面设置中的 Key 写入：

```text
deepseek-web/secrets.json
```

EXE 模式下写入：

```text
%LOCALAPPDATA%\DeepSeek Web\secrets.json
```

服务端只向页面返回配置状态、长度和掩码，不回发明文。读取优先级为：

```text
环境变量 DEEPSEEK_API_KEY  →  secrets.json
```

## 模型与推理等级

- 聊天输入框右下角可选 **V4.1 Flash / V4 Pro**：
  - Flash：更快，支持图像理解；
  - Pro：更强，适合复杂推理，但**不支持图片输入**；
- 附件按钮可选 PNG / JPEG / WebP / GIF；也支持在输入框里直接粘贴图片；
- 图片会在浏览器内压缩到最长边 1600px，点击消息里的缩略图可全屏预览/下载；
- 图片配合 Pro 会被阻止并提示切换到 Flash；Agent 也遵循同一规则；
- 深度思考预算耗尽时只保留思考过程并明确报错，不会把思考内容伪装成最终回答；长回答的思考预算已提高到 32K。
- “深度思考”开关控制是否开启思考模式；开启后 Chat Completions 请求会带 `thinking: {type: "enabled"}`，关闭时带 `disabled`；
- Agent 也可以选 **V4.1 Flash / V4 Pro**，并单独选择推理等级：
  - 关闭 / 低 / 高 / 最高，对应 `reasoning_effort: none/low/high/max`；
  - 默认“高”；
- 这些参数通过 Chat Completions API 的 `thinking` 和 `reasoning_effort` 字段传递；
- 当前 DeepSeek API 只提供 `deepseek-flash` 和 `deepseek-v4-pro`，没有可用的 V3.2 ID；旧 `deepseek-chat` 会被服务端路由到 V4.1 Flash，`deepseek-reasoner` 也会路由到 Flash，因此不把 V3.2 做成可选项。

## 壁纸与玻璃面板

入口有两个：

- 顶部工具栏的**图片图标**；
- **设置 → 壁纸与玻璃**。

能力：

- 壁纸数量**不限**，单张最大 15 MB，支持 PNG / JPEG / WebP / GIF；
- 上传后点击缩略图切换，点击垃圾桶删除；
- 可调：壁纸浓度、模糊、明暗、缩放；
- 可调：玻璃面板模糊、不透明度；
- 可选自动轮播：30 秒 / 1 分钟 / 5 分钟；
- 一键关闭壁纸，保留所有已上传内容，下次可重新启用。

存储方式：

- 图片 Blob 存在浏览器 **IndexedDB**；
- 文件列表和参数存在 `localStorage`；
- 上传时生成小尺寸缩略图，并压缩到最长边 2560px 的 WebP/JPEG（GIF 保留原文件）；
- 设置里的缩略图按可视区域懒加载；
- 启动时只加载当前壁纸原图，切换时按需加载，不会一次性把所有大图读进内存；
- 设置里显示“已用 / 可用配额”，并在空间紧张时阻止继续添加；
- 不上传服务器。清除浏览器站点数据会同时删除壁纸。

## 上下文洞察

顶部工具栏的 **大脑图标** 打开当前对话的上下文仪表板（简化版）：

- 估算 Token 用量 / 1M 窗口占用；
- 组成：系统提示、工具定义、用户消息、助手回复、推理、附件、工具结果/来源；
- KPI：消息数、Agent 工具调用、产出文件、对话跨度；
- 逐轮上下文增长条形图；
- 显示当前模型和 Agent 推理等级。

数值按本地字符估算，不是服务端计费；系统提示和工具 schema 使用固定基线。

## 从 DeepSeek 网页导入历史对话

设置 → **DeepSeek 对话导入**：

1. 浏览器登录 `chat.deepseek.com`；
2. `F12` → **Application** → **Local Storage** → 复制 `userToken` 的值；
3. 粘贴到网页端并保存；
4. 点“获取对话目录”（最近 100 条）；
5. 每条对话可选：
   - **导入为对话**：新建普通对话并带上历史；
   - **导入为 Agent**：先选工作区，再新建 Agent 对话。

说明：

- `userToken` 只写入本机数据目录的 `deepseek-web-token.json`，不会回显，也不会发给 `chat.deepseek.com` 之外的地址；
- 使用 DeepSeek 网页端非官方内部接口，接口改版或 token 过期时可能失败；
- 只导入正文和思维链，网页搜索/工具步骤不会保留；
- 一次最多拉取 100 条对话，单条历史上限约 2M 字符；
- 这是迁移历史，不会自动同步；重复导入会生成重复对话。

## Agent 工作区与权限

**工作区**决定 Agent 能读写哪个目录，并且是**每个对话单独设置**的。

- 点击“新建 Agent 任务”时先选择工作区，再创建对话；
- 桌面版会弹出 **Windows 原生文件夹选择器**；手机或远程访问自动回退到网页目录浏览器；
- 顶部工具栏会显示当前对话的工作区标签，点击可更换；
- 新对话默认定位到应用数据目录下的 `agent-workspace/`；
- 工作区可以是已有代码库或文档目录，但 Agent 只能使用相对此目录的路径；
- 不允许选择应用数据目录或其上级目录，避免 Agent 读取 `secrets.json`；
- 每个 Agent 对话固定使用创建时选择的工作区，不会影响聊天或其他 Agent 对话。

**默认权限**：每次写文件前展示 unified diff，需要用户点击允许；修改已有文件自动保留 `.bak` / `.bak.1`。

**完全权限模式**：在 **设置 → Agent 权限** 或 Agent 工具栏的“逐次确认”按钮中开启。开启前必须勾选：

> 我已了解上述风险，并确认允许 Agent 在当前工作区自动写入文件。

开启后：

- 跳过逐次 diff 弹窗，直接写入当前工作区；
- 仍保留 `.bak` 备份，仍有文件大小/编码/JSON 校验；
- 60 分钟后自动失效；刷新页面、重启服务或切换对话也会失效；
- 只建议用于测试目录、临时目录或已有版本控制的项目。

## Agent 是怎么执行的

```text
用户任务
  ↓
系统提示 + 对话上下文 + 工具 schema
  ↓
流式模型调用（累积 tool_calls 参数）
  ↓
执行工具 ── web_search / read_file / list_files / write_file / task_plan
  ↓              │
  │              └─ write_file：生成 unified diff
  │                    ↓
  │                  SSE 推给前端，弹出确认框
  │                    ↓
  │              用户允许 → .bak 备份 → 原子写入 → 产出可下载文件
  │              用户拒绝 → 返回“未写入”给模型，继续调整
  ↓
最终回答 + 执行轨迹 + 来源 + 产出文件
```

安全边界：

- 文件工具只能访问 `agent-workspace/` 内的相对路径，拒绝 `..`、绝对路径和盘符；
- 只允许文本类扩展名；单次写入硬上限 2 MB，单文件上限 24 MB；
- 大文件支持 `read_file` 的 `offset/limit` 分块读取和 `write_file` 的 `append=true` 分块追加；
- `list_files` 默认递归三层，并支持 `path` 查看项目子目录，避免只看根目录就误判文件不存在；
- 写入后回读文件大小校验，不一致会报错，不会当作成功；
- Agent 输出上限提升到 8192 tokens，轮次预算 15 轮；多文件任务要求先用 `task_plan` 维护清单；
- `.json` 在写入前做语法检查；
- 不提供 shell 工具，不允许读取工作区外文件；
- 写文件不是模型直接完成的：服务端先发 diff，等待前端 `POST /api/agent/decision` 才执行；
- 修改已有文件时保留两代备份；写入采用临时文件 + rename；
- 工具轮次、单轮工具数量、重复调用都有上限；轮次用尽时会基于已有证据做收尾，并列出“未完成 / 需要确认”；
- 默认只绑定 `127.0.0.1`；`start-lan.cmd` 才绑定局域网，并自动启用访问口令；
- POST 请求校验同源、`Origin: null` 和 `Sec-Fetch-Site`。

## 项目结构

```text
deepseek-web/
  index.html            页面骨架、图标 sprite、设置与确认弹窗
  styles.css            主题、壁纸/玻璃、响应式布局、消息/Agent 轨迹/diff 样式
  markdown.js           无依赖 Markdown 渲染器（先转义，再格式化）
  markdown-worker.js    流式长文本的 Markdown Worker
  app.js                状态、渲染、聊天、Agent 事件、壁纸与审批流程
  server.mjs            静态服务 + DeepSeek 代理 + Agent 工具循环 + LAN 登录
  vendor/qrcode.cjs     二维码生成（qrcode-generator，MIT）
  packaging/
    sea-entry.cjs       EXE 启动入口（数据目录 + 内嵌资源）
  build-exe.cmd         双击构建 Windows EXE
  build-exe.ps1         实际构建脚本
  agent-workspace/      默认 Agent 工作区（创建 Agent 对话时选择）
  deepseek-icon.png     鲸鱼标识
  start.cmd             本机模式双击启动
  start-lan.cmd         局域网 + 访问口令 + 二维码启动
```

前端是原生 HTML/CSS/JS，没有前端构建步骤；`server.mjs` 只使用 Node 内置模块。

## 从源码打包 EXE

需要 Node.js 20+ 和 PowerShell。构建脚本会通过 `npx` 临时获取 `esbuild` 与 `postject`，不会把它们加入运行时依赖。

最简单的方式是双击：

```text
build-exe.cmd
```

或者在 PowerShell 中执行：

```powershell
cd deepseek-web
Set-ExecutionPolicy -Scope Process Bypass
.\build-exe.ps1
```

输出：

```text
dist\DeepSeek-Web.exe
dist\DeepSeek-Web.exe.sha256
```

说明：

- EXE 由一个 Node 单文件可执行程序（SEA）内嵌静态资源构建；
- 不包含 `secrets.json`，也不包含任何用户数据；
- 首次运行才在 `%LOCALAPPDATA%\DeepSeek Web` 创建数据目录；
- 生成的 EXE 未签名，Windows SmartScreen 可能提示；
- 重新构建后 SHA256 会变化。

## 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/status` | 服务状态、Key 掩码、模型配置 |
| `POST` | `/api/key` | 保存/清除本机 Key |
| `POST` | `/api/test` | 测试模型接口连通性 |
| `POST` | `/api/chat` | SSE 流式聊天，可选服务端联网搜索 |
| `POST` | `/api/agent` | SSE Agent 执行流 |
| `POST` | `/api/agent/decision` | 批准/拒绝一次文件写入 |
| `GET` | `/api/deepseek-web/status` | 是否已配置网页 `userToken` |
| `POST` | `/api/deepseek-web/token` | 保存 `userToken` |
| `GET` | `/api/deepseek-web/sessions` | 拉取 DeepSeek 网页对话目录 |
| `POST` | `/api/deepseek-web/history` | 读取一条网页对话的正文/思维链 |
| `GET` | `/api/files/<path>` | 下载 Agent 产物 |
| `POST` | `/api/reveal` | 在电脑文件管理器中定位产物 |

## 参考与设计来源

Agent 的工程约束参考了本机的 **Professional Agent** 项目：

- 流式累积 `tool_calls`，参数不完整时不执行；
- 工具轮次上限、重复调用检测、轮次用尽后的证据收尾；
- 写入前 diff 审批、两代 `.bak` 备份、原子写入；
- Key 只落到 `secrets.json`，环境变量优先，只回传掩码；
- 外部能力失败时降级，而不是让整个页面不可用。

这个网页端把上述模式收在浏览器里，同时保留聊天作为默认、低摩擦的入口。

## 已知边界

- **单用户、本地优先**。没有账号系统；不要在不可信网络上用 `HOST=0.0.0.0` 暴露它。
- 浏览器 POST 会校验同源；`Origin: null`（file://、沙箱 iframe）和跨站 `Sec-Fetch-Site` 会被拒绝，但它们**不能替代**本地服务的访问控制。
- 联网搜索默认 DDG/Bing；国内网络建议配置 SearXNG 或 Serper/Tavily，否则搜索可能不可用。
- 每个对话会保持自己的模式：从 Agent 入口进入的对话做完任务后仍是 Agent，普通对话仍是聊天；新建对话默认聊天。
- 演示模式不会发起真实搜索，也不会写磁盘。
- 联网搜索使用 DuckDuckGo HTML，失败时回退 Bing RSS；搜索结果质量取决于上游服务。
- Agent 只处理文本文件，不执行命令，不处理二进制/照片；但可以生成纯静态 SVG 矢量示意图，并在网页里直接预览。真实位图、CAD、视频仍需要外部工具。
- 产出卡片点击后默认打开预览；预览弹窗里再选择“下载文件”或“打开所在文件夹”。
- 浏览器 `localStorage` 存对话，容量有限；大量附件建议直接让 Agent 读工作区文件。
- 壁纸图片使用浏览器本地存储，清除站点数据会丢失；数量不限，但仍受浏览器存储配额限制。
- 没有实现云同步、团队协作。

## 检查

```powershell
node --check app.js
node --check markdown.js
node --check server.mjs
Invoke-RestMethod http://127.0.0.1:4173/api/status
```

更多界面截图在 [`screenshots/`](screenshots/)。
