# 量化模块技术文档

面向要读代码、改策略、查接口的人。想先跑起来看 [README](../README.md)。

## 1. 目录与数据

```text
quant/            服务端模块（全部零依赖，Node 20+ ESM）
  db.mjs          node:sqlite schema、仓储函数
  market.mjs      东方财富客户端
  calendar.mjs    交易日历与交易时段
  sync.mjs        行情同步长任务
  indicators.mjs  技术指标
  metrics.mjs     绩效指标
  strategies.mjs  策略注册表
  engine.mjs      回测引擎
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
| `symbols` | 标的字典 | `secid`（如 `1.600519`）、`code`、`name`、`board` |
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

`bars.adj` 目前只写 `qfq`（前复权）。`period` 取值 `1d/60m/15m`，回测只用 `1d`。

## 2. 数据源

东方财富公开接口，无需 Key：

| 用途 | 端点 |
| --- | --- |
| 日/分钟 K 线 | `push2his.eastmoney.com/api/qt/stock/kline/get` |
| 实时快照（批量） | `push2.eastmoney.com/api/qt/ulist.np/get` |
| 全市场列表/榜单 | `push2.eastmoney.com/api/qt/clist/get` |
| 代码/名称搜索 | `searchapi.eastmoney.com/api/suggest/get` |

要点：

- K 线返回字符串数组，字段顺序是 `日期,开,收,高,低,量,额,振幅,涨跌幅,涨跌额,换手率` —— **开、收、高、低不是常见的 OHLC 顺序**；
- `lmt` 参数在带 `beg/end` 时会被忽略，`market.mjs` 用"按根数估算 beg，再截尾部"的方式实现 limit；
- 请求并发限制 6，失败按指数退避重试 3 次；
- 快照有 3 秒进程内缓存，模拟盘轮询不会打爆接口；
- 列表接口容易被限流（HTTP 502）。降级策略：涨跌幅榜返回空并提示，自选池/搜索/K 线不受影响。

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
  fees: { commission, minCommission, stampDuty, transferFee }
}
```

执行顺序（每个交易日）：

1. T+1 解禁：`avail = qty`；
2. 执行上一交易日收盘生成的委托，按今日**开盘价** ± 滑点成交；
3. 涨停/跌停/停牌/T+1/现金校验，任一不满足则委托作废并记录原因；
4. 按当日收盘价估值；
5. 收盘后调用策略 `decide()` 得到目标权重；
6. 应用风控（止损、最大持仓数、权重归一）；
7. 目标权重与当前持仓的差异，在下一交易日开盘执行。

返回：`{ config, strategy, days, metrics, equity[], trades[], holdings[], final, summary, warnings, missing }`。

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
| POST | `/backtest` | 运行回测并落库 |
| GET | `/backtests`、`/backtests/:id`、DELETE | 历史回测 |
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
| `tests/engine.test.mjs` | T+1、一字涨停、停牌、止损、整手、现金非负、错误提示 |
| `tests/paper.test.mjs` | 回放初始资金、字段一致性、非交易时段不下单 |
| `tests/tools.test.mjs` | 工具 schema、策略列表、自选池、日线摘要、回测工具 |

手动验证（会联网）：

```powershell
node tests/manual/probe-market.mjs     # 东财接口解析
node tests/manual/real-backtest.mjs    # 真实行情端到端回测
```

## 9. 排错

| 现象 | 原因与处理 |
| --- | --- |
| 页面提示"数据源限流" | 东财列表接口 502，等几分钟或只使用自选池 |
| K 线是老价格 / 复权突变 | 前复权会随后续分红变化，重新同步该标的即可 |
| 回测 0 笔成交 | 看 `warnings`：多半是"一手超过初始资金"或策略未触发信号 |
| 模拟盘不撮合 | 只在交易日 09:30–11:30 / 13:00–15:00 生效，其余时间只刷市值 |
| `SQLite is an experimental feature` | Node 对 `node:sqlite` 的正常提示，不影响功能 |
| 端口被占用 | 设置 `PORT` 启动，或关闭已有实例 |
