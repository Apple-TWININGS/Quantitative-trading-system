# 鲸鱼量化 · A股量化交易系统

一个**本地优先、零第三方依赖**的 A 股量化工作台：选股、回测、组合风控、参数寻优、因子检验、模拟盘、归因、信号晨报，全部跑在一个 Node 进程里。

技术栈刻意保持极简：原生 HTML/CSS/JS + Canvas，服务端只用 Node 内置模块，数据落 SQLite（`node:sqlite`）。没有 npm 依赖、没有前端构建、不需要装数据库。

![行情与 K 线](screenshots/quant-market.png)

## 能做什么

| 页面 | 能力 |
| --- | --- |
| **行情** | 自选池实时行情、日线/60分/15分 K 线（蜡烛 + 成交量 + MA5/10/20）、全市场涨跌幅榜 |
| **选股** | 多因子截面打分、**因子有效性检验（IC/IR/分层）**、**今日信号与晨报**、134 只 / 58 行业选股池 |
| **回测** | 8 个内置策略、自选池或全市场池、**组合风控开关**、**参数寻优（样本内/外分割）**、净值/回撤/月度三联图 + **策略归因** |
| **模拟盘** | 实时行情驱动的虚拟账户，交易时段每 30 秒撮合，T+1 与涨跌停同样生效，被拒委托写明原因 |
| **策略** | 内置策略参数说明与保存复用，一键拿去回测 |
| **投研助手** | 保留的对话/Agent 入口，Agent 可直接调用量化工具（查行情、跑回测、选股、归因、寻优） |

![策略回测与归因](screenshots/quant-backtest.png)

![多因子选股与信号](screenshots/quant-screen.png)

## 数据与撮合规则

- **数据源**：东方财富公开接口（K 线、快照、榜单、搜索），无需 Key；**东财限流时 K 线自动降级到腾讯**；
- **复权**：统一前复权。最新价等于真实价，所以"一手多少钱、最低佣金 5 元、涨跌停价"都是真实口径；老数据偶有负价，同步时按 `close > 0` 过滤；
- **交易日历**：用上证指数日线反推，有 K 线就是交易日，不依赖第三方节假日表；
- **撮合**（刻意保守，宁可低估收益）：
  - T 日收盘出信号，T+1 日**开盘**成交，不使用当日收盘价，避免未来函数；
  - 一字涨停买不进、一字跌停卖不出、停牌不成交；
  - T+1：当日买入当日不可卖；
  - 佣金万 2.5（最低 5 元，双边）、印花税 0.05%（仅卖出）、过户费 0.001%（双边）；
  - 最小交易单位 100 股，清仓允许卖零股；
  - 调仓阈值带：偏离目标权重不足 15% 不交易，避免每天为几十块钱来回摩擦。

### 预热窗口（一个容易踩的坑）

引擎会额外加载回测起点之前 **250 个交易日**的数据给指标预热，但交易只发生在回测区间内。

没有它，均线/因子策略在开头几十天根本发不出信号，表现为"空仓躲过下跌"，收益会被显著美化——同一个因子策略，修复前显示 +17.10%，修复后是 +3.81%，差的正是那段"运气"。

## 多因子选股

### 因子库

`quant/factors.mjs` 提供 6 个价量因子，全部支持自定义窗口：

| 因子 | 含义 | 方向 |
| --- | --- | --- |
| 动量 | 过去 N 日涨幅 | 越高越好 |
| 反转 | 过去 N 日涨幅取负 | 越高越好（跌得多的反弹） |
| 波动率 | 近 N 日日收益标准差年化 | 越低越好 |
| 均线偏离 | 现价 / N 日均线 - 1 | 越高越好 |
| 流动性 | 近 N 日成交额均值（log） | 越高越好 |
| RSI | 相对强弱指标映射到 (-1,1) | 越高越好 |

截面处理：winsorize 去极值 → zscore / rank 标准化 → 按权重合成，带覆盖率门槛（数据不全的标的不参与）。现成的 `factor_rank` 策略默认是「动量 1 + 低波动 0.5 + 均线偏离 0.5」。

**估值因子（PE/PB）只用于实时选股，不进入回测**：快照只能拿到当前估值，把它塞进历史回测就是未来函数。

### 因子有效性检验

光有因子不够，得先证明它有预测能力。`quant/factor-eval.mjs` 提供：

- **IC**：每日因子值与未来收益的秩相关；
- **IR**：平均 IC / IC 波动，经验上 |IR| > 0.3 才算有信息量；
- **分层收益**：按因子值分 Q1–Q5，看最高层与最低层的收益差；
- **单调性**：分层收益与层序号的秩相关；
- **头部换手重合度**：头部名单的稳定性，换手太快会被交易成本吃掉。

