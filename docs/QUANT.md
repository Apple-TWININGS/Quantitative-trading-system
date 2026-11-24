# 量化模块技术文档

面向要读代码、改策略、查接口的人。想先跑起来看 [README](../README.md)。

## 1. 目录与数据

```text
quant/            服务端模块（全部零依赖，Node 20+ ESM）
  db.mjs          node:sqlite schema、仓储函数、结构迁移
  market.mjs      东方财富客户端 + 腾讯 K 线兜底
  calendar.mjs    交易日历与交易时段
  sync.mjs        行情同步长任务
  pool.mjs        选股池（134 只 / 58 行业）与行业估值补全
  screen.mjs      多因子截面打分
  factors.mjs     因子库与截面标准化合成
  factor-eval.mjs 因子有效性检验（IC/IR/分层/单调性/换手）
  factor-service.mjs 因子检验的数据库侧面板构建
  signals.mjs     信号生成、晨报文件、收盘调度
  indicators.mjs  技术指标
  metrics.mjs     绩效指标
  strategies.mjs  策略注册表（内置 + 自定义挂载）
  custom-strategies.mjs 自定义策略的 vm 沙箱加载与校验
  risk.mjs        组合风控
  engine.mjs      回测引擎
  optimize.mjs    参数寻优（样本内/外分割 + 过拟合诊断）
  attribution.mjs 策略归因
  paper.mjs       模拟盘
  api.mjs         HTTP 路由
  tools.mjs       Agent 量化工具
charts.js         前端 canvas 图表库（window.QuantCharts）
quant.js          工作台前端控制器
quant.css         工作台样式
```

数据库文件：`<数据目录>/quant.db`（SQLite，WAL 模式）。

