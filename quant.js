/* ============================================================
   鲸鱼量化 · 工作台前端（原生 JS，无框架）
   与聊天界面并存：body.quant-mode 时隐藏聊天主区，显示本模块。
   ============================================================ */
(function () {
  "use strict";

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function esc(v) {
    return String(v === null || v === undefined ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function pct(v, digits) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "—";
    var n = Number(v) * 100;
    return (n >= 0 ? "+" : "") + n.toFixed(digits === undefined ? 2 : digits) + "%";
  }

  function money(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return "—";
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + "亿";
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + "万";
    return n.toFixed(2);
  }

  function num(v, digits) {
    var n = Number(v);
    if (!Number.isFinite(n)) return "—";
    return n.toFixed(digits === undefined ? 2 : digits);
  }

  function signedClass(v) {
    var n = Number(v);
    if (!Number.isFinite(n) || n === 0) return "";
    return n > 0 ? "q-up" : "q-down";
  }

  var clockTimer = null;
  var pollTimer = null;

  /* ---------------- API ---------------- */

  async function api(path, options) {
    var res = await fetch("/api/quant" + path, Object.assign({
      headers: { "Content-Type": "application/json" },
    }, options || {}));
    var text = await res.text();
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!res.ok) {
      var msg = (data && data.error) || ("请求失败：" + res.status);
      throw new Error(msg);
    }
    return data;
  }

  /* ---------------- 状态 ---------------- */

  var state = {
    mounted: false,
    view: "market",
    status: null,
    ready: false,
    watchlist: { name: "核心池", lists: [], members: [] },
    quotes: [],
    selected: null,
    kline: null,
    klinePeriod: "1d",
    movers: [],
    strategies: [],
    saved: [],
    strategyKind: "ma_cross",
    strategyParams: {},
    backtest: null,
    backtests: [],
    accounts: [],
    account: null,
    accountTab: "positions",
    busy: false,
    charts: [],
    job: null,
    initError: "",
    addQuery: "",
    // 多因子选股
    screenRows: [],
    screenUniverse: 0,
    screenMeta: null,
    screenIndustry: "",
    screenLookback: 60,
    screenTopN: 20,
    screenBusy: false,
    screenSyncedAt: null,
    // 信号
    signals: null,
    signalsBusy: false,
    signalsError: "",
    // 参数寻优
    optJob: null,
    optResult: null,
    optBusy: false,
    optError: "",
    optRanges: {},
    optObjective: "sharpe",
    optSplit: 0.7,
    // 因子有效性
    factorEval: null,
    factorEvalBusy: false,
    factorEvalError: "",
    feType: "momentum",
    feWindow: 60,
    feHorizons: "5,10,20",
    // 自定义策略
    custom: null,
    customFilename: "my_strategy.js",
    customCode: "",
    customMsg: "",
    customErrors: [],
    customBusy: false,
    // 回测扩展
    btUniverse: "watchlist",
    btRiskEnabled: false,
    btRisk: null,
    riskRules: [],
    riskDefaults: null,
    pooling: false,
    attribution: null,
    attributionLoading: false,
    attributionError: "",
  };

  function setBusy(v) { state.busy = !!v; }

  function toast(message, kind) {
    var host = $("#qToast");
    if (!host) return;
    var node = document.createElement("div");
    node.className = "q-toast" + (kind ? " q-toast-" + kind : "");
    node.textContent = message;
    host.appendChild(node);
    setTimeout(function () {
      node.classList.add("q-toast-out");
      setTimeout(function () { node.remove(); }, 260);
    }, 2600);
  }

  function destroyCharts() {
    state.charts.forEach(function (c) { try { c.destroy(); } catch (e) { /* ignore */ } });
    state.charts = [];
  }

  /* ---------------- 挂载 ---------------- */

  function shellHtml() {
    return '<div class="q-shell">' +
      '<aside class="q-rail">' +
        '<div class="q-brand">' +
          '<span class="q-logo"><svg><use href="#i-whale"/></svg></span>' +
          '<span class="q-brand-copy"><strong>鲸鱼量化</strong><small>WHALE QUANT</small></span>' +
        '</div>' +
        '<nav class="q-nav">' +
          navItem("market", "行情", "i-activity") +
          navItem("screen", "选股", "i-search") +
          navItem("backtest", "回测", "i-flask") +
          navItem("paper", "模拟盘", "i-wallet") +
          navItem("strategy", "策略", "i-code") +
        '</nav>' +
        '<div class="q-rail-foot">' +
          '<div class="q-clock" id="qClock"></div>' +
          '<button class="q-back" id="qBackBtn" type="button"><svg><use href="#i-arrow-left"/></svg><span>返回对话</span></button>' +
        '</div>' +
      '</aside>' +
      '<section class="q-content">' +
        '<header class="q-topbar"><div><h1 id="qTitle">行情</h1><p class="q-subtitle" id="qSubtitle"></p></div>' +
        '<div class="q-actions" id="qActions"></div></header>' +
        '<div class="q-body" id="qBody"></div>' +
      '</section>' +
      '<div class="q-toast-host" id="qToast" aria-live="polite"></div>' +
      '</div>';
  }

  function navItem(view, label, icon) {
    return '<button class="q-nav-item" type="button" data-view="' + view + '" data-icon="' + icon + '">' +
      '<svg><use href="#' + icon + '"/></svg><span>' + label + '</span></button>';
  }

  function mount() {
    var root = $("#quantMain");
    if (!root) return false;
    if (!state.mounted) {
      root.innerHTML = shellHtml();
      bindShell();
      state.mounted = true;
    }
    return true;
  }

  function openQuant(view) {
    if (!mount()) return;
    if (view) state.view = view;
    document.body.classList.add("quant-mode");
    $("#quantMain").hidden = false;
    render();
    boot();
    if (!clockTimer) {
      clockTimer = setInterval(updateClock, 1000);
    }
    updateClock();
  }

  function closeQuant() {
    document.body.classList.remove("quant-mode");
    var root = $("#quantMain");
    if (root) root.hidden = true;
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
    destroyCharts();
  }

  function bindShell() {
    var root = $("#quantMain");
    root.addEventListener("click", function (ev) {
      var nav = ev.target.closest("[data-view]");
      if (nav) {
        state.view = nav.getAttribute("data-view");
        render();
        return;
      }
    });
    $("#qBackBtn").addEventListener("click", closeQuant);
    var entry = $("#quantEntryBtn");
    if (entry) entry.addEventListener("click", function () { openQuant(); });
  }

  function updateClock() {
    var el = $("#qClock");
    if (!el || !state.status) return;
    var c = state.status.clock || {};
    var phaseMap = {
      open: "连续竞价", auction: "集合竞价", pre: "盘前", break: "午间休市",
      lunch: "午间休市", closed: "已收盘", weekend: "周末休市",
    };
    var name = phaseMap[c.phase] || "—";
    el.innerHTML = '<span class="q-clock-dot ' + (c.isOpen ? "is-open" : "") + '"></span>' +
      '<span class="q-clock-text">' + esc(c.time || "--:--:--") + '</span>' +
      '<span class="q-clock-phase">' + esc(name) + '</span>';
  }

  /* ---------------- 引导 ---------------- */

  async function boot() {
    if (state.busy) return;
    if (state.ready) return;
    setBusy(true);
    try {
      state.status = await api("/status");
      updateClock();
      state.ready = !!state.status.ready;
      if (!state.ready) {
        render();
        return;
      }
      await Promise.all([loadStrategies(), loadWatchlist()]);
      await loadQuotes();
      render();
    } catch (err) {
      state.initError = err.message;
      render();
    } finally {
      setBusy(false);
    }
  }

  async function startInit() {
    setBusy(true);
    try {
      var res = await api("/init", { method: "POST", body: JSON.stringify({ syncBars: true }) });
      var jobId = res.barsJob || res.symbolsJob;
      state.job = null;
      if (jobId) {
        await pollJob(jobId);
      } else {
        await boot();
      }
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy(false);
      state.status = await api("/status").catch(function () { return state.status; });
      state.ready = !!(state.status && state.status.ready);
      if (state.ready) await boot();
      else render();
    }
  }

  async function pollJob(jobId) {
    var started = Date.now();
    for (;;) {
      var res = await api("/jobs/" + jobId);
      state.job = res.job;
      render();
      if (res.job.status !== "running") break;
      if (Date.now() - started > 300000) break;
      await new Promise(function (r) { setTimeout(r, 700); });
    }
    state.job = null;
    state.status = await api("/status").catch(function () { return state.status; });
    state.ready = !!(state.status && state.status.ready);
    if (state.ready) {
      if (!state.watchlist.members.length) await loadWatchlist().catch(function () {});
      await loadQuotes().catch(function () {});
    }
    render();
  }

  /* ---------------- 数据加载 ---------------- */

  async function loadStrategies() {
    var res = await api("/strategies");
    state.strategies = res.meta || [];
    state.saved = res.saved || [];
    if (!state.strategyParams[state.strategyKind]) {
      var meta = findMeta(state.strategyKind);
      var params = {};
      (meta ? meta.params : []).forEach(function (p) { params[p.key] = p.default; });
      state.strategyParams = params;
    }
  }

  function findMeta(kind) {
    for (var i = 0; i < state.strategies.length; i += 1) {
      if (state.strategies[i].kind === kind) return state.strategies[i];
    }
    return null;
  }

  async function loadWatchlist(name) {
    var q = name ? "?name=" + encodeURIComponent(name) : "";
    var res = await api("/watchlist" + q);
    state.watchlist = { name: res.active, lists: res.lists || [], members: res.members || [] };
  }

  async function loadQuotes() {
    var res = await api("/quotes?watchlist=" + encodeURIComponent(state.watchlist.name));
    state.quotes = res.quotes || [];
    if (res.clock && state.status) state.status.clock = res.clock;
    if (!state.selected && state.quotes.length) state.selected = state.quotes[0].secid;
  }

  async function loadKline(secid, period) {
    if (!secid) return;
    state.klinePeriod = period || state.klinePeriod;
    var res = await api("/kline?secid=" + encodeURIComponent(secid) + "&period=" + state.klinePeriod + "&limit=400");
    state.kline = res;
  }

  async function loadMovers() {
    var res = await api("/market/movers?size=12&sort=f3&order=1");
    state.movers = res.items || [];
    state.moversNote = res.degraded ? (res.message || "涨幅榜暂不可用") : "";
  }

  async function loadBacktests() {
    var res = await api("/backtests?limit=12");
    state.backtests = res.items || [];
  }

  async function loadAccounts() {
    var res = await api("/accounts");
    state.accounts = res.items || [];
  }

  async function loadAccount(id) {
    var res = await api("/accounts/" + encodeURIComponent(id));
    state.account = res.account;
  }

  /* ---------------- 渲染 ---------------- */

  var TITLES = {
    market: ["行情", "自选池实时行情 · 日线与指标"],
    screen: ["多因子选股", "动量 + 低波动 + 均线偏离，截面打分排序"],
    backtest: ["策略回测", "A股规则撮合：T+1 · 涨跌停 · 停牌 · 费用 · 滑点 · 组合风控"],
    paper: ["模拟盘", "实时行情驱动的虚拟账户，交易时段自动撮合"],
    strategy: ["策略库", "内置策略参数化配置，可保存复用"],
  };

  function render() {
    var root = $("#quantMain");
    if (!root || !state.mounted) return;
    destroyCharts();
    var t = TITLES[state.view] || TITLES.market;
    $("#qTitle").textContent = t[0];
    $("#qSubtitle").textContent = t[1];
    $$(".q-nav-item", root).forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-view") === state.view);
    });

    var body = $("#qBody");
    if (!state.ready) {
      body.innerHTML = initHtml();
      bindInit();
      $("#qActions").innerHTML = "";
      return;
    }
    if (state.view === "market") { body.innerHTML = marketHtml(); bindMarket(); }
    else if (state.view === "screen") { body.innerHTML = screenHtml(); bindScreen(); }
    else if (state.view === "backtest") { body.innerHTML = backtestHtml(); bindBacktest(); }
    else if (state.view === "paper") { body.innerHTML = paperHtml(); bindPaper(); }
    else { body.innerHTML = strategyHtml(); bindStrategy(); }
  }

  /* ---------------- 未初始化 ---------------- */

  function initHtml() {
    if (state.initError) {
      return '<div class="q-panel q-empty"><h2>量化模块不可用</h2><p>' + esc(state.initError) + '</p></div>';
    }
    if (state.job) {
      var p = state.job.total ? Math.round((state.job.done / state.job.total) * 100) : 5;
      return '<div class="q-panel q-init">' +
        '<h2>正在准备行情数据</h2>' +
        '<p>' + esc(state.job.message || "同步中…") + '</p>' +
        '<div class="q-progress"><i style="width:' + p + '%"></i></div>' +
        '<p class="q-muted">' + state.job.done + ' / ' + state.job.total + '　' + esc(state.job.current || "") + '</p>' +
        '</div>';
    }
    return '<div class="q-panel q-init">' +
      '<span class="q-init-icon"><svg><use href="#i-database"/></svg></span>' +
      '<h2>第一次使用，需要初始化数据</h2>' +
      '<p>会拉取上证指数 10 年日线作为交易日历，并同步核心池 10 只股票的行情。约需 10~30 秒。</p>' +
      '<button class="q-btn q-btn-primary" id="qInitBtn" type="button">开始初始化</button>' +
      '</div>';
  }

  function bindInit() {
    var btn = $("#qInitBtn");
    if (btn) btn.addEventListener("click", startInit);
  }

  /* ---------------- 行情页 ---------------- */

  function marketHtml() {
    var rows = state.quotes.map(function (q) {
      var active = q.secid === state.selected ? " is-active" : "";
      return '<tr class="q-row' + active + '" data-secid="' + esc(q.secid) + '">' +
        '<td class="q-code">' + esc(q.code) + '</td>' +
        '<td class="q-name">' + esc(q.name || "—") + '</td>' +
        '<td class="q-num">' + num(q.price) + '</td>' +
        '<td class="q-num ' + signedClass(q.pct) + '">' + pct(q.pct / 100, 2) + '</td>' +
        '<td class="q-num q-muted">' + money(q.amount) + '</td>' +
        '</tr>';
    }).join("");
    if (!rows) rows = '<tr><td colspan="5" class="q-empty-cell">还没有自选标的</td></tr>';

    var listOptions = (state.watchlist.lists || []).map(function (l) {
      return '<option value="' + esc(l.name) + '"' + (l.name === state.watchlist.name ? " selected" : "") + '>' +
        esc(l.name) + '（' + l.n + '）</option>';
    }).join("");

    var moverRows = state.movers.map(function (q) {
      return '<tr><td class="q-code">' + esc(q.code) + '</td><td class="q-name">' + esc(q.name) + '</td>' +
        '<td class="q-num">' + num(q.price) + '</td>' +
        '<td class="q-num ' + signedClass(q.pct) + '">' + pct(q.pct / 100) + '</td>' +
        '<td class="q-num q-muted">' + money(q.amount) + '</td></tr>';
    }).join("");

    return '' +
      '<div class="q-market-grid">' +
        '<section class="q-panel q-watch-panel">' +
          '<header class="q-panel-head">' +
            '<h2>自选池</h2>' +
            '<div class="q-panel-tools">' +
              '<select class="q-select q-select-sm" id="qWatchSelect">' + listOptions + '</select>' +
              '<button class="q-btn q-btn-sm" id="qRefreshQuotes" type="button" title="刷新行情"><svg><use href="#i-refresh"/></svg>刷新</button>' +
            '</div>' +
          '</header>' +
          '<div class="q-add-row">' +
            '<input class="q-input" id="qAddSymbol" placeholder="代码或名称，如 600519 / 茅台" autocomplete="off">' +
            '<button class="q-btn q-btn-sm q-btn-primary" id="qAddBtn" type="button">加入</button>' +
          '</div>' +
          '<div class="q-table-wrap"><table class="q-table q-table-hover"><thead><tr>' +
            '<th>代码</th><th>名称</th><th class="q-num">现价</th><th class="q-num">涨跌幅</th><th class="q-num">成交额</th>' +
          '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '</section>' +
          '<section class="q-panel q-chart-panel">' +
          '<header class="q-panel-head"><h2 id="qChartTitle">' + chartTitle() + '</h2>' +
            '<div class="q-panel-tools">' +
              '<div class="q-seg" id="qPeriodSeg">' +
                '<button type="button" data-period="1d" class="' + (state.klinePeriod === "1d" ? "is-active" : "") + '">日线</button>' +
                '<button type="button" data-period="60m" class="' + (state.klinePeriod === "60m" ? "is-active" : "") + '">60分</button>' +
                '<button type="button" data-period="15m" class="' + (state.klinePeriod === "15m" ? "is-active" : "") + '">15分</button>' +
              '</div>' +
              '<button class="q-btn q-btn-sm" id="qToBacktest" type="button"><svg><use href="#i-flask"/></svg>用此标的回测</button>' +
            '</div>' +
          '</header>' +
          '<div class="q-chart-box"><canvas id="qKline"></canvas></div>' +
          '<p class="q-chart-note">前复权 · 红涨绿跌 · 数据来源：东方财富</p>' +
        '</section>' +
      '</div>' +
      '<section class="q-panel">' +
        '<header class="q-panel-head"><h2>全市场涨幅榜</h2>' +
          '<div class="q-panel-tools"><button class="q-btn q-btn-sm" id="qRefreshMovers" type="button">刷新</button></div>' +
        '</header>' +
        '<div class="q-table-wrap"><table class="q-table"><thead><tr>' +
          '<th>代码</th><th>名称</th><th class="q-num">现价</th><th class="q-num">涨跌幅</th><th class="q-num">成交额</th>' +
        '</tr></thead><tbody>' + (moverRows || '<tr><td colspan="5" class="q-empty-cell">' +
          esc(state.moversNote || "加载中…") + '</td></tr>') + '</tbody></table></div>' +
      '</section>';
  }

  function chartTitle() {
    if (!state.kline) return "选择左侧标的查看 K 线";
    var info = state.kline;
    var q = quoteOf(info.secid);
    var price = q ? q.price : (info.bars.length ? info.bars[info.bars.length - 1].close : null);
    var p = q ? q.pct : null;
    return esc(info.name || info.secid) + ' <span class="q-chart-code">' + esc(info.secid.split(".")[1] || "") + '</span>' +
      (price ? ' <span class="q-chart-price ' + signedClass(p) + '">' + num(price) + '</span>' : "") +
      (p !== null && p !== undefined ? ' <span class="' + signedClass(p) + '">' + pct(p / 100) + '</span>' : "");
  }

  function quoteOf(secid) {
    for (var i = 0; i < state.quotes.length; i += 1) {
      if (state.quotes[i].secid === secid) return state.quotes[i];
    }
    return null;
  }

  function bindMarket() {
    var root = $("#quantMain");
    $$("tr.q-row", root).forEach(function (tr) {
      tr.addEventListener("click", async function () {
        state.selected = tr.getAttribute("data-secid");
        await loadKline(state.selected);
        render();
      });
    });
    var sel = $("#qWatchSelect");
    if (sel) {
      sel.addEventListener("change", async function () {
        await loadWatchlist(sel.value);
        state.selected = null;
        await loadQuotes();
        if (state.selected) await loadKline(state.selected);
        render();
      });
    }
    var refresh = $("#qRefreshQuotes");
    if (refresh) {
      refresh.addEventListener("click", async function () {
        try { await loadQuotes(); render(); toast("行情已刷新"); }
        catch (err) { toast(err.message, "error"); }
      });
    }
    var addBtn = $("#qAddBtn");
    var addInput = $("#qAddSymbol");
    if (addBtn && addInput) {
      var doAdd = async function () {
        var raw = addInput.value.trim();
        if (!raw) return;
        try {
          var found = await api("/symbols?q=" + encodeURIComponent(raw) + "&limit=5");
          var item = (found.items && found.items[0]) || (found.remote && found.remote[0]);
          if (!item) { toast("没找到 " + raw, "error"); return; }
          await api("/watchlist", { method: "POST", body: JSON.stringify({ name: state.watchlist.name, action: "add", secids: [item.secid] }) });
          await loadWatchlist();
          await loadQuotes();
          addInput.value = "";
          state.selected = item.secid;
          await loadKline(item.secid);
          render();
          toast("已加入 " + (item.name || item.code));
        } catch (err) { toast(err.message, "error"); }
      };
      addBtn.addEventListener("click", doAdd);
      addInput.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); doAdd(); } });
    }
    $$("#qPeriodSeg button", root).forEach(function (b) {
      b.addEventListener("click", async function () {
        try {
          await loadKline(state.selected, b.getAttribute("data-period"));
          render();
        } catch (err) { toast(err.message, "error"); }
      });
    });
    var toBt = $("#qToBacktest");
    if (toBt) {
      toBt.addEventListener("click", function () {
        if (!state.selected) { toast("先选一个标的", "error"); return; }
        state.backtestSymbols = [state.selected];
        state.view = "backtest";
        render();
      });
    }
    var rm = $("#qRefreshMovers");
    if (rm) rm.addEventListener("click", async function () {
      try { await loadMovers(); render(); } catch (err) { toast(err.message, "error"); }
    });

    // 图表
    var canvas = $("#qKline");
    if (canvas && window.QuantCharts && state.kline && state.kline.bars.length) {
      try {
        var bars = state.kline.bars;
        var closes = bars.map(function (b) { return b.close; });
        var ma = [
          { label: "MA5", values: sma(closes, 5) },
          { label: "MA10", values: sma(closes, 10) },
          { label: "MA20", values: sma(closes, 20) },
        ];
        state.charts.push(window.QuantCharts.candles(canvas, { bars: bars, ma: ma }));
      } catch (err) {
        toast("图表渲染失败：" + err.message, "error");
      }
    }
    if (!state.kline && state.selected) {
      loadKline(state.selected).then(render).catch(function (err) { toast(err.message, "error"); });
    }
    if (!state.movers.length) {
      loadMovers().then(render).catch(function (err) {
        state.moversNote = "涨幅榜加载失败：" + err.message;
        render();
      });
    }
  }

  /** 前端算 MA，省一次请求；数据不足处返回 null */
  function sma(values, period) {
    var out = [];
    var sum = 0;
    for (var i = 0; i < values.length; i += 1) {
      sum += values[i];
      if (i >= period) sum -= values[i - period];
      out.push(i >= period - 1 ? sum / period : null);
    }
    return out;
  }

  /* ---------------- 多因子选股页 ---------------- */

  function pctOrDash(v, digits) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "—";
    return (Number(v) >= 0 ? "+" : "") + (Number(v) * 100).toFixed(digits === undefined ? 2 : digits) + "%";
  }

  function scoreClass(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return "";
    return n > 0.5 ? "q-up" : n < -0.5 ? "q-down" : "";
  }

  function signalsHtml() {
    var s = state.signals;
    if (state.signalsBusy) {
      return '<section class="q-panel q-signal-panel"><p class="q-hint">正在生成信号…</p></section>';
    }
    var head = '<header class="q-panel-head"><h2>今日信号</h2>' +
      '<div class="q-panel-tools">' +
      '<span class="q-muted q-signal-date">' + (s && s.date ? esc(s.date) : "未生成") + '</span>' +
      '<button class="q-btn q-btn-sm q-btn-primary" id="qSignalRun" type="button">生成今日信号</button>' +
      '</div></header>';
    if (state.signalsError) {
      return '<section class="q-panel q-signal-panel">' + head + '<p class="q-hint">' + esc(state.signalsError) + '</p></section>';
    }
    if (!s || !s.date) {
      return '<section class="q-panel q-signal-panel">' + head +
        '<p class="q-hint">收盘后会自动生成（交易日 15:05 之后），也可以现在手动生成。信号会同时写成 Markdown 晨报，供 Agent 读取。</p></section>';
    }
    function list(title, items, cls, render) {
      var body = items.length
        ? items.map(render).join("")
        : '<span class="q-muted">（无）</span>';
      return '<div class="q-signal-col"><h3>' + title + '（' + items.length + '）</h3>' +
        '<div class="q-signal-list ' + cls + '">' + body + '</div></div>';
    }
    var buys = list("买入候选", s.buys, "is-buy", function (b) {
      return '<div class="q-signal-item"><strong>' + esc(b.name) + '</strong>' +
        '<span class="q-code">' + esc(b.code) + '</span>' +
        '<span class="q-signal-score">' + num(b.score, 2) + '</span>' +
        '<em>' + esc(b.industry || "") + '</em></div>';
    });
    var exits = list("退出提醒", s.exits, "is-exit", function (e) {
      return '<div class="q-signal-item"><strong>' + esc(e.name) + '</strong>' +
        '<span class="q-code">' + esc(e.code) + '</span>' +
        '<em>' + esc(e.reason || "") + '</em></div>';
    });
    var watches = list("观察", s.watches, "is-watch", function (w) {
      return '<div class="q-signal-item"><strong>' + esc(w.name) + '</strong>' +
        '<span class="q-code">' + esc(w.code) + '</span>' +
        '<span class="q-signal-score q-muted">' + num(w.score, 2) + '</span></div>';
    });
    return '<section class="q-panel q-signal-panel">' + head +
      '<div class="q-signal-grid">' + buys + exits + watches + '</div>' +
      (s.reportPath ? '<p class="q-hint">晨报：' + esc(s.reportPath) + '</p>' : "") +
      '</section>';
  }

  async function loadSignals() {
    try {
      var res = await api("/signals");
      if (res.date) state.signals = res;
    } catch (err) {
      /* 没有信号不算错误 */
    }
  }

  async function runSignals() {
    if (state.signalsBusy) return;
    state.signalsBusy = true;
    state.signalsError = "";
    render();
    try {
      var res = await api("/signals/run", { method: "POST", body: JSON.stringify({ topN: state.screenTopN, lookback: state.screenLookback }) });
      state.signals = res;
      toast("信号已生成：" + res.buys.length + " 买 / " + res.exits.length + " 退");
    } catch (err) {
      state.signalsError = err.message;
      toast(err.message, "error");
    } finally {
      state.signalsBusy = false;
      render();
    }
  }

  function screenHtml() {
    var rows = state.screenRows.map(function (r, i) {
      return '<tr class="q-row">' +
        '<td class="q-rank">' + (i + 1) + '</td>' +
        '<td class="q-name">' + esc(r.name || "—") + ' <span class="q-code">' + esc(r.code) + '</span></td>' +
        '<td class="q-muted">' + esc(r.industry || "—") + '</td>' +
        '<td class="q-num ' + scoreClass(r.score) + '"><strong>' + num(r.score, 2) + '</strong></td>' +
        '<td class="q-num ' + signedClass(r.momentum) + '">' + pctOrDash(r.momentum) + '</td>' +
        '<td class="q-num">' + pctOrDash(r.volatility) + '</td>' +
        '<td class="q-num ' + signedClass(r.maDistance) + '">' + pctOrDash(r.maDistance) + '</td>' +
        '<td class="q-num">' + num(r.close) + '</td>' +
        '<td class="q-row-actions">' +
          '<button class="q-btn q-btn-sm q-btn-ghost" data-add="' + esc(r.secid) + '" type="button">加自选</button>' +
          '<button class="q-btn q-btn-sm" data-bt="' + esc(r.secid) + '" type="button">回测</button>' +
        '</td>' +
        '</tr>';
    }).join("");

    var emptyText = state.screenBusy
      ? "正在计算…"
      : (state.screenMeta && state.screenMeta.insufficient
        ? "选股池行情还没同步，点右上角「同步池行情」"
        : "还没有打分结果，点「重新打分」");

    return signalsHtml() +
      '<section class="q-panel">' +
        '<header class="q-panel-head"><h2>多因子打分</h2>' +
          '<div class="q-panel-tools">' +
            '<input class="q-input q-input-sm" id="qScreenIndustry" placeholder="行业筛选，如 银行" value="' + esc(state.screenIndustry) + '">' +
            '<label class="q-inline-field">回看<input class="q-input q-input-sm q-input-num" id="qScreenLookback" type="number" value="' + state.screenLookback + '" min="5" max="250" step="5"></label>' +
            '<label class="q-inline-field">TopN<input class="q-input q-input-sm q-input-num" id="qScreenTopN" type="number" value="' + state.screenTopN + '" min="1" max="50" step="5"></label>' +
            '<button class="q-btn q-btn-sm" id="qScreenRun" type="button">' + (state.screenBusy ? "计算中…" : "重新打分") + '</button>' +
            '<button class="q-btn q-btn-sm q-btn-primary" id="qScreenSync" type="button"' + (state.pooling ? " disabled" : "") + '>' +
              (state.pooling ? "同步中…" : "同步池行情") + '</button>' +
          '</div>' +
        '</header>' +
        '<p class="q-hint">得分 = zscore(动量) + 0.5×zscore(低波动) + 0.5×zscore(均线偏离)，截面标准化后加权。' +
          '池内 <strong>' + (state.screenUniverse || 0) + '</strong> 只有足够行情' +
          (state.screenMeta && state.screenMeta.skipped ? '，跳过 ' + state.screenMeta.skipped + ' 只数据不足' : '') +
          (state.screenSyncedAt ? '　池更新于 ' + esc(String(state.screenSyncedAt).replace("T", " ")) : '') +
        '</p>' +
        '<div class="q-table-wrap"><table class="q-table q-table-hover"><thead><tr>' +
          '<th class="q-rank">#</th><th>名称</th><th>行业</th><th class="q-num">得分</th>' +
          '<th class="q-num">动量</th><th class="q-num">年化波动</th><th class="q-num">均线偏离</th><th class="q-num">现价</th><th></th>' +
        '</tr></thead><tbody>' +
        (rows || '<tr><td colspan="9" class="q-empty-cell">' + esc(emptyText) + '</td></tr>') +
        '</tbody></table></div>' +
      '</section>' + factorEvalHtml();
  }

  async function loadScreen() {
    state.screenBusy = true;
    render();
    try {
      var qs = "?topN=" + state.screenTopN + "&lookback=" + state.screenLookback +
        (state.screenIndustry ? "&industry=" + encodeURIComponent(state.screenIndustry) : "");
      var res = await api("/pool/screen" + qs);
      state.screenRows = res.rows || [];
      state.screenUniverse = res.universe || 0;
      state.screenMeta = res;
      state.screenSyncedAt = res.syncedAt || null;
    } catch (err) {
      toast(err.message, "error");
      state.screenRows = [];
    } finally {
      state.screenBusy = false;
      render();
    }
  }

  async function syncPoolQuotes() {
    if (state.pooling) return;
    state.pooling = true;
    render();
    try {
      var pool = await api("/pool");
      if (!pool.size) {
        var synced = await api("/pool/sync", { method: "POST", body: "{}" });
        toast("选股池已建立：" + synced.size + " 只");
      }
      var members = (await api("/pool")).members.map(function (m) { return m.secid; });
      if (!members.length) throw new Error("选股池为空");
      var job = await api("/sync", { method: "POST", body: JSON.stringify({ secids: members, years: 2 }) });
      await pollJobQuiet(job.job);
      toast("池行情已同步");
      await loadScreen();
    } catch (err) {
      toast(err.message, "error");
    } finally {
      state.pooling = false;
      render();
    }
  }

  /** 轮询任务但不整页重绘（避免打断用户操作） */
  async function pollJobQuiet(jobId) {
    for (var i = 0; i < 600; i += 1) {
      var res = await api("/jobs/" + jobId);
      if (res.job.status !== "running") return res.job;
      await new Promise(function (r) { setTimeout(r, 800); });
    }
    return null;
  }

  var FACTOR_OPTIONS = [
    ["momentum", "动量"],
    ["reversal", "反转"],
    ["volatility", "波动率"],
    ["ma_distance", "均线偏离"],
    ["liquidity", "流动性"],
    ["rsi", "RSI"],
  ];

  function factorEvalHtml() {
    var r = state.factorEval;
    var body = "";
    if (state.factorEvalBusy) {
      body = '<p class="q-hint">计算中…（134 只 × 3 个周期的截面计算）</p>';
    } else if (state.factorEvalError) {
      body = '<p class="q-hint">' + esc(state.factorEvalError) + '</p>';
    } else if (r) {
      var rows = r.results.filter(function (x) { return !x.empty; }).map(function (x) {
        var layers = (x.layered || []).map(function (l) {
          return '<span class="q-chip q-chip-soft" title="' + esc(l.label) + '">' + pct(l.meanForward, 1) + '</span>';
        }).join(" ");
        return '<tr><td class="q-num">' + x.horizon + ' 日</td>' +
          '<td class="q-num ' + signedClass(x.summary.mean) + '">' + num(x.summary.mean, 3) + '</td>' +
          '<td class="q-num">' + num(x.summary.ir, 2) + '</td>' +
          '<td class="q-num">' + pct(x.summary.positiveRate, 0) + '</td>' +
          '<td class="q-num ' + signedClass(x.spread.topMinusBottom) + '">' + pct(x.spread.topMinusBottom, 1) + '</td>' +
          '<td class="q-num">' + num(x.monotonicity, 2) + '</td>' +
          '<td class="q-num q-muted">' + (x.topTurnover === null ? "—" : pct(x.topTurnover, 0)) + '</td>' +
          '<td class="q-layer-cell">' + layers + '</td></tr>';
      }).join("");
      var notes = (r.notes || []).map(function (n) { return "<li>" + esc(n) + "</li>"; }).join("");
      body = '<div class="q-table-wrap"><table class="q-table q-table-sm"><thead><tr>' +
        '<th class="q-num">周期</th><th class="q-num">平均 IC</th><th class="q-num">IR</th><th class="q-num">正 IC 占比</th>' +
        '<th class="q-num">多空差</th><th class="q-num">单调性</th><th class="q-num">头部换手重合</th><th>分层收益 Q1→Q5</th>' +
        '</tr></thead><tbody>' + (rows || '<tr><td colspan="8" class="q-empty-cell">没有有效结果</td></tr>') + '</tbody></table></div>' +
        '<ul class="q-notes">' + notes + '</ul>' +
        '<p class="q-hint">检验区间 ' + esc(r.results[0] && r.results[0].icSeries && r.results[0].icSeries.length ? r.results[0].icSeries[0].date + " ~ " + r.results[0].icSeries[r.results[0].icSeries.length - 1].date : "") +
        '，池内 ' + (r.results[0] ? r.results[0].universe : 0) + ' 只标的。</p>';
    } else {
      body = '<p class="q-hint">用 IC / IR 和分层收益检验一个因子到底有没有预测能力。默认检验动量因子 60 日、未来 5/10/20 日收益。</p>';
    }
    return '<details class="q-risk q-optimize q-factoreval" id="qFeBox">' +
      '<summary><strong>因子有效性检验（IC / IR / 分层）</strong></summary>' +
      '<div class="q-form q-form-inline">' +
        '<label class="q-field"><span>因子</span><select class="q-input" id="qFeType">' +
          FACTOR_OPTIONS.map(function (f) {
            return '<option value="' + f[0] + '"' + (state.feType === f[0] ? " selected" : "") + '>' + f[1] + '</option>';
          }).join("") +
        '</select></label>' +
        '<label class="q-field"><span>窗口</span><input class="q-input q-input-num" id="qFeWindow" type="number" value="' + state.feWindow + '" min="5" max="250" step="5"></label>' +
        '<label class="q-field"><span>未来周期</span><input class="q-input" id="qFeHorizons" value="' + esc(state.feHorizons) + '" placeholder="5,10,20"></label>' +
        '<button class="q-btn q-btn-sm q-btn-primary" id="qFeRun" type="button"' + (state.factorEvalBusy ? " disabled" : "") + '>' +
          (state.factorEvalBusy ? "检验中…" : "开始检验") + '</button>' +
      '</div>' + body +
      '</details>';
  }

  async function runFactorEval() {
    if (state.factorEvalBusy) return;
    state.feType = $("#qFeType").value;
    state.feWindow = Number($("#qFeWindow").value) || 60;
    state.feHorizons = $("#qFeHorizons").value;
    var horizons = String(state.feHorizons).split(",")
      .map(function (v) { return Number(v.trim()); })
      .filter(function (v) { return Number.isFinite(v) && v > 0 && v <= 60; });
    state.factorEvalBusy = true;
    state.factorEvalError = "";
    render();
    try {
      var res = await api("/factor/evaluate", {
        method: "POST",
        body: JSON.stringify({
          factor: { type: state.feType, window: state.feWindow },
          horizons: horizons.length ? horizons : [5, 10, 20],
          quantiles: 5,
        }),
      });
      state.factorEval = res;
    } catch (err) {
      state.factorEvalError = err.message;
      toast(err.message, "error");
    } finally {
      state.factorEvalBusy = false;
      render();
    }
  }

  function bindScreen() {
    var run = $("#qScreenRun");
    if (run) run.addEventListener("click", function () {
      state.screenLookback = Number($("#qScreenLookback").value) || 60;
      state.screenTopN = Number($("#qScreenTopN").value) || 20;
      state.screenIndustry = $("#qScreenIndustry").value.trim();
      loadScreen();
    });
    var sync = $("#qScreenSync");
    if (sync) sync.addEventListener("click", syncPoolQuotes);
    var signalBtn = $("#qSignalRun");
    if (signalBtn) signalBtn.addEventListener("click", runSignals);
    var feBtn = $("#qFeRun");
    if (feBtn) feBtn.addEventListener("click", runFactorEval);
    $$("[data-add]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        try {
          await api("/watchlist", { method: "POST", body: JSON.stringify({ name: state.watchlist.name, action: "add", secids: [btn.getAttribute("data-add")] }) });
          toast("已加入自选池");
        } catch (err) { toast(err.message, "error"); }
      });
    });
    $$("[data-bt]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.backtestSymbols = [btn.getAttribute("data-bt")];
        state.btUniverse = "watchlist";
        state.view = "backtest";
        render();
      });
    });
    if (!state.screenRows.length && !state.screenBusy && !state.screenTried) {
      state.screenTried = true;
      loadSignals().then(function () { loadScreen(); });
    }
  }

  /* ---------------- 回测页 ---------------- */

  function paramFields(kind, params) {
    var meta = findMeta(kind);
    if (!meta) return "";
    return meta.params.map(function (p) {
      var v = params[p.key] === undefined ? p.default : params[p.key];
      return '<label class="q-field"><span>' + esc(p.label) + '</span>' +
        '<input class="q-input" type="number" data-param="' + esc(p.key) + '" value="' + esc(v) + '"' +
        (p.min !== undefined ? ' min="' + p.min + '"' : "") + (p.max !== undefined ? ' max="' + p.max + '"' : "") +
        (p.step !== undefined ? ' step="' + p.step + '"' : "") + '></label>';
    }).join("");
  }

  function strategyOptions(selected) {
    return state.strategies.map(function (s) {
      return '<option value="' + esc(s.kind) + '"' + (s.kind === selected ? " selected" : "") + '>' + esc(s.name) + '</option>';
    }).join("");
  }

  function watchSymbolsDefault() {
    if (state.backtestSymbols && state.backtestSymbols.length) return state.backtestSymbols.slice();
    return state.watchlist.members.map(function (m) { return m.secid; });
  }

  function symbolChecklist(selected) {
    var chosen = selected || watchSymbolsDefault();
    return state.watchlist.members.map(function (m) {
      var on = chosen.indexOf(m.secid) >= 0 ? " checked" : "";
      return '<label class="q-check"><input type="checkbox" value="' + esc(m.secid) + '"' + on + '><span>' +
        esc(m.name || m.secid) + ' <em>' + esc(m.secid.split(".")[1]) + '</em></span></label>';
    }).join("");
  }

  function defaultFrom() {
    var d = new Date();
    d.setFullYear(d.getFullYear() - 3);
    return d.toISOString().slice(0, 10);
  }

  function benchOptions(selected) {
    var list = [["1.000300", "沪深300"], ["1.000001", "上证指数"], ["1.000905", "中证500"]];
    return list.map(function (b) {
      return '<option value="' + b[0] + '"' + (b[0] === selected ? " selected" : "") + '>' + b[1] + '</option>';
    }).join("");
  }

  function backtestHtml() {
    var bt = state.backtest;
    var result = "";
    if (bt) {
      var m = bt.metrics;
      var cards = [
        ["总收益", pct(m.totalReturn), signedClass(m.totalReturn)],
        ["年化", pct(m.cagr), signedClass(m.cagr)],
        ["最大回撤", pct(-m.maxDrawdown), "q-down"],
        ["夏普", num(m.sharpe), ""],
        ["胜率", pct(m.winRate, 1), ""],
        ["基准", pct(m.benchmarkReturn), signedClass(m.benchmarkReturn)],
        ["超额", pct(m.excessReturn), signedClass(m.excessReturn)],
        ["成交", String(bt.trades.length) + " 笔", ""],
      ].map(function (c) {
        return '<div class="q-metric"><span>' + c[0] + '</span><strong class="' + c[2] + '">' + c[1] + '</strong></div>';
      }).join("");

      var warn = (bt.warnings || []).map(function (w) {
        return '<li>' + esc(w) + '</li>';
      }).join("");

      var tradeRows = bt.trades.slice(0, 80).map(function (t) {
        return '<tr><td>' + esc(t.date) + '</td><td class="q-code">' + esc(t.secid.split(".")[1]) + '</td>' +
          '<td class="' + (t.side === "buy" ? "q-up" : "q-down") + '">' + (t.side === "buy" ? "买入" : "卖出") + '</td>' +
          '<td class="q-num">' + t.qty + '</td><td class="q-num">' + num(t.price) + '</td>' +
          '<td class="q-num">' + money(t.amount) + '</td>' +
          '<td class="q-num ' + signedClass(t.pnl) + '">' + (t.pnl === null || t.pnl === undefined ? "—" : money(t.pnl)) + '</td>' +
          '<td class="q-muted">' + esc(t.reason || "") + '</td></tr>';
      }).join("");

      result = '' +
        '<section class="q-panel q-result">' +
          '<header class="q-panel-head"><h2>' + esc(bt.strategy.name || bt.strategy.kind) + ' · ' +
            esc(formatSymbols(bt.config.symbols, bt.symbolNames)) + '</h2>' +
            '<span class="q-muted">' + esc(bt.config.from) + ' ~ ' + esc(bt.config.to) + '　' + bt.equity.length + ' 个交易日</span>' +
          '</header>' +
          (warn ? '<ul class="q-warnings">' + warn + '</ul>' : "") +
          '<div class="q-metrics">' + cards + '</div>' +
          riskSummaryHtml(bt) +
          '<div class="q-chart-stack">' +
            '<div class="q-chart-block"><h3>净值曲线（红：策略　灰：沪深300）</h3><div class="q-chart-box q-chart-sm"><canvas id="qEquity"></canvas></div></div>' +
            '<div class="q-chart-block"><h3>回撤</h3><div class="q-chart-box q-chart-xs"><canvas id="qDrawdown"></canvas></div></div>' +
            '<div class="q-chart-block"><h3>月度收益</h3><div class="q-chart-box q-chart-sm"><canvas id="qMonthly"></canvas></div></div>' +
          '</div>' +
          attributionHtml() +
          '<details class="q-details"><summary>成交明细（' + bt.trades.length + ' 笔）</summary>' +
            '<div class="q-table-wrap"><table class="q-table q-table-sm"><thead><tr>' +
            '<th>日期</th><th>代码</th><th>方向</th><th class="q-num">数量</th><th class="q-num">价格</th>' +
            '<th class="q-num">金额</th><th class="q-num">盈亏</th><th>原因</th>' +
            '</tr></thead><tbody>' + (tradeRows || '<tr><td colspan="8" class="q-empty-cell">没有成交</td></tr>') + '</tbody></table></div>' +
          '</details>' +
        '</section>';
    }

    var history = state.backtests.map(function (item) {
      return '<tr data-bt="' + esc(item.id) + '" class="q-row"><td>' + esc((item.createdAt || "").replace("T", " ")) + '</td>' +
        '<td>' + esc(item.strategy.name || item.strategy.kind || "—") + '</td>' +
        '<td class="q-num ' + signedClass(item.metrics.totalReturn) + '">' + pct(item.metrics.totalReturn) + '</td>' +
        '<td class="q-num">' + pct(-(item.metrics.maxDrawdown || 0)) + '</td>' +
        '<td class="q-num">' + num(item.metrics.sharpe) + '</td>' +
        '<td class="q-muted">' + (item.status === "done" ? "完成" : item.status) + '</td></tr>';
    }).join("");

    return '' +
      '<div class="q-bt-grid">' +
        '<section class="q-panel q-bt-form">' +
          '<header class="q-panel-head"><h2>回测配置</h2></header>' +
          '<div class="q-form">' +
            '<label class="q-field"><span>策略</span><select class="q-input" id="qBtStrategy">' +
              strategyOptions(state.strategyKind) + '</select></label>' +
            '<div class="q-params" id="qBtParams">' + paramFields(state.strategyKind, state.strategyParams) + '</div>' +
            '<div class="q-field"><span>标的范围</span>' +
              '<div class="q-seg q-seg-wide" id="qBtUniverse">' +
                '<button type="button" data-universe="watchlist" class="' + (state.btUniverse === "watchlist" ? "is-active" : "") + '">自选池（' + state.watchlist.members.length + '）</button>' +
                '<button type="button" data-universe="pool" class="' + (state.btUniverse === "pool" ? "is-active" : "") + '">全市场池（' + ((state.status && state.status.pool && state.status.pool.size) || 0) + '）</button>' +
              '</div>' +
            '</div>' +
            (state.btUniverse === "pool"
              ? '<p class="q-hint">使用内置选股池的全部标的（约 130 只，覆盖 58 个行业）。首次回测会自动补齐行情，可能需要几十秒。</p>'
              : '<div class="q-field"><span>标的</span><div class="q-checks" id="qBtSymbols">' + symbolChecklist() + '</div></div>') +
            '<div class="q-form-row">' +
              '<label class="q-field"><span>开始</span><input class="q-input" type="date" id="qBtFrom" value="' + esc(state.btFrom || defaultFrom()) + '"></label>' +
              '<label class="q-field"><span>结束</span><input class="q-input" type="date" id="qBtTo" value="' + esc(state.btTo || "") + '"></label>' +
            '</div>' +
            '<div class="q-form-row">' +
              '<label class="q-field"><span>初始资金</span><input class="q-input" type="number" id="qBtCash" value="' + esc(state.btCash || 100000) + '" step="10000"></label>' +
              '<label class="q-field"><span>最大持仓数</span><input class="q-input" type="number" id="qBtMaxPos" value="' + esc(state.btMaxPos || 0) + '" min="0"></label>' +
            '</div>' +
            '<div class="q-form-row">' +
              '<label class="q-field"><span>止损（0=关）</span><input class="q-input" type="number" id="qBtStop" value="' + esc(state.btStop || 0) + '" min="0" max="0.5" step="0.01"></label>' +
              '<label class="q-field"><span>滑点（0.0005=5bp）</span><input class="q-input" type="number" id="qBtSlip" value="' + esc(state.btSlip === undefined ? 0.0005 : state.btSlip) + '" min="0" step="0.0001"></label>' +
            '</div>' +
            '<div class="q-form-row">' +
              '<label class="q-field"><span>调仓阈值带</span><input class="q-input" type="number" id="qBtBand" value="' + esc(state.btBand === undefined ? 0.15 : state.btBand) + '" min="0" max="1" step="0.05"></label>' +
              '<label class="q-field"><span>基准</span><select class="q-input" id="qBtBench">' +
                benchOptions(state.btBench) +
              '</select></label>' +
            '</div>' +
            '<details class="q-risk" ' + (state.btRiskEnabled ? "open" : "") + '>' +
              '<summary><label class="q-check q-check-inline"><input type="checkbox" id="qRiskEnable"' + (state.btRiskEnabled ? " checked" : "") + '><span>启用组合风控</span></label></summary>' +
              '<div class="q-params q-params-3" id="qRiskParams">' + riskFieldsHtml() + '</div>' +
              '<p class="q-hint">风控只做减法：压单票/行业集中度、降杠杆，不会放大仓位。回撤熔断触发后敞口降到设定比例。</p>' +
            '</details>' +
            optimizeHtml() +
            '<button class="q-btn q-btn-primary q-btn-block" id="qBtRun" type="button"' + (state.busy ? " disabled" : "") + '>' +
              '<svg><use href="#i-play"/></svg>' + (state.busy ? "回测中…" : "运行回测") + '</button>' +
            '<p class="q-hint">收盘出信号、次日开盘成交；佣金万 2.5（最低 5 元）、印花税 0.05%、过户费 0.001%。</p>' +
          '</div>' +
        '</section>' +
        '<div class="q-bt-result">' + (result || '<section class="q-panel q-empty-block"><h2>还没有回测结果</h2><p>选择策略与标的后点击「运行回测」。</p></section>') + '</div>' +
      '</div>' +
      '<section class="q-panel">' +
        '<header class="q-panel-head"><h2>历史回测</h2></header>' +
        '<div class="q-table-wrap"><table class="q-table"><thead><tr>' +
          '<th>时间</th><th>策略</th><th class="q-num">总收益</th><th class="q-num">最大回撤</th><th class="q-num">夏普</th><th>状态</th>' +
        '</tr></thead><tbody>' + (history || '<tr><td colspan="6" class="q-empty-cell">暂无记录</td></tr>') + '</tbody></table></div>' +
      '</section>';
  }

  function formatSymbols(list, names) {
    if (!list) return "";
    var map = names || {};
    var labels = list.map(function (secid) {
      if (map[secid]) return map[secid];
      var info = state.watchlist.members.filter(function (m) { return m.secid === secid; })[0];
      return (info && info.name) ? info.name : secid.split(".")[1];
    });
    return labels.slice(0, 4).join("、") + (labels.length > 4 ? " 等 " + labels.length + " 只" : "");
  }

  /** 把历史回测的结果同步回表单，避免"结果是一套参数、表单是另一套"的割裂感 */
  function syncFormFromBacktest(bt) {
    if (!bt || !bt.config || !bt.config.strategy) return;
    var cfg = bt.config;
    var kind = cfg.strategy.kind;
    if (findMeta(kind)) {
      state.strategyKind = kind;
      state.strategyParams = Object.assign({}, cfg.strategy.params || {});
    }
    if (Array.isArray(cfg.symbols) && cfg.symbols.length) {
      state.backtestSymbols = cfg.symbols.slice();
    }
    if (cfg.from) state.btFrom = cfg.from;
    if (cfg.to) state.btTo = cfg.to;
    if (cfg.initialCash) state.btCash = cfg.initialCash;
    if (cfg.maxPositions !== undefined) state.btMaxPos = cfg.maxPositions;
    if (cfg.stopLossPct !== undefined) state.btStop = cfg.stopLossPct;
    if (cfg.slippage !== undefined) state.btSlip = cfg.slippage;
    if (cfg.rebalanceBand !== undefined) state.btBand = cfg.rebalanceBand;
    if (cfg.benchSecid) state.btBench = cfg.benchSecid;
    if (cfg.universe === "pool") state.btUniverse = "pool";
    if (cfg.risk && typeof cfg.risk === "object") {
      state.btRiskEnabled = true;
      state.btRisk = Object.assign({}, cfg.risk);
    }
  }

  var RISK_FIELDS = [
    { key: "maxWeight", label: "单票上限", def: 0.2, step: 0.05, min: 0.01, max: 1 },
    { key: "maxPositions", label: "最大持仓数", def: 10, step: 1, min: 1, max: 30 },
    { key: "industryCap", label: "单行业上限", def: 0.4, step: 0.05, min: 0.05, max: 1 },
    { key: "targetVol", label: "目标波动(0=关)", def: 0, step: 0.05, min: 0, max: 1 },
    { key: "corrCap", label: "相关性上限(0=关)", def: 0, step: 0.05, min: 0, max: 1 },
    { key: "maxDrawdown", label: "回撤熔断(0=关)", def: 0, step: 0.05, min: 0, max: 1 },
  ];

  function riskFieldsHtml() {
    var cfg = state.btRisk || {};
    return RISK_FIELDS.map(function (f) {
      var v = cfg[f.key] === undefined ? f.def : cfg[f.key];
      return '<label class="q-field"><span>' + esc(f.label) + '</span>' +
        '<input class="q-input" type="number" data-risk="' + f.key + '" value="' + esc(v) + '"' +
        ' min="' + f.min + '" max="' + f.max + '" step="' + f.step + '"></label>';
    }).join("");
  }

  function readRiskFromForm() {
    if (!$("#qRiskEnable") || !$("#qRiskEnable").checked) return null;
    var risk = { volLookback: 20, drawdownScale: 0.5 };
    $$("#qRiskParams input[data-risk]").forEach(function (i) {
      var v = Number(i.value);
      if (Number.isFinite(v)) risk[i.getAttribute("data-risk")] = v;
    });
    if (!(risk.maxPositions > 0)) risk.maxPositions = 10;
    return risk;
  }

  var RISK_LABELS = {
    maxPositions: "持仓数超限",
    maxWeight: "单票超限",
    industryCap: "行业超限",
    targetVol: "波动率缩放",
    corrCap: "高相关剔除",
    drawdownBreaker: "回撤熔断",
  };

  function riskSummaryHtml(bt) {
    if (!bt.risk) return "";
    var counts = bt.risk.counts || {};
    var chips = Object.keys(counts).filter(function (k) { return counts[k] > 0; })
      .map(function (k) { return '<span class="q-chip">' + esc(RISK_LABELS[k] || k) + ' ×' + counts[k] + '</span>'; })
      .join("");
    return '<div class="q-risk-summary">' +
      '<div class="q-risk-head"><strong>组合风控已启用</strong>' +
      '<span class="q-muted">平均敞口 ' + pct(bt.risk.avgExposure, 1) + ' · 最大敞口 ' + pct(bt.risk.maxExposure, 1) +
      ' · 平均持仓 ' + num(bt.risk.avgPositions, 1) + ' 只</span></div>' +
      (chips ? '<div class="q-risk-chips">' + chips + '</div>' : '<p class="q-hint">本区间风控未触发调整。</p>') +
      '</div>';
  }

  function attributionHtml() {
    var a = state.attribution;
    if (state.attributionLoading) {
      return '<div class="q-panel q-attr-cta"><strong>归因计算中…</strong></div>';
    }
    if (state.attributionError) {
      return '<div class="q-panel q-attr-cta"><strong>归因失败</strong><p class="q-hint">' + esc(state.attributionError) + '</p></div>';
    }
    if (!a) {
      return '<div class="q-panel q-attr-cta"><div><strong>策略归因</strong>' +
        '<p class="q-hint">拆解收益来源：哪些标的贡献、成本吃掉多少、不同行情环境表现如何。</p></div>' +
        '<button class="q-btn q-btn-primary" id="qAttrRun" type="button">运行归因</button></div>';
    }
    var s = a.summary || {};
    var cards = [
      ["已实现盈亏", money(s.realizedPnl), signedClass(s.realizedPnl)],
      ["成本占比", pct(s.costRatio), "q-down"],
      ["平均仓位", pct((a.exposure || {}).avgWeight), ""],
      ["平均持股", num((a.byTrade || {}).avgHoldDays, 1) + " 天", ""],
    ].map(function (c) {
      return '<div class="q-metric"><span>' + c[0] + '</span><strong class="' + c[2] + '">' + c[1] + '</strong></div>';
    }).join("");

    var maxAbs = (a.bySymbol || []).reduce(function (m, x) { return Math.max(m, Math.abs(x.realizedPnl)); }, 0) || 1;
    var symRows = (a.bySymbol || []).slice(0, 10).map(function (x) {
      var w = Math.max(2, Math.round((Math.abs(x.realizedPnl) / maxAbs) * 100));
      return '<tr><td class="q-code">' + esc(x.secid.split(".")[1]) + '</td>' +
        '<td class="q-num ' + signedClass(x.realizedPnl) + '">' + money(x.realizedPnl) + '</td>' +
        '<td class="q-num q-muted">' + pct(x.share) + '</td>' +
        '<td class="q-num q-muted">' + pct(x.winRate, 0) + '</td>' +
        '<td class="q-num q-muted">' + num(x.avgHoldDays, 0) + ' 天</td>' +
        '<td class="q-bar-cell"><i class="q-bar ' + (x.realizedPnl >= 0 ? "q-bar-up" : "q-bar-down") + '" style="width:' + w + '%"></i></td></tr>';
    }).join("");

    function regimeRow(label, r) {
      if (!r) return "";
      return '<tr><td>' + label + '</td><td class="q-num">' + (r.days || 0) + '</td>' +
        '<td class="q-num ' + signedClass(r.ret) + '">' + pct(r.ret) + '</td>' +
        '<td class="q-num q-muted">' + pct(r.winRate, 0) + '</td></tr>';
    }
    var months = (a.byMonth || []).slice().sort(function (x, y) { return y.ret - x.ret; });
    var best = months[0];
    var worst = months[months.length - 1];
    var notes = (a.notes || []).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join("");

    return '<section class="q-panel q-attr">' +
      '<header class="q-panel-head"><h2>策略归因</h2><span class="q-muted">' +
        (best ? '最佳 ' + esc(best.month) + ' ' + pct(best.ret) + '　最差 ' + esc(worst.month) + ' ' + pct(worst.ret) : '') +
      '</span></header>' +
      '<div class="q-metrics">' + cards + '</div>' +
      '<div class="q-two-col">' +
        '<div class="q-chart-block"><h3>标的贡献 Top 10</h3>' +
          '<div class="q-table-wrap"><table class="q-table q-table-sm"><thead><tr>' +
          '<th>代码</th><th class="q-num">已实现盈亏</th><th class="q-num">贡献占比</th><th class="q-num">胜率</th><th class="q-num">持股</th><th></th>' +
          '</tr></thead><tbody>' + (symRows || '<tr><td colspan="6" class="q-empty-cell">没有平仓交易</td></tr>') + '</tbody></table></div>' +
        '</div>' +
        '<div class="q-chart-block"><h3>行情环境</h3>' +
          '<div class="q-table-wrap"><table class="q-table q-table-sm"><thead><tr>' +
          '<th>环境</th><th class="q-num">天数</th><th class="q-num">累计收益</th><th class="q-num">胜率</th>' +
          '</tr></thead><tbody>' +
          regimeRow("上涨日", a.byRegime && a.byRegime.up) +
          regimeRow("下跌日", a.byRegime && a.byRegime.down) +
          regimeRow("震荡/缺失", a.byRegime && a.byRegime.flat) +
          '</tbody></table></div>' +
          '<p class="q-hint">在场时间 ' + pct((a.exposure || {}).timeInMarket) + '，平均持仓 ' +
            num((a.exposure || {}).avgPositions, 1) + ' 只，成本合计 ' +
            money(((a.cost || {}).total) || 0) + ' 元。</p>' +
        '</div>' +
      '</div>' +
      (notes ? '<ul class="q-notes">' + notes + '</ul>' : "") +
      '</section>';
  }

  async function loadAttribution(id) {
    if (!id) {
      state.attributionError = "这条回测还没有持久化记录，无法归因。";
      render();
      return;
    }
    state.attributionLoading = true;
    state.attributionError = "";
    render();
    try {
      var res = await api("/backtests/" + encodeURIComponent(id) + "/attribution");
      state.attribution = res.attribution;
    } catch (err) {
      state.attributionError = err.message;
    } finally {
      state.attributionLoading = false;
      render();
    }
  }

  var OPT_OBJECTIVES = [
    ["sharpe", "夏普"],
    ["calmar", "卡玛"],
    ["totalReturn", "总收益"],
    ["excessReturn", "超额收益"],
  ];

  function optRangeFields() {
    var meta = findMeta(state.strategyKind);
    if (!meta) return "";
    var numeric = meta.params.filter(function (p) { return p.type === "number"; });
    if (!numeric.length) return '<p class="q-hint">该策略没有数值参数，无法寻优。</p>';
    return numeric.map(function (p) {
      var d = Number(p.default);
      var step = Number(p.step) || 1;
      var lo = p.min === undefined ? d - step : p.min;
      var hi = p.max === undefined ? d + step : p.max;
      var suggest = [Math.max(lo, d - step), d, Math.min(hi, d + step)]
        .filter(function (v, i, arr) { return arr.indexOf(v) === i; });
      var saved = state.optRanges[p.key];
      var value = saved !== undefined ? saved : suggest.join(",");
      return '<label class="q-field"><span>' + esc(p.label) + '</span>' +
        '<input class="q-input" data-opt="' + esc(p.key) + '" value="' + esc(value) + '" placeholder="' + esc(suggest.join(",")) + '"></label>';
    }).join("");
  }

  function countCombos() {
    var total = 1;
    $$("#qOptRanges input[data-opt]").forEach(function (i) {
      var n = String(i.value).split(",").filter(function (v) { return Number.isFinite(Number(v.trim())) && v.trim() !== ""; }).length;
      total *= Math.max(1, n);
    });
    return total;
  }

  function optimizeHtml() {
    var r = state.optResult;
    var resultHtml = "";
    if (state.optBusy) {
      resultHtml = '<p class="q-hint">寻优中…（每多一组参数，时间近似线性增加）</p>';
    } else if (state.optError) {
      resultHtml = '<p class="q-hint">' + esc(state.optError) + '</p>';
    } else if (r) {
      var top = r.results.filter(function (x) { return x.oos; })
        .sort(function (a, b) { return b.oos.objective - a.oos.objective; })
        .slice(0, 10);
      var rows = top.map(function (x, i) {
        var params = Object.keys(x.params).map(function (k) { return k + "=" + x.params[k]; }).join(", ");
        return '<tr><td class="q-rank">' + (i + 1) + '</td>' +
          '<td class="q-code">' + esc(params) + '</td>' +
          '<td class="q-num">' + num(x.is.objective, 2) + '</td>' +
          '<td class="q-num">' + pct(x.is.totalReturn) + '</td>' +
          '<td class="q-num">' + num(x.oos.objective, 2) + '</td>' +
          '<td class="q-num ' + signedClass(x.oos.totalReturn) + '">' + pct(x.oos.totalReturn) + '</td>' +
          '<td class="q-num q-down">' + pct(-x.oos.maxDrawdown) + '</td></tr>';
      }).join("");
      var notes = (r.diagnostics.notes || []).map(function (n) { return "<li>" + esc(n) + "</li>"; }).join("");
      resultHtml = '<div class="q-table-wrap"><table class="q-table q-table-sm"><thead><tr>' +
        '<th>#</th><th>参数</th><th class="q-num">样本内目标</th><th class="q-num">样本内收益</th>' +
        '<th class="q-num">样本外目标</th><th class="q-num">样本外收益</th><th class="q-num">样本外回撤</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<ul class="q-notes">' + notes + '</ul>' +
        '<p class="q-hint">分割点 ' + esc(r.config.splitDate) + '，共 ' + r.config.valid + '/' + r.config.combos +
        ' 组有效；样本内外排序相关 ' + (r.diagnostics.isOosCorr === null ? "—" : num(r.diagnostics.isOosCorr, 2)) +
        '。请以样本外表现决策。</p>';
    }
    return '<details class="q-risk q-optimize" id="qOptBox">' +
      '<summary><strong>参数寻优（样本内 / 样本外分割）</strong></summary>' +
      '<div class="q-params q-params-3" id="qOptRanges">' + optRangeFields() + '</div>' +
      '<div class="q-form-row">' +
        '<label class="q-field"><span>优化目标</span><select class="q-input" id="qOptObjective">' +
          OPT_OBJECTIVES.map(function (o) {
            return '<option value="' + o[0] + '"' + (state.optObjective === o[0] ? " selected" : "") + '>' + o[1] + '</option>';
          }).join("") +
        '</select></label>' +
        '<label class="q-field"><span>样本内占比</span><input class="q-input" id="qOptSplit" type="number" value="' + state.optSplit + '" min="0.5" max="0.9" step="0.05"></label>' +
      '</div>' +
      '<button class="q-btn q-btn-block" id="qOptRun" type="button"' + (state.optBusy ? " disabled" : "") + '>' +
        (state.optBusy ? "寻优中…" : "运行寻优") + '</button>' +
      '<p class="q-hint">每个参数填候选值（逗号分隔）。样本内挑出来的"最优"往往经不起样本外检验，页面会给出一致性诊断。</p>' +
      resultHtml +
      '</details>';
  }

  async function runOptimization() {
    if (state.optBusy) return;
    var ranges = {};
    $$("#qOptRanges input[data-opt]").forEach(function (i) {
      var vals = String(i.value).split(",").map(function (v) { return Number(v.trim()); }).filter(function (v) { return Number.isFinite(v); });
      state.optRanges[i.getAttribute("data-opt")] = i.value;
      if (vals.length) ranges[i.getAttribute("data-opt")] = vals;
    });
    if (!Object.keys(ranges).length) { toast("至少给一个参数范围", "error"); return; }
    var combos = 1;
    Object.keys(ranges).forEach(function (k) { combos *= ranges[k].length; });
    if (combos > 60) { toast("组合数 " + combos + " 超过 60，请缩小范围", "error"); return; }
    state.optObjective = $("#qOptObjective").value;
    state.optSplit = Number($("#qOptSplit").value) || 0.7;
    var usePool = state.btUniverse === "pool";
    var symbols = usePool ? [] : $$("#qBtSymbols input:checked").map(function (i) { return i.value; });
    state.optBusy = true;
    state.optError = "";
    state.optResult = null;
    render();
    try {
      var res = await api("/optimize", {
        method: "POST",
        body: JSON.stringify({
          symbols: symbols,
          universe: usePool ? "pool" : undefined,
          strategy: { kind: state.strategyKind, params: readParams("#qBtParams") },
          ranges: ranges,
          from: $("#qBtFrom") ? $("#qBtFrom").value : state.btFrom,
          to: $("#qBtTo") ? $("#qBtTo").value : state.btTo,
          objective: state.optObjective,
          splitRatio: state.optSplit,
          initialCash: state.btCash || 100000,
          benchSecid: state.btBench || "1.000300",
        }),
      });
      var job = await pollJobQuiet(res.job);
      if (!job) throw new Error("寻优超时");
      if (job.status === "failed") throw new Error(job.message || "寻优失败");
      state.optResult = job.result;
      toast("寻优完成：" + job.result.config.valid + " 组有效");
    } catch (err) {
      state.optError = err.message;
      toast(err.message, "error");
    } finally {
      state.optBusy = false;
      render();
    }
  }

  function readParams(scope) {
    var out = {};
    $$(scope + " input[data-param]").forEach(function (i) { out[i.getAttribute("data-param")] = Number(i.value); });
    return out;
  }

  function bindBacktest() {
    var universeSeg = $("#qBtUniverse");
    if (universeSeg) {
      $$("button", universeSeg).forEach(function (b) {
        b.addEventListener("click", function () {
          state.btUniverse = b.getAttribute("data-universe");
          render();
        });
      });
    }
    var riskToggle = $("#qRiskEnable");
    if (riskToggle) {
      riskToggle.addEventListener("change", function () {
        state.btRiskEnabled = riskToggle.checked;
        render();
      });
    }
    var sel = $("#qBtStrategy");
    if (sel) {
      sel.addEventListener("change", function () {
        state.strategyKind = sel.value;
        var meta = findMeta(sel.value);
        state.strategyParams = {};
        (meta ? meta.params : []).forEach(function (p) { state.strategyParams[p.key] = p.default; });
        $("#qBtParams").innerHTML = paramFields(state.strategyKind, state.strategyParams);
      });
    }
    var attrBtn = $("#qAttrRun");
    if (attrBtn) {
      attrBtn.addEventListener("click", function () {
        loadAttribution(state.backtest && state.backtest.id);
      });
    }
    var optBtn = $("#qOptRun");
    if (optBtn) optBtn.addEventListener("click", runOptimization);
    var run = $("#qBtRun");
    if (run) run.addEventListener("click", runBacktest);
    $$("tr[data-bt]").forEach(function (tr) {
      tr.addEventListener("click", async function () {
        try {
          var res = await api("/backtests/" + tr.getAttribute("data-bt"));
          var b = res.backtest;
          state.backtest = Object.assign({}, b, {
            metrics: b.metrics || {}, equity: b.equity || [], trades: b.trades || [],
            warnings: [], config: b.config || {}, strategy: b.strategy || { kind: b.strategy.kind },
          });
          syncFormFromBacktest(state.backtest);
          render();
        } catch (err) { toast(err.message, "error"); }
      });
    });
    if (!state.backtests.length) {
      loadBacktests().then(function () { render(); }).catch(function () {});
    }
    // 进入回测页时自动载入最近一次结果，避免空白页
    if (!state.backtest && state.backtests.length && !state.busy && !state.backtestLoading) {
      var latest = state.backtests[0];
      state.backtestLoading = true;
      api("/backtests/" + latest.id).then(function (res) {
        var b = res.backtest;
        state.backtest = Object.assign({}, b, {
          metrics: b.metrics || {}, equity: b.equity || [], trades: b.trades || [],
          warnings: [], config: b.config || {}, strategy: b.strategy || {},
        });
        syncFormFromBacktest(state.backtest);
        state.backtestLoading = false;
        render();
        if (state.backtest.id && !state.attribution && !state.attributionLoading) {
          loadAttribution(state.backtest.id);
        }
      }).catch(function () { state.backtestLoading = false; });
    }
    if (state.backtest) renderBacktestCharts();
  }

  function renderBacktestCharts() {
    var bt = state.backtest;
    if (!bt || !window.QuantCharts || !bt.equity.length) return;
    var eq = bt.equity;
    var eqCanvas = $("#qEquity");
    if (eqCanvas) {
      try {
        var series = [{ label: "策略", points: eq.map(function (r) { return { x: r.date, y: r.equity }; }), color: "#e5484d", fill: true }];
        if (eq[0].bench) {
          series.push({ label: "沪深300", points: eq.map(function (r) { return { x: r.date, y: r.bench }; }), color: "#8b93a3", dashed: true });
        }
        state.charts.push(window.QuantCharts.line(eqCanvas, { series: series, baseline: bt.config.initialCash }));
      } catch (err) { /* ignore */ }
    }
    var ddCanvas = $("#qDrawdown");
    if (ddCanvas) {
      try {
        // 回撤在前端现算：从数据库回读的历史回测没有 dd 字段，不能指望服务端带回来
        var peak = 0;
        var ddPoints = eq.map(function (r) {
          if (r.equity > peak) peak = r.equity;
          var v = peak > 0 ? r.equity / peak - 1 : 0;
          return { date: r.date, value: v };
        });
        state.charts.push(window.QuantCharts.drawdown(ddCanvas, { points: ddPoints }));
      } catch (err) { /* ignore */ }
    }
    var mCanvas = $("#qMonthly");
    if (mCanvas && bt.metrics.monthly) {
      try {
        var months = bt.metrics.monthly.slice();
        // metrics 口径里首月没有"上月末"可比，记成 0；这里用当月首尾权益补出真实收益
        if (months.length && months[0].ret === 0) {
          var ym = months[0].month;
          var rows = eq.filter(function (r) { return String(r.date).slice(0, 7) === ym; });
          if (rows.length > 1 && rows[0].equity > 0) {
            months[0] = Object.assign({}, months[0], {
              ret: rows[rows.length - 1].equity / rows[0].equity - 1,
            });
          }
        }
        state.charts.push(window.QuantCharts.heatmap(mCanvas, { months: months }));
      } catch (err) { /* ignore */ }
    }
  }

  async function runBacktest() {
    if (state.busy) return;
    var usePool = state.btUniverse === "pool";
    var symbols = usePool ? [] : $$("#qBtSymbols input:checked").map(function (i) { return i.value; });
    if (!usePool && !symbols.length) { toast("至少选一个标的", "error"); return; }
    var params = {};
    $$("#qBtParams input[data-param]").forEach(function (i) { params[i.getAttribute("data-param")] = Number(i.value); });
    var risk = readRiskFromForm();
    state.btRiskEnabled = !!risk;
    state.btRisk = risk;
    var body = {
      symbols: symbols,
      universe: usePool ? "pool" : undefined,
      from: $("#qBtFrom").value,
      to: $("#qBtTo").value,
      initialCash: Number($("#qBtCash").value) || 100000,
      maxPositions: Number($("#qBtMaxPos").value) || 0,
      stopLossPct: Number($("#qBtStop").value) || 0,
      slippage: Number($("#qBtSlip").value),
      rebalanceBand: Number($("#qBtBand").value),
      benchSecid: $("#qBtBench").value,
      risk: risk,
      strategy: { kind: $("#qBtStrategy").value, params: params },
    };
    setBusy(true);
    var btn = $("#qBtRun");
    if (btn) { btn.disabled = true; btn.textContent = "回测中…"; }
    // 记住本次表单，重新渲染时不会跳回默认值
    state.btFrom = body.from || "";
    state.btTo = body.to || "";
    state.btCash = body.initialCash;
    state.btMaxPos = body.maxPositions;
    state.btStop = body.stopLossPct;
    state.btSlip = body.slippage;
    state.btBand = body.rebalanceBand;
    state.btBench = body.benchSecid;
    state.backtestSymbols = body.symbols.slice();
    try {
      var res = await api("/backtest", { method: "POST", body: JSON.stringify(body) });
      state.backtest = Object.assign({}, res.result, { id: res.id });
      state.attribution = null;
      state.attributionError = "";
      state.backtests = [];
      await loadBacktests().catch(function () {});
      toast("回测完成：" + pct(res.result.metrics.totalReturn));
      if (res.id) loadAttribution(res.id);
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy(false);
      render();
    }
  }

  /* ---------------- 模拟盘 ---------------- */

  function paperHtml() {
    if (state.account) return accountHtml();
    var cards = state.accounts.map(function (a) {
      return '<button class="q-acct-card" type="button" data-acct="' + esc(a.id) + '">' +
        '<div class="q-acct-top"><strong>' + esc(a.name) + '</strong>' +
        '<span class="q-badge ' + (a.status === "running" ? "q-badge-on" : "") + '">' + (a.status === "running" ? "运行中" : "已暂停") + '</span></div>' +
        '<div class="q-acct-equity">' + money(a.equity) + '</div>' +
        '<div class="q-acct-meta"><span class="' + signedClass(a.totalReturn) + '">' + pct(a.totalReturn) + '</span>' +
        '<span class="q-muted">' + a.positions + ' 只持仓</span></div>' +
        '<div class="q-acct-strategy">' + esc((a.strategy && strategyLabel(a.strategy.kind)) || "") + '</div>' +
        '</button>';
    }).join("");

    return '' +
      '<section class="q-panel">' +
        '<header class="q-panel-head"><h2>新建模拟盘</h2></header>' +
        '<div class="q-form">' +
          '<div class="q-form-row q-form-row-3">' +
            '<label class="q-field"><span>名称</span><input class="q-input" id="qAcctName" placeholder="例如：均线测试"></label>' +
            '<label class="q-field"><span>策略</span><select class="q-input" id="qAcctStrategy">' + strategyOptions(state.strategyKind) + '</select></label>' +
            '<label class="q-field"><span>初始资金</span><input class="q-input" type="number" id="qAcctCash" value="100000" step="10000"></label>' +
          '</div>' +
          '<div class="q-params" id="qAcctParams">' + paramFields(state.strategyKind, state.strategyParams) + '</div>' +
          '<div class="q-field"><span>标的（可多选，最多 20 只）</span><div class="q-checks" id="qAcctSymbols">' + symbolChecklist() + '</div></div>' +
          '<button class="q-btn q-btn-primary" id="qAcctCreate" type="button"><svg><use href="#i-plus-circle"/></svg>创建并回放</button>' +
        '</div>' +
        '<p class="q-hint">创建后会用历史数据回放一段净值；之后在交易时段每 30 秒撮合一次，非交易时段只刷新市值。</p>' +
      '</section>' +
      '<section class="q-panel">' +
        '<header class="q-panel-head"><h2>我的模拟盘</h2></header>' +
        (cards ? '<div class="q-acct-grid">' + cards + '</div>' :
          '<div class="q-empty-block"><h2>还没有模拟盘</h2><p>上面选好策略和标的创建一个试试。</p></div>') +
      '</section>';
  }

  function strategyLabel(kind) {
    var m = findMeta(kind);
    return m ? m.name : kind;
  }

  function accountHtml() {
    var a = state.account;
    var posRows = a.positions.map(function (p) {
      return '<tr><td class="q-code">' + esc(p.secid.split(".")[1]) + '</td><td>' + esc(p.name || "—") + '</td>' +
        '<td class="q-num">' + p.qty + '</td><td class="q-num q-muted">' + p.avail + '</td>' +
        '<td class="q-num">' + num(p.avgCost) + '</td><td class="q-num">' + num(p.lastPrice) + '</td>' +
        '<td class="q-num ' + signedClass(p.pnl) + '">' + money(p.pnl) + '</td>' +
        '<td class="q-num ' + signedClass(p.pnlPct) + '">' + pct(p.pnlPct) + '</td></tr>';
    }).join("");

    var orderRows = a.orders.map(function (o) {
      return '<tr><td class="q-muted">' + esc((o.ts || "").replace("T", " ")) + '</td>' +
        '<td class="q-code">' + esc(o.secid.split(".")[1]) + '</td>' +
        '<td class="' + (o.side === "buy" ? "q-up" : "q-down") + '">' + (o.side === "buy" ? "买" : "卖") + '</td>' +
        '<td class="q-num">' + o.qty + '</td>' +
        '<td class="q-num">' + (o.fill_price ? num(o.fill_price) : "—") + '</td>' +
        '<td><span class="q-badge ' + (o.status === "filled" ? "q-badge-on" : "q-badge-off") + '">' +
        (o.status === "filled" ? "成交" : "拒绝") + '</span></td>' +
        '<td class="q-muted">' + esc(o.reason || "") + '</td></tr>';
    }).join("");

    var eventRows = a.events.map(function (e) {
      return '<li><span class="q-muted">' + esc((e.ts || "").replace("T", " ")) + '</span> ' + esc(e.message) + '</li>';
    }).join("");

    return '' +
      '<div class="q-acct-head">' +
        '<button class="q-btn q-btn-sm" id="qAcctBack" type="button"><svg><use href="#i-arrow-left"/></svg>全部账户</button>' +
        '<h2>' + esc(a.name) + '</h2>' +
        '<span class="q-badge ' + (a.status === "running" ? "q-badge-on" : "") + '">' + (a.status === "running" ? "运行中" : "已暂停") + '</span>' +
        '<div class="q-acct-actions">' +
          '<button class="q-btn q-btn-sm" id="qAcctTick" type="button"><svg><use href="#i-play"/></svg>立即撮合</button>' +
          '<button class="q-btn q-btn-sm" id="qAcctReplay" type="button"><svg><use href="#i-refresh"/></svg>重新回放</button>' +
          '<button class="q-btn q-btn-sm" id="qAcctToggle" type="button">' + (a.status === "running" ? "暂停" : "恢复") + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="q-metrics q-metrics-4">' +
        '<div class="q-metric"><span>总资产</span><strong>' + money(a.equity) + '</strong></div>' +
        '<div class="q-metric"><span>可用现金</span><strong>' + money(a.cash) + '</strong></div>' +
        '<div class="q-metric"><span>持仓市值</span><strong>' + money(a.mv) + '</strong></div>' +
        '<div class="q-metric"><span>累计收益</span><strong class="' + signedClass(a.totalReturn) + '">' + pct(a.totalReturn) + '</strong></div>' +
      '</div>' +
      '<div class="q-chart-block"><h3>净值曲线</h3><div class="q-chart-box q-chart-sm"><canvas id="qAcctNav"></canvas></div></div>' +
      '<section class="q-panel"><header class="q-panel-head"><h2>持仓</h2></header>' +
        '<div class="q-table-wrap"><table class="q-table"><thead><tr>' +
        '<th>代码</th><th>名称</th><th class="q-num">数量</th><th class="q-num">可卖</th><th class="q-num">成本</th>' +
        '<th class="q-num">现价</th><th class="q-num">盈亏</th><th class="q-num">收益率</th>' +
        '</tr></thead><tbody>' + (posRows || '<tr><td colspan="8" class="q-empty-cell">空仓</td></tr>') + '</tbody></table></div>' +
      '</section>' +
      '<div class="q-two-col">' +
        '<section class="q-panel"><header class="q-panel-head"><h2>委托记录</h2></header>' +
          '<div class="q-table-wrap q-table-tall"><table class="q-table q-table-sm"><thead><tr>' +
          '<th>时间</th><th>代码</th><th>方向</th><th class="q-num">数量</th><th class="q-num">成交价</th><th>状态</th><th>说明</th>' +
          '</tr></thead><tbody>' + (orderRows || '<tr><td colspan="7" class="q-empty-cell">暂无委托</td></tr>') + '</tbody></table></div>' +
        '</section>' +
        '<section class="q-panel"><header class="q-panel-head"><h2>运行日志</h2></header>' +
          '<ul class="q-events">' + (eventRows || '<li class="q-muted">暂无日志</li>') + '</ul>' +
        '</section>' +
      '</div>';
  }

  function bindPaper() {
    var createBtn = $("#qAcctCreate");
    if (createBtn) {
      createBtn.addEventListener("click", async function () {
        var symbols = $$("#qAcctSymbols input:checked").map(function (i) { return i.value; });
        if (!symbols.length) { toast("至少选一个标的", "error"); return; }
        var params = {};
        $$("#qAcctParams input[data-param]").forEach(function (i) { params[i.getAttribute("data-param")] = Number(i.value); });
        createBtn.disabled = true;
        createBtn.textContent = "创建中…";
        try {
          var res = await api("/accounts", {
            method: "POST",
            body: JSON.stringify({
              name: $("#qAcctName").value || "",
              symbols: symbols,
              initialCash: Number($("#qAcctCash").value) || 100000,
              strategy: { kind: $("#qAcctStrategy").value, params: params },
              replay: true,
            }),
          });
          state.account = res.account;
          await loadAccounts().catch(function () {});
          toast("模拟盘已创建");
          render();
        } catch (err) {
          toast(err.message, "error");
          createBtn.disabled = false;
          createBtn.textContent = "创建并回放";
        }
      });
    }
    var selAcct = $("#qAcctStrategy");
    if (selAcct) {
      selAcct.addEventListener("change", function () {
        var meta = findMeta(selAcct.value);
        var params = {};
        (meta ? meta.params : []).forEach(function (p) { params[p.key] = p.default; });
        $("#qAcctParams").innerHTML = paramFields(selAcct.value, params);
      });
    }
    $$("[data-acct]").forEach(function (card) {
      card.addEventListener("click", async function () {
        try {
          await loadAccount(card.getAttribute("data-acct"));
          render();
        } catch (err) { toast(err.message, "error"); }
      });
    });
    var back = $("#qAcctBack");
    if (back) back.addEventListener("click", function () { state.account = null; render(); });

    var tick = $("#qAcctTick");
    if (tick) tick.addEventListener("click", async function () {
      tick.disabled = true;
      try {
        var res = await api("/accounts/" + state.account.id + "/tick", { method: "POST", body: "{}" });
        state.account = res.account;
        var skipped = res.result && res.result.skipped;
        toast(skipped ? ("未撮合：" + (res.result.reason || "非交易时段")) : "已完成撮合");
        render();
      } catch (err) { toast(err.message, "error"); tick.disabled = false; }
    });

    var replay = $("#qAcctReplay");
    if (replay) replay.addEventListener("click", async function () {
      replay.disabled = true;
      try {
        var res = await api("/accounts/" + state.account.id + "/replay", { method: "POST", body: "{}" });
        state.account = res.account;
        toast("回放完成");
        render();
      } catch (err) { toast(err.message, "error"); replay.disabled = false; }
    });

    var toggle = $("#qAcctToggle");
    if (toggle) toggle.addEventListener("click", async function () {
      try {
        var next = state.account.status === "running" ? "paused" : "running";
        var res = await api("/accounts/" + state.account.id + "/status", {
          method: "POST", body: JSON.stringify({ status: next }),
        });
        state.account = res.account;
        await loadAccounts().catch(function () {});
        render();
      } catch (err) { toast(err.message, "error"); }
    });

    var navCanvas = $("#qAcctNav");
    if (navCanvas && window.QuantCharts && state.account && state.account.nav.length) {
      try {
        var points = state.account.nav.map(function (r) { return { x: r.trade_date, y: r.nav }; });
        state.charts.push(window.QuantCharts.line(navCanvas, {
          series: [{ label: "净值", points: points, color: "#4d6bfe", fill: true }],
          baseline: state.account.initialCash,
        }));
      } catch (err) { /* ignore */ }
    }
    if (!state.accounts.length && !state.account) {
      loadAccounts().then(function () { render(); }).catch(function () {});
    }
  }

  /* ---------------- 策略库 ---------------- */

  async function loadCustomStrategies() {
    try {
      var res = await api("/strategies/custom");
      state.custom = res;
    } catch (err) {
      state.custom = { enabled: false, items: [], dir: "", error: err.message };
    }
  }

  function customHtml() {
    var c = state.custom;
    var enabled = !!(c && c.enabled);
    var items = (c && c.items) || [];
    var rows = items.map(function (it) {
      var ok = it.ok === true;
      var okCell = it.ok === null
        ? '<span class="q-badge">未执行</span>'
        : (ok ? '<span class="q-badge q-badge-on">可用</span>' : '<span class="q-badge q-badge-off">校验失败</span>');
      var meta = it.meta || {};
      var errs = (it.errors || []).slice(0, 2).map(function (e) { return esc(e); }).join("；");
      return '<tr><td class="q-code">' + esc(it.basename) + '</td><td>' + okCell + '</td>' +
        '<td>' + esc(meta.name || "—") + ' <span class="q-muted">' + esc(meta.kind || "") + '</span></td>' +
        '<td class="q-muted">' + errs + '</td>' +
        '<td><button class="q-btn q-btn-sm q-btn-ghost" data-cs-del="' + esc(it.basename) + '" type="button">删除</button></td></tr>';
    }).join("");

    var editor = '' +
      '<div class="q-form q-custom-editor">' +
        '<div class="q-form-row">' +
          '<label class="q-field"><span>文件名</span><input class="q-input" id="qCustomFile" value="' + esc(state.customFilename) + '" placeholder="my_strategy.js"></label>' +
          '<div class="q-field"><span>快捷操作</span><div class="q-inline-actions">' +
            '<button class="q-btn q-btn-sm" id="qCustomTemplate" type="button">插入模板</button>' +
            '<button class="q-btn q-btn-sm" id="qCustomCopyPrompt" type="button">复制 AI 提示词</button>' +
          '</div></div>' +
        '</div>' +
        '<label class="q-field"><span>策略源码</span>' +
          '<textarea class="q-textarea" id="qCustomCode" rows="14" spellcheck="false" placeholder="// 点「插入模板」或让 Agent 写 strategies/xxx.js">' + esc(state.customCode) + '</textarea></label>' +
        '<div class="q-inline-actions">' +
          '<button class="q-btn q-btn-sm" id="qCustomValidate" type="button">仅校验</button>' +
          '<button class="q-btn q-btn-sm q-btn-primary" id="qCustomSave" type="button">校验并保存</button>' +
        '</div>' +
        (state.customMsg ? '<p class="q-hint ' + (state.customErrors.length ? "q-error-text" : "") + '">' + esc(state.customMsg) + '</p>' : "") +
      '</div>';

    return '<section class="q-panel q-custom">' +
      '<header class="q-panel-head"><h2>自定义策略</h2>' +
        '<div class="q-panel-tools">' +
          '<span class="q-badge ' + (enabled ? "q-badge-on" : "") + '">' + (enabled ? "已启用" : "未启用") + '</span>' +
          (enabled
            ? '<button class="q-btn q-btn-sm" id="qCustomDisable" type="button">停用</button>'
            : '<button class="q-btn q-btn-sm q-btn-primary" id="qCustomEnable" type="button">启用（需确认风险）</button>') +
        '</div>' +
      '</header>' +
      '<p class="q-hint">策略放在 <code>' + esc((c && c.dir) || "agent-workspace/strategies") + '</code>。' +
        '启用后服务端会在 <strong>vm 沙箱</strong>里执行这些脚本（不提供 require/process/fs/import，初始化 800ms 超时）。' +
        '<strong>但 vm 不是硬安全边界</strong>，只放你自己信得过的代码；不启用时只列文件名，不执行。</p>' +
      (items.length
        ? '<div class="q-table-wrap"><table class="q-table q-table-sm"><thead><tr>' +
          '<th>文件</th><th>状态</th><th>策略</th><th>错误</th><th></th>' +
          '</tr></thead><tbody>' + rows + '</tbody></table></div>'
        : (enabled ? '<p class="q-hint">目录里还没有策略文件。</p>' : "")) +
      editor +
      '</section>';
  }

  async function refreshStrategiesAfterCustomChange() {
    await loadStrategies().catch(function () {});
    render();
  }

  function bindCustom() {
    var enable = $("#qCustomEnable");
    if (enable) enable.addEventListener("click", async function () {
      var ok = window.confirm("启用后会在服务端沙箱里执行 strategies/ 目录下的脚本。\nvm 不是硬安全边界，请只放你自己信任的代码。\n\n确认启用？");
      if (!ok) return;
      try {
        await api("/strategies/custom/enable", { method: "POST", body: JSON.stringify({ enabled: true, ack: true }) });
        await loadCustomStrategies();
        toast("已启用自定义策略");
        await refreshStrategiesAfterCustomChange();
      } catch (err) { toast(err.message, "error"); }
    });
    var disable = $("#qCustomDisable");
    if (disable) disable.addEventListener("click", async function () {
      try {
        await api("/strategies/custom/enable", { method: "POST", body: JSON.stringify({ enabled: false }) });
        await loadCustomStrategies();
        toast("已停用自定义策略");
        await refreshStrategiesAfterCustomChange();
      } catch (err) { toast(err.message, "error"); }
    });
    var tpl = $("#qCustomTemplate");
    if (tpl) tpl.addEventListener("click", async function () {
      try {
        var res = await api("/strategies/custom/template");
        state.customCode = res.template;
        state.customMsg = "已插入模板，改完点「校验并保存」。";
        state.customErrors = [];
        render();
      } catch (err) { toast(err.message, "error"); }
    });
    var copy = $("#qCustomCopyPrompt");
    if (copy) copy.addEventListener("click", function () {
      var prompt = "请帮我写一个自定义量化策略：先调用 quant_strategy_spec 拿到规范和示例，然后用 write_file 把策略写到 strategies/my_strategy.js，" +
        "最后调用 quant_strategy_validate 校验并做一次快测。策略要求：";
      var done = function () { toast("提示词已复制，去对话里粘贴并补充策略想法"); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(prompt).then(done).catch(function () { toast("复制失败，请手动复制", "error"); });
      } else {
        toast("当前环境不支持剪贴板，请手动复制", "error");
      }
    });
    var validate = $("#qCustomValidate");
    if (validate) validate.addEventListener("click", async function () {
      var code = $("#qCustomCode").value;
      if (!code.trim()) { toast("先写点代码或插入模板", "error"); return; }
      state.customCode = code;
      try {
        var res = await api("/strategies/custom/validate", { method: "POST", body: JSON.stringify({ code: code }) });
        state.customErrors = res.errors || [];
        state.customMsg = res.valid
          ? ("校验通过：" + (res.meta ? res.meta.name + "（" + res.meta.kind + "）" : ""))
          : ("校验失败：" + state.customErrors.join("；"));
        render();
      } catch (err) { toast(err.message, "error"); }
    });
    var save = $("#qCustomSave");
    if (save) save.addEventListener("click", async function () {
      state.customFilename = $("#qCustomFile").value.trim() || "my_strategy.js";
      state.customCode = $("#qCustomCode").value;
      try {
        var res = await api("/strategies/custom/save", {
          method: "POST",
          body: JSON.stringify({ filename: state.customFilename, code: state.customCode }),
        });
        state.customErrors = [];
        state.customMsg = "已保存并加载：" + res.saved;
        state.custom = res;
        toast("策略已保存");
        await refreshStrategiesAfterCustomChange();
      } catch (err) {
        state.customErrors = [err.message];
        state.customMsg = "保存失败：" + err.message;
        render();
      }
    });
    $$("[data-cs-del]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        if (!window.confirm("删除 " + btn.getAttribute("data-cs-del") + "？")) return;
        try {
          await api("/strategies/custom/" + encodeURIComponent(btn.getAttribute("data-cs-del")), { method: "DELETE" });
          await loadCustomStrategies();
          toast("已删除");
          await refreshStrategiesAfterCustomChange();
        } catch (err) { toast(err.message, "error"); }
      });
    });
  }

  function strategyHtml() {
    var cards = state.strategies.map(function (s) {
      var saved = state.saved.filter(function (x) { return x.kind === s.kind; });
      var params = state.strategyParams;
      return '<section class="q-panel q-strategy-card">' +
        '<header class="q-panel-head"><h2>' + esc(s.name) + '</h2>' +
        '<div class="q-panel-tools"><button class="q-btn q-btn-sm" data-use="' + esc(s.kind) + '" type="button">用它回测</button></div></header>' +
        '<p class="q-desc">' + esc(s.description) + '</p>' +
        '<div class="q-param-line">' + s.params.map(function (p) {
          return '<span class="q-chip">' + esc(p.label) + '：' + esc(p.default) + '</span>';
        }).join("") + '</div>' +
        '<div class="q-saved">' + (saved.length ? saved.map(function (x) {
          return '<span class="q-chip q-chip-soft">' + esc(x.name) + '</span>';
        }).join("") : '<span class="q-muted">未保存参数组合</span>') + '</div>' +
        '</section>';
    }).join("");

    return customHtml() +
      '<section class="q-panel">' +
        '<header class="q-panel-head"><h2>策略说明</h2></header>' +
        '<div class="q-strategy-grid">' + cards + '</div>' +
      '</section>' +
      '<section class="q-panel">' +
        '<header class="q-panel-head"><h2>保存参数组合</h2></header>' +
        '<div class="q-form q-form-inline">' +
          '<label class="q-field"><span>策略</span><select class="q-input" id="qStgKind">' + strategyOptions(state.strategyKind) + '</select></label>' +
          '<label class="q-field"><span>名称</span><input class="q-input" id="qStgName" placeholder="例如：茅台快线"></label>' +
          '<div class="q-params" id="qStgParams">' + paramFields(state.strategyKind, state.strategyParams) + '</div>' +
          '<button class="q-btn q-btn-primary" id="qStgSave" type="button">保存</button>' +
        '</div>' +
        '<div class="q-table-wrap"><table class="q-table"><thead><tr>' +
        '<th>名称</th><th>策略</th><th>参数</th><th>更新时间</th><th></th></tr></thead><tbody>' +
        (state.saved.map(function (x) {
          return '<tr><td>' + esc(x.name) + '</td><td>' + esc(strategyLabel(x.kind)) + '</td>' +
            '<td class="q-muted">' + esc(JSON.stringify(x.params)) + '</td>' +
            '<td class="q-muted">' + esc((x.updatedAt || "").replace("T", " ")) + '</td>' +
            '<td><button class="q-btn q-btn-sm q-btn-ghost" data-del="' + esc(x.id) + '" type="button">删除</button></td></tr>';
        }).join("") || '<tr><td colspan="5" class="q-empty-cell">还没有保存的策略</td></tr>') +
        '</tbody></table></div>' +
      '</section>';
  }

  function bindStrategy() {
    bindCustom();
    if (state.custom === null) {
      loadCustomStrategies().then(function () { render(); }).catch(function () {});
    }
    var kindSel = $("#qStgKind");
    if (kindSel) {
      kindSel.addEventListener("change", function () {
        var meta = findMeta(kindSel.value);
        var params = {};
        (meta ? meta.params : []).forEach(function (p) { params[p.key] = p.default; });
        $("#qStgParams").innerHTML = paramFields(kindSel.value, params);
      });
    }
    var save = $("#qStgSave");
    if (save) {
      save.addEventListener("click", async function () {
        var kind = $("#qStgKind").value;
        var params = {};
        $$("#qStgParams input[data-param]").forEach(function (i) { params[i.getAttribute("data-param")] = Number(i.value); });
        try {
          await api("/strategies", {
            method: "POST",
            body: JSON.stringify({ kind: kind, name: $("#qStgName").value || "", params: params }),
          });
          await loadStrategies();
          toast("已保存");
          render();
        } catch (err) { toast(err.message, "error"); }
      });
    }
    $$("[data-del]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        try {
          await api("/strategies/" + encodeURIComponent(btn.getAttribute("data-del")), { method: "DELETE" });
          await loadStrategies();
          render();
        } catch (err) { toast(err.message, "error"); }
      });
    });
    $$("[data-use]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.strategyKind = btn.getAttribute("data-use");
        var meta = findMeta(state.strategyKind);
        var params = {};
        (meta ? meta.params : []).forEach(function (p) { params[p.key] = p.default; });
        state.strategyParams = params;
        state.view = "backtest";
        render();
      });
    });
  }

  /* ---------------- 入口 ---------------- */

  function init() {
    var entry = $("#quantEntryBtn");
    if (entry) entry.addEventListener("click", function () { openQuant(); });
    var view = hashView();
    if (view) openQuant(view);
  }

  /** 支持 #quant 与 #quant/backtest 这类深链 */
  function hashView() {
    var h = String(window.location.hash || "");
    if (h.indexOf("#quant") !== 0) return null;
    var parts = h.split("/");
    var v = parts[1] || "market";
    return TITLES[v] ? v : "market";
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.WhaleQuant = {
    open: openQuant,
    close: closeQuant,
    state: state,
    refresh: function () { return boot(); },
  };
})();