实测可用性也是诚实的：在 2025–2026 的选股池上，动量因子 5/10/20 日 IR 只有 0.07/0.08/0.15，**低于门槛**——工具会直接告诉你"这个因子在当前区间基本没有预测能力"，而不是编一个好看的数。

### 选股池

东财的全市场列表接口长期限流，所以内置了一份 **134 只大中盘样本（58 个行业）**，用实时快照逐批校验代码有效性，同时把行业、PE、PB、市值补进 `symbols` 表。这比"全市场但拿不到数据"更实际；用户也可以随时往池里加自己的标的。

## 回测

```js
{
  symbols: ["1.600519", "0.300750"],   // 上限 200 只
  strategy: { kind: "factor_rank", params: { lookback: 60, topN: 8, rebalance: 10 } },
  from: "2025-01-01", to: "2026-11-24",
  initialCash: 500000,
  benchSecid: "1.000300",
  slippage: 0.0005, minTradeAmount: 2000, rebalanceBand: 0.15,
  warmupDays: 250,
  risk: { maxWeight: 0.2, maxPositions: 8, industryCap: 0.35, targetVol: 0.25, corrCap: 0.85, maxDrawdown: 0.12 },
}
```

每日执行顺序：T+1 解禁 → 执行昨日委托（今日开盘价 ± 滑点）→ 涨跌停/停牌/现金校验 → 收盘估值 → 策略决策 → 风控层 → 次日委托。

### 内置策略

| ID | 名称 | 思路 |
| --- | --- | --- |
| `factor_rank` | 多因子打分 | 截面合成打分，持有 TopN |
| `ma_cross` | 双均线交叉 | 快线上穿慢线持有，下穿清仓 |
| `rsi_reversal` | RSI 超跌反转 | 跌破超卖线买入，升破超买线卖出 |
| `boll_breakout` | 布林带突破 | 破上轨追多，破中轨离场 |
| `momentum_rank` | 动量轮动 | 按涨幅排名持有 TopN |
| `macd_trend` | MACD 趋势 | DIF > DEA 且零轴上方持有 |
| `channel_breakout` | 通道突破 | 创 N 日新高买入 |
| `buy_hold` | 买入持有 | 等权持有，用于校验引擎口径 |

## 组合风控

挂在"策略决策"与"委托生成"之间，**只做减法**（可以降杠杆，绝不放大仓位）：

| 规则 | 作用 |
| --- | --- |
| `maxWeight` | 单票权重上限 |
| `maxPositions` | 最大持仓数（按权重取前 N） |
| `industryCap` | 单行业暴露上限，超限按行业等比例压缩 |
| `targetVol` | 目标年化波动，用 Σwᵢσᵢ 估计并整体缩放敞口 |
| `corrCap` | 高相关去重，同涨同跌只留一只 |
| `maxDrawdown` | 回撤熔断，跌破阈值后敞口降到设定比例 |

实测（134 只池、2025-01 起、同一个因子策略，唯一差别是那个开关）：

| | 总收益 | 最大回撤 | 夏普 | 平均敞口 |
| --- | --- | --- | --- | --- |
| 无风控 | -0.37% | -35.16% | 0.16 | 100% |
| 启用风控 | **+3.81%** | **-12.56%** | **0.23** | 43.3% |

同期沪深300 +3.75%。风控不提高选股能力，它做的是**把回撤从 35% 压到 12.6%，让策略活到能赚钱的时候**。

## 参数寻优

只给一个"最优参数"是最容易骗人的。所以寻优强制做三件事：

1. **样本内 / 样本外分割**（默认 70/30），两段分别回测；
2. 报告**全部组合**的两段表现，不只报冠军；
3. 输出诊断：样本内外目标排序相关性、样本内冠军在样本外的排名、样本内为正但样本外为负的比例、每个参数的边际表现。

实测例子里，4 组参数**样本内全为正、样本外全为负**，诊断直接给出"整体稳健性差"——这正是大多数参数优化翻车的真实样子。

Agent 也能调用（`quant_optimize`，最多 12 组），完整寻优在工作台「回测 → 参数寻优」。

## 策略归因

`quant/attribution.mjs`，读已落库的净值/成交/持仓，随时重算：

- 按**标的**拆解已实现盈亏、贡献占比、胜率、FIFO 持股天数；
- 按**自然月**给收益与盈亏；
- 按**行情环境**（基准上涨日 / 下跌日 / 震荡）统计天数、累计收益、胜率；
- **成本拆解**：佣金、印花税、总成本占比、笔均成本；
- **持仓暴露**：平均/最大仓位、平均持仓数、在场时间；
- **进出场效率**：胜率、盈亏因子、盈亏比、最佳/最差单笔、最大连续亏损。