- 源码运行：数据目录默认就是项目根目录；
- EXE 运行：`%LOCALAPPDATA%\DeepSeek Web\`；
- 可用 `DEEPSEEK_WEB_DATA` 覆盖。

### 表结构

| 表 | 用途 | 关键字段 |
| --- | --- | --- |
| `meta` | 键值元数据 | `key`, `value` |
| `symbols` | 标的字典 | `secid`（如 `1.600519`）、`code`、`name`、`board`、`industry`、`pe`、`pb`、`market_cap`、`float_cap` |
| `bars` | 行情 | 主键 `(secid, period, adj, date)`，`open/high/low/close/volume/amount/pct/turnover` |
| `universe` | 自选池 | 主键 `(name, secid)` |
| `strategies` | 保存的策略参数组合 | `kind`, `params_json`, `universe_json` |
| `backtests` | 回测任务与指标 | `status`, `config_json`, `metrics_json` |
| `backtest_equity` | 净值曲线 | `(bt_id, date)` → `equity/bench/cash/mv` |
| `backtest_trades` | 成交明细 | `side/qty/price/amount/fee/tax/pnl` |
| `backtest_holdings` | 每日持仓 | `(bt_id, date, secid)` |
| `accounts` | 模拟盘账户 | `initial_cash`, `cash`, `strategy_json`, `config_json` |
| `paper_positions` | 当前持仓 | `qty/avail/avg_cost/last_price` |
| `paper_orders` | 委托（含被拒） | `status`, `reason`, `fill_price` |
| `paper_trades` | 成交 | `price/amount/fee/tax/pnl` |
| `paper_nav` | 净值快照 | `(account_id, ts)` |
| `paper_events` | 运行日志 | `level`, `message` |
| `signals` | 每日信号 | 主键 `(trade_date, secid, action)`，`action` 为 buy/exit/watch |
| `reports` | 晨报索引 | `kind`, `trade_date`, `path`, `summary` |

`bars.adj` 目前只写 `qfq`（前复权）。`period` 取值 `1d/60m/15m`，回测只用 `1d`。

## 2. 数据源

东方财富公开接口，无需 Key：

| 用途 | 端点 |
| --- | --- |
| 日/分钟 K 线 | `push2his.eastmoney.com/api/qt/stock/kline/get` |
| 实时快照（批量） | `push2.eastmoney.com/api/qt/ulist.np/get` |
| 全市场列表/榜单 | `push2.eastmoney.com/api/qt/clist/get` |
| 代码/名称搜索 | `searchapi.eastmoney.com/api/suggest/get` |
| **K 线备用源** | `web.ifzq.gtimg.cn/appstock/app/fqkline/get`（腾讯，仅日线） |

要点：

- K 线返回字符串数组，字段顺序是 `日期,开,收,高,低,量,额,振幅,涨跌幅,涨跌额,换手率` —— **开、收、高、低不是常见的 OHLC 顺序**；
- 快照顺带提供 `f9` 市盈率、`f23` 市净率、`f20/f21` 市值、`f100` 行业，多因子与行业风控都依赖这几个字段；
- `lmt` 参数在带 `beg/end` 时会被忽略，`market.mjs` 用"按根数估算 beg，再截尾部"的方式实现 limit；
- 请求并发限制 6，失败按指数退避重试 3 次；
- **东财限流时（HTTP 502 或连接被重置）日线自动降级到腾讯**，返回对象带 `provider: "tencent"`；腾讯不提供成交额，此时 `amount = 0`，流动性过滤会自动跳过而不是把整池过滤光；
- 快照有 3 秒进程内缓存，模拟盘轮询不会打爆接口；
- 全市场列表接口（`clist`）长期被限流，因此选股池用内置名单 + 实时快照校验的方式建立，失败时涨跌幅榜返回空并提示。

## 3. 回测引擎

`runBacktest(db, config)`，config 字段：

```js
{
  symbols: ["1.600519", "0.300750"],   // 最多 200 只
  strategy: { kind: "ma_cross", params: { fast: 5, slow: 20 } },
  from: "2021-01-01", to: "2026-11-24",   // 省略则默认近 3 年 / 最新交易日
  initialCash: 100000,
  benchSecid: "1.000300",                 // 基准
  slippage: 0.0005,
  minTradeAmount: 2000,                   // 单笔最小成交额
  rebalanceBand: 0.15,                    // 调仓阈值带
  maxPositions: 0,                        // 0 = 不限
  stopLossPct: 0,                         // 0 = 关闭
  warmupDays: 250,                        // 预热窗口：回测起点前额外加载多少个交易日
  fees: { commission, minCommission, stampDuty, transferFee },
  risk: {                                 // 可选，传了才启用组合风控
    maxWeight: 0.2, maxPositions: 8, industryCap: 0.35,
    targetVol: 0.25, volLookback: 20, corrCap: 0.85,
    maxDrawdown: 0.12, drawdownScale: 0.5,
  },
  universe: "pool",                       // 可选，仅用于回显
}
```

**预热窗口**是很关键的一处：引擎会把 `from` 之前 `warmupDays` 个交易日的数据一起读进来给指标预热，但交易仍然只发生在 `[from, to]`。没有它，均线/动量策略在回测开头几十天根本出不了信号（表现为"空仓三个月"，收益会被显著美化）。

执行顺序（每个交易日）：

1. T+1 解禁：`avail = qty`；
2. 执行上一交易日收盘生成的委托，按今日**开盘价** ± 滑点成交；
3. 涨停/跌停/停牌/T+1/现金校验，任一不满足则委托作废并记录原因；
4. 按当日收盘价估值；
5. 收盘后调用策略 `decide()` 得到目标权重；
6. 应用风控：先把止损/最大持仓数落到权重上，再走 `risk.mjs` 的六条规则（持仓数 → 单票 → 行业 → 波动率 → 相关性 → 回撤熔断）；
7. 目标权重与当前持仓的差异，在下一交易日开盘执行。

返回：`{ config, strategy, days, metrics, equity[], trades[], holdings[], final, summary, warnings, missing, risk, symbolNames }`。

`risk` 为 `{ config, counts, exposure[], avgExposure, maxExposure, avgPositions }`，`counts` 记录每类规则触发次数；`symbolNames` 是 secid → 名称，供前端展示。

`warnings` 会明确提示"一手超过初始资金""基准无数据"这类会导致空结果的问题。

## 4. 策略开发

内置策略在 `quant/strategies.mjs`，一个策略就是一个对象：

```js
{
  kind: "ma_cross",
  name: "双均线交叉",
  description: "……",
  params: [{ key: "fast", label: "快线周期", type: "number", default: 5, min: 2, max: 120 }],

  // 一次性预计算（回测开始时调用一次）
  prepare({ symbols, series, params }) {
    // series[secid] = { dates, open, high, low, close, volume, amount }
    return { [secid]: { maFast: sma(series[secid].close, params.fast) } };
  },

  // 每个交易日收盘后调用，返回目标权重
  decide(ctx, prepared, params, state) {
    const out = {};
    for (const secid of ctx.symbols) {
      const j = ctx.idx(secid);           // 当日在该标的序列里的下标，停牌为 -1
      if (j < 0) continue;
      if (prepared[secid].maFast[j] > 0) out[secid] = 1;
    }
    return out;
  }
}
```

`ctx` 提供：`date`、`symbols`、`params`、`state`（跨日可变）、`series(secid)`、`idx(secid)`、`holdingWeight(secid)`、`currentWeights()`。

约束：

- 权重之和会被归一化到 ≤ 1，剩余部分视为现金；
- `decide` 里**不要**做 O(全历史) 的循环，指标请在 `prepare` 里算完；
- 停牌日 `idx()` 返回 -1，需要用 `holdingWeight()` 延续持仓意图。

新增策略后，在 `STRATEGY_DEFS` 里注册即可，前端策略页与回测下拉会自动出现。

### 多因子策略怎么写

`factor_rank` 是现成的模板（`strategies.mjs` 末尾），核心就三步：

```js
const entries = symbols.map((secid) => ({ secid, series, i }));      // 当日截面
const momMap = crossSection({ type: "momentum", window: 60 }, entries);
const volMap = crossSection({ type: "volatility", window: 20 }, entries);
const combined = combineFactors(
  { momentum, volatility, ma_distance },                              // 与 symbols 等长的数组
  { momentum: 1, volatility: 0.5, ma_distance: 0.5 },
  { method: "zscore", minCoverage: 0.6 }
);
const picks = selectTop(combined.scores, topN);                       // 下标数组
```

`factors.mjs` 提供 `factorTypes()`（6 种因子元信息）、`factorValue()`、`crossSection()`、`winsorize()`、`zscore()`、`rankNormalize()`、`normalizeFactor()`、`combineFactors()`、`selectTop()`。

注意两点：

- 波动率因子要取负再参与合成（低波动得高分）；
- **估值因子（PE/PB）只用于实时选股**：快照只有当前值，把它塞进历史回测就是未来函数。

## 4.1 组合风控

`applyRisk()` 是纯函数，位于策略决策与委托生成之间，**只做减法**：

| 规则 | 参数 | 行为 |
| --- | --- | --- |
| 持仓数 | `maxPositions` | 按权重保留前 N，其余置 0 |
| 单票 | `maxWeight` | 逐个截断，不重新归一（主动降杠杆） |
| 行业 | `industryCap` | 该行业总权重超限时按比例压缩该行业全部持仓 |
| 波动率 | `targetVol` / `volLookback` | 用 `Σwᵢσᵢ` 作为组合波动保守估计，超目标整体缩放 |
| 相关性 | `corrCap` / `corrLookback` | 两两相关系数超限时剔除权重较低的一只，循环到没有超限对 |
| 回撤 | `maxDrawdown` / `drawdownScale` | 权益较前高回撤超限时，敞口乘 `drawdownScale` |

每次调整都会写入 `adjustments`，最终聚合为 `risk.counts`，前端在回测页顶部展示"哪条规则触发了几次"。没有触发时不会改变策略行为（有测试保证）。

## 4.2 策略归因

`computeAttribution({ equity, trades, holdings, initialCash, bench })` 返回：

- `summary`：区间收益、已实现/未实现盈亏、成本合计与占比、在场天数；
- `bySymbol`：每只标的的买卖次数、成交额、已实现盈亏、贡献占比、胜率、平均持股天数；
- `byMonth`：自然月收益与盈亏（首月用当月首日作基准）；
- `byTrade`：胜率、盈亏因子、盈亏比、平均持股、最佳/最差单笔、最大连续亏损；
- `cost`：佣金、印花税、总成本、成本占初始资金比例、笔均成本；
- `exposure`：平均/最大仓位、平均/最大持仓数、在场时间占比；
- `byRegime`：按基准涨跌把交易日分成 up/down/flat，分别统计天数、累计收益、胜率；
- `notes`：口径提醒（缺少基准、无法 FIFO 配对、敞口分母等）。

它完全离线：只读数据库里已落库的 `backtest_equity / backtest_trades / backtest_holdings`，所以对历史回测也能随时重算。

## 4.3 因子有效性检验

`factor-eval.mjs` 是纯计算库，输入面板记录 `{ date, secid, factor, forward }`：

- `evaluatePanel(panel, { minCrossSection, quantiles })` → `icSeries / summary / layered / spread / monotonicity / coverage / topTurnover`；
- `rankIC` 用秩相关，`icSummary.std` 用样本标准差；
- 分层用名次分箱（各层样本数最多差 1），空层保留，所以 `layered.length === quantiles`；
- `topTurnover` 是相邻两期头部名单的重合度，用来判断策略换手成本。

`factor-service.mjs` 负责数据库侧：按交易日与标的自建"因子值 + 未来 h 日收益"面板，再对多个 horizon 分别评估。默认用选股池，也可以传任意 secid 列表。

## 4.4 参数寻优

`optimize.mjs` 的核心不是"找最优"，而是**证明结果是否可信**：

1. `expandGrid` 展开参数笛卡尔积（每组参数取值上限 30，总数受 `maxCombos` 约束）；
2. 按 `splitDate` 把区间切成样本内/外，两组参数各跑一次回测；
3. 输出 `diagnostics`：
   - `isOosCorr`：样本内目标与样本外目标的秩相关；
   - `bestISRankOOS`：样本内冠军在样本外排行里的位置；
   - `overfitCount`：样本内为正、样本外为负的组合数；
   - `notes`：自动生成的中文结论；
4. `marginal` 给出每个参数取值下的平均样本内/外表现，用来判断参数敏感性。

寻优是后台任务（`startOptimization` 复用 `sync.mjs` 的任务注册表），前端轮询 `/jobs/:id`。

## 4.5 信号与晨报

`signals.mjs`：

- `generateSignals(db, { topN, lookback, reportsDir })` 用与回测相同的因子口径打分，产出 buy / exit / watch 三类信号；
- 退出规则：**得分为负**或**跌出候选区**（候选区 = 2×topN）；
- 信号写入 `signals` 表（同日重复生成会覆盖），同时写 Markdown 晨报 `agent-workspace/reports/signals-YYYY-MM-DD.md`；
- `startSignalScheduler` 在交易日 15:05 之后自动跑一次，服务启动 8 秒后也会检查一次。

## 5. 模拟盘

两种模式：

- **回放**（`replayAccount`）：调用回测引擎跑一段历史，把净值/成交/委托/最终持仓写入账户表，新账户立刻有曲线可看；
- **实时 tick**（`tickAccount`）：交易时段内拉实时快照，用"数据库日线 + 当日实时 K 线"构造决策上下文，算出目标权重后按当前价撮合。

调度器（`startScheduler`）默认每 30 秒跑一次，只在工作日、非盘前/收盘后阶段真正请求行情。

被拒委托也会入库，`reason` 会写明 `T+1 不可卖` / `涨停无法买入` / `现金不足`，这是模拟盘最重要的可解释性。

## 6. HTTP API

全部挂在 `/api/quant/*`，与聊天接口共用同一套鉴权（局域网口令、同源校验、JSON Content-Type 校验）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/status` | 就绪状态、交易日历、自选池、交易时段 |
| POST | `/init` | 初始化（股票列表 + 自选池行情），返回任务 id |
| GET | `/jobs`、`/jobs/:id` | 长任务进度 |
| GET | `/symbols?q=` | 本地标的搜索，找不到时返回 `remote`（东财 suggest） |
| POST | `/symbols/refresh?force=1` | 同步全市场列表 |
| GET | `/quotes?secids=` 或 `?watchlist=` | 实时快照 |
| GET | `/kline?secid=&period=&limit=` | K 线（DB 优先，缺失自动补拉） |
| GET | `/watchlist`、POST `/watchlist` | 自选池读写 |
| GET | `/coverage?secids=` | 各标的行情覆盖区间 |
| POST | `/sync` | 批量同步日线（长任务） |
| GET | `/strategies`、POST `/strategies`、DELETE `/strategies/:id` | 策略参数组合 |
| POST | `/backtest` | 运行回测并落库（支持 `universe:"pool"` 与 `risk` 对象） |
| GET | `/backtests`、`/backtests/:id`、DELETE | 历史回测 |
| GET | `/backtests/:id/attribution` | 策略归因（读已落库的净值/成交/持仓） |
| GET | `/pool` | 选股池成员、行业列表、同步时间 |
| POST | `/pool/sync` | 校验并刷新选股池（补行业与估值） |
| GET | `/pool/screen?topN=&lookback=&industry=` | 多因子截面打分排序 |
| POST | `/factor/evaluate` | 因子有效性检验（IC/IR/分层），body 里给 `factor`、`horizons` |
| GET | `/signals`、POST `/signals/run` | 读取 / 生成当日信号 |
| GET | `/report/latest` | 最近一份信号晨报（含正文） |
| POST | `/optimize` | 提交参数寻优任务，返回 job id；结果在 `/jobs/:id` 的 `result` 里 |
| GET | `/risk-rules` | 风控规则说明与默认值 |
| GET | `/strategies/custom` | 自定义策略列表、启用状态、目录 |
| POST | `/strategies/custom/enable` | 启用/停用（启用需 `ack:true`） |
| POST | `/strategies/custom/validate` | 只校验代码，不写盘 |
| POST | `/strategies/custom/save` | 校验通过后写盘并重新加载 |
| DELETE | `/strategies/custom/:file` | 删除策略文件 |
| GET | `/strategies/custom/template` | 示例源码与开发说明 |
| GET | `/market/movers?sort=&order=&size=` | 涨跌幅/成交额榜（可降级） |
| GET | `/accounts`、POST `/accounts` | 模拟盘列表 / 创建（可自动回放） |
| GET | `/accounts/:id`、DELETE | 账户详情 / 删除 |
| POST | `/accounts/:id/tick` | 立即撮合一次 |
| POST | `/accounts/:id/replay` | 重新回放 |
| POST | `/accounts/:id/status` | `running` / `paused` |
| GET | `/accounts/:id/preview` | 当前策略的目标权重（不下单） |

## 7. Agent 工具

Agent 工具循环里可用（`quant/tools.mjs`）：

| 工具 | 作用 |
| --- | --- |
| `quant_quote` | 实时行情（代码或名称，可空=自选池） |
| `quant_kline` | 日线摘要：区间涨跌、均线位置、量能 |
| `quant_backtest` | 真实规则回测，返回收益/回撤/夏普/胜率/基准 |
| `quant_screen` | 涨幅榜 / 跌幅榜 / 成交额榜 |
| `quant_screen_factors` | 多因子打分选股（动量/低波动/均线偏离） |
| `quant_explain` | 回测归因：谁贡献了收益、成本吃掉多少、哪种行情吃亏 |
| `quant_factor_eval` | 因子有效性检验（IC/IR/分层） |
| `quant_optimize` | 小规模参数寻优 + 过拟合诊断（≤12 组） |
| `quant_signals` | 当日信号与晨报路径 |
| `quant_pool` | 查看或刷新选股池 |
| `quant_watchlist` | 查看或添加自选池 |
| `quant_strategies` | 列出策略 ID 与参数名 |

工具全部只读或纯计算，不写盘、不下单，因此不进入 diff 审批流程。

## 8. 测试

```powershell
npm test
```

| 文件 | 覆盖 |
| --- | --- |
| `tests/indicators.test.mjs` | 指标数值、预热期、除零、含 null 输入 |
| `tests/metrics.test.mjs` | 年化/回撤/夏普/月度/alpha-beta 口径与边界 |
| `tests/factors.test.mjs` | 6 因子手算值、winsorize/zscore/rank、合成与 coverage |
| `tests/factor-eval.test.mjs` | IC/IR 口径、分层分箱、单调性、头部换手 |
| `tests/risk.test.mjs` | 六条风控规则各自生效、空配置不改行为、相关性去重 |
| `tests/attribution.test.mjs` | 标的/月份/行情环境/成本/FIFO 持股天数 |
| `tests/engine.test.mjs` | T+1、一字涨停、停牌、止损、整手、现金非负、错误提示 |
| `tests/factor-strategy.test.mjs` | 因子策略选中强势标的、风控后敞口与持仓数受限、归因可算 |
| `tests/optimize.test.mjs` | 网格展开、样本内外分割、诊断与后台任务 |
| `tests/signals.test.mjs` | 信号生成、持仓退出提醒、空池安全失败、晨报落盘 |
| `tests/paper.test.mjs` | 回放初始资金、字段一致性、非交易时段不下单 |
| `tests/tools.test.mjs` | 工具 schema、策略列表、自选池、日线摘要、回测工具 |

共 133 个用例，全部离线。

手动验证（会联网）：

```powershell
node tests/manual/probe-market.mjs     # 东财接口解析
node tests/manual/real-backtest.mjs    # 真实行情端到端回测
```

## 10. 自定义策略与 AI 辅助开发

### 文件格式

策略放在 `<数据目录>/agent-workspace/strategies/*.js`，内容是一个**表达式**，求值结果即策略对象；也接受 `module.exports = {...}`：

```js
({
  kind: "custom_ma_hold",                 // 必填，唯一 ID（不能与内置重名）
  name: "均线持有",
  description: "价格在均线之上就持有",
  params: [{ key: "window", label: "均线窗口", type: "number", default: 10, min: 3, max: 60, step: 1 }],
  prepare({ symbols, series, params, api }) { return {}; },   // 可选
  decide(ctx, prepared, params, state) {                       // 必填
    // 返回 { secid: weight }，权重会被引擎归一化
    return {};
  }
})
```

`ctx` 与内置策略完全一致：`date / symbols / params / state / series(secid) / idx(secid) / holdingWeight(secid) / currentWeights()`。
沙箱内可用 `api`：`sma/ema/rsi/boll/macd/atr/highest/lowest/crossOver/crossUnder/factorValue/clamp/pctChange`。

### 安全模型（重要）

- 自定义策略在 **`node:vm` 独立上下文**中求值：不注入 `require`/`process`/`fs`/`fetch`/`import`/`Buffer`/定时器；
- 初始化有 **800ms 超时**，代码上限 200KB；
- **默认关闭**。启用前必须确认风险；关闭状态下只列文件名，不执行任何代码；
- `decide` 每次调用都被 `safeDecide` 包住：抛异常、返回非法权重都只影响当天的信号，回测不崩，异常会出现在 `warnings` 里；
- **`vm` 不是硬安全边界**（Node 官方也这么讲）。它挡住的是误用和无意的 `require`，挡不住精心构造的逃逸。这个目录只应放你自己写或你信任的代码。

### 加载与生效

| 动作 | 行为 |
| --- | --- |
| 启用 | 扫描目录 → 逐文件校验（vm 求值）→ 注册进策略列表 |
| 保存 | 先校验，通过才写盘，然后重新扫描 |
| 关闭 | 清空注册表，回测下拉里不再出现自定义策略 |
| 服务重启 | 若之前已启用，启动时会自动重新加载 |

API：`GET /strategies/custom`、`POST /strategies/custom/enable`（需 `ack:true`）、`POST /strategies/custom/validate`、`POST /strategies/custom/save`、`DELETE /strategies/custom/:file`、`GET /strategies/custom/template`。

### AI 辅助开发

Agent 侧有两个工具组成闭环：

1. `quant_strategy_spec`：返回开发规范 + 可直接保存的示例源码；
2. `quant_strategy_validate`：校验代码（或 `strategies/xxx.js` 文件），并临时注册跑一次 120 日小回测，返回成交笔数/收益/回撤，结束后恢复注册表，不污染已启用的策略集。

标准流程：**Agent 用 `write_file` 写策略（走 diff 审批）→ `quant_strategy_validate` 校验 → 用户在工作台「策略」页启用 → 直接在回测页选中它**。

注意：`quant_strategy_validate` 通过只代表"代码能跑通"，不代表策略有效；有效性仍需样本外回测与因子检验。

## 11. 排错

| 现象 | 原因与处理 |
| --- | --- |
| 页面提示"数据源限流" | 东财列表接口 502，等几分钟或只使用自选池；K 线有腾讯兜底，一般不受影响 |
| 回测开头几十天没成交 | 检查 `warmupDays`（默认 250）是否够覆盖策略最长指标周期；因子策略需要 60 日以上预热 |
| K 线是老价格 / 复权突变 | 前复权会随后续分红变化，重新同步该标的即可 |
| 回测 0 笔成交 | 看 `warnings`：多半是"一手超过初始资金"或策略未触发信号 |
| 基准收益恒为 0 | 基准 `1.000300` 没同步，先同步该标的；否则行情环境归因也会全落进 flat |
| 月度热力图首月 0.00% | `metrics.monthly` 首月没有上月可比；回测页会用当月首尾权益补出真实值 |
| 模拟盘不撮合 | 只在交易日 09:30–11:30 / 13:00–15:00 生效，其余时间只刷市值 |
| `SQLite is an experimental feature` | Node 对 `node:sqlite` 的正常提示，不影响功能 |
| 端口被占用 | 设置 `PORT` 启动，或关闭已有实例 |