## 实时信号与晨报

收盘后（交易日 15:05 之后）自动生成当日信号，也可以手动触发：

- **买入候选**：因子得分靠前且为正；
- **退出提醒**：模拟盘持有、但跌出候选区或分数转负；
- **观察**：得分为负的池内标的。

信号落库，同时写成 Markdown 晨报 `agent-workspace/reports/signals-YYYY-MM-DD.md`，Agent 可以直接读取并基于它写盘前简报。

## 自定义策略与 AI 辅助开发

除了 8 个内置策略，你可以直接写自己的策略文件，也可以让 Agent 帮你写。

```js
// agent-workspace/strategies/my_ma.js
({
  kind: "custom_ma_hold",
  name: "均线持有",
  params: [{ key: "window", label: "均线窗口", type: "number", default: 10, min: 3, max: 60 }],
  decide(ctx, prepared, params) {
    const out = {};
    for (const secid of ctx.symbols) {
      const i = ctx.idx(secid);
      if (i < params.window) continue;
      const s = ctx.series(secid);
      let sum = 0;
      for (let k = i - params.window + 1; k <= i; k += 1) sum += s.close[k];
      if (s.close[i] > sum / params.window) out[secid] = 1;
    }
    const keys = Object.keys(out);
    if (!keys.length) return out;
    for (const k of keys) out[k] = 1 / keys.length;
    return out;
  }
})
```

工作台「策略 → 自定义策略」里可以启用、粘贴编辑、校验、删除。启用后自定义策略会出现在回测和模拟盘的下拉里，和内置策略完全平等。

![自定义策略](screenshots/quant-custom.png)

**安全模型**（必须知道）：

- 策略在 `node:vm` 独立上下文里执行，不提供 `require`/`process`/`fs`/`fetch`/`import`，初始化 800ms 超时，代码上限 200KB；
- **默认关闭**，启用前需要确认；关闭时只列文件名，不执行任何代码；
- `decide` 抛异常或返回非法权重只影响当天信号，回测不会崩，异常会写进结果的 warnings；
- **vm 不是硬安全边界**——它挡误用，挡不住刻意逃逸。这个目录只放你自己信任的代码。

**AI 闭环**：Agent 有 `quant_strategy_spec`（拿到规范与示例）和 `quant_strategy_validate`（校验 + 临时跑 120 日小回测）两个工具。典型用法是在对话里说：

> 帮我写一个"20 日新高突破 + 成交量放大"的策略

Agent 会先读规范，再用 `write_file` 写进 `strategies/`（走 diff 审批），然后自己校验一遍；你确认后在工作台启用即可回测。

## AI 投研助手

界面保留对话与 Agent 入口（聊天本体与 DeepSeek 网页端的完整说明见兄弟库 [WEB-DEEPSEEK-with-Agent](https://github.com/Apple-TWININGS/WEB-DEEPSEEK-with-Agent)）。这里的重点是：Agent 能直接调用量化工具，用真实数据回答，而不是凭记忆编造价格。

| 工具 | 作用 |
| --- | --- |
| `quant_quote` | 实时行情 |
| `quant_kline` | 日线摘要（区间涨跌、均线位置、量能） |
| `quant_backtest` | 真实规则回测 |
| `quant_screen_factors` | 多因子打分选股 |
| `quant_explain` | 回测归因（谁贡献、成本多少、哪种行情吃亏） |
| `quant_optimize` | 小规模参数寻优 + 过拟合诊断 |
| `quant_signals` | 当日信号与晨报 |
| `quant_pool` / `quant_watchlist` | 选股池 / 自选池管理 |
| `quant_strategies` | 可用策略与参数名 |
| `quant_strategy_spec` | 自定义策略的开发规范与示例 |
| `quant_strategy_validate` | 校验自定义策略并做 120 日快测 |

工具全部只读或纯计算，不写盘、不下单，因此不走 diff 审批。

## 架构

```text
server.mjs            HTTP 服务 / 聊天 / Agent 工具循环
quant/
  db.mjs              node:sqlite schema、仓储、结构迁移
  market.mjs          东财客户端（K 线/快照/榜单/搜索）+ 腾讯兜底 + 限流重试
  calendar.mjs        交易日历与交易时段
  sync.mjs            行情同步长任务（进度/重试）
  pool.mjs            选股池 + 行业与估值补全
  factors.mjs         因子库（6 因子 + winsorize/zscore/rank + 合成）
  factor-eval.mjs     IC / IR / 分层 / 单调性 / 换手
  factor-service.mjs  因子检验的数据库侧面板构建
  screen.mjs          多因子截面打分
  signals.mjs         信号生成、晨报、收盘调度
  indicators.mjs      技术指标
  metrics.mjs         绩效指标
  strategies.mjs      策略注册表（8 个内置策略 + 自定义策略挂载）
  custom-strategies.mjs 自定义策略的 vm 沙箱加载与校验
  risk.mjs            组合风控六条规则
  engine.mjs          回测引擎（A 股撮合 + 预热窗口 + 风控层）
  optimize.mjs        参数寻优（样本内/外分割 + 过拟合诊断）
  attribution.mjs     策略归因
  paper.mjs           模拟盘（实时 tick + 回放 + 调度）
  api.mjs             /api/quant/* 路由
  tools.mjs           Agent 量化工具
charts.js             canvas 图表库（K 线/净值/回撤/热力图/柱状/迷你线）
quant.js              工作台前端控制器
quant.css             工作台样式
```

更多接口与扩展方式见 **[docs/QUANT.md](docs/QUANT.md)**。

## 测试

```powershell
npm test
```

**133 个用例**，全部合成数据、不联网：指标数值、绩效口径、因子计算与检验、组合风控六条规则、A 股撮合（T+1/涨跌停/停牌/止损）、因子策略集成、参数寻优分割、信号生成、自定义策略沙箱与加载、归因口径、模拟盘回放、Agent 工具。

手动验证（会联网）：

```powershell
node tests/manual/probe-market.mjs     # 东财接口解析
node tests/manual/probe-pool.mjs       # 选股池代码有效性
node tests/manual/real-backtest.mjs    # 真实行情端到端回测
node tests/manual/real-factor.mjs      # 选股 → 回测 → 归因全链路
```

## 运行

### 从源码运行

需要 **Node.js 20+**，没有第三方运行时依赖。

```text
双击 start.cmd
```

或者：

```powershell
node server.mjs
# 打开 http://127.0.0.1:4173
```

首次进入「量化工作台」会提示初始化行情（交易日历 + 核心池 10 只，约 10~30 秒）。

### Windows EXE

```powershell
npm run build:exe
```

输出 `dist\DeepSeek-Web.exe`（约 88 MB）与 `.sha256`。程序会启动本地服务并自动打开 `http://127.0.0.1:4173`。

运行时会出现一个命令行窗口，**关闭窗口或按 Ctrl+C 就会停止服务**。EXE 未签名，Windows SmartScreen 可能提示「更多信息 → 仍要运行」。

### 手机 / 局域网

双击 `start-lan.cmd`：绑定 `0.0.0.0:4173`、生成 10 位访问口令、打印手机地址与二维码。手机与电脑连同一 Wi-Fi，扫码后输入口令即可（登录保持 7 天）。

- 只在可信 Wi-Fi 使用，不要直接把 4173 端口映射到公网；
- `Origin: null` 与跨站 `Sec-Fetch-Site` 会被拒绝，但同源校验不能替代访问口令。

### 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `4173` | 本地端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `DEEPSEEK_WEB_DATA` | 源码目录 / EXE 的 `%LOCALAPPDATA%` | 数据目录覆盖 |
| `ACCESS_PASSWORD` | 局域网自动生成 | 自定义访问口令 |
| `DEEPSEEK_API_KEY` | 空 | 投研助手用的模型 Key（不配则演示模式） |

### 数据目录

```text
%LOCALAPPDATA%\DeepSeek Web\
  quant.db                 行情、策略、回测、账户、信号（SQLite）
  secrets.json             模型 API Key
  agent-workspace\         Agent 工作区
    reports\               信号晨报
```

- 升级：关闭旧窗口，用新 EXE 覆盖即可，数据保留；
- 想用便携目录：`$env:DEEPSEEK_WEB_DATA = "D:\DeepSeekData"` 后再启动。

## 已知边界

- 只做**日线及以上**周期的策略撮合；分钟 K 线能看，但回测不按分钟跑；
- 回测按"收盘决策、次日开盘成交"建模，不做盘中择时与盘口撮合；
- 撮合不建模涨停排队、成交量冲击与分红税细项；
- **选股池是 134 只样本，不是全市场**；
- **估值因子只用于实时选股，不进入回测**（没有历史 PE/PB，避免未来函数）；
- 参数寻优只是网格 + 分割诊断，不是严格的统计检验，不能替代独立验证；
- 信号是模型输出，不构成投资建议；
- 模拟盘是虚拟账户，不接券商，不产生真实委托；
- 东财全市场列表接口长期限流，榜单可能空；K 线有腾讯兜底，但腾讯不提供成交额；
- 界面保留了 DeepSeek 名称与鲸鱼标识用于展示目的，非官方客户端。
