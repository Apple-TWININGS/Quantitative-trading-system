/*!
 * QuantCharts 1.0.0
 * 零依赖 Canvas 金融图表库（普通脚本，挂载 window.QuantCharts）
 * 红涨绿跌 / HiDPI / ResizeObserver / 深色与浅色主题
 */
(function () {
  "use strict";

  var VERSION = "1.0.0";
  var FONT_FAMILY = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif';
  var MONO_FAMILY = '"Consolas", "SFMono-Regular", "Menlo", "Courier New", monospace';
  var UP_COLOR = "#e5484d";
  var DOWN_COLOR = "#12a594";

  // 两套主题只保留结构性颜色，涨跌色仍由 A 股配色控制
  var PALETTES = {
    dark: {
      text: "#8f9bad",
      textStrong: "#e7eef7",
      textDim: "#647184",
      grid: "rgba(148, 163, 184, 0.12)",
      axis: "rgba(148, 163, 184, 0.24)",
      crosshair: "rgba(212, 224, 238, 0.52)",
      tooltipBg: "rgba(12, 18, 27, 0.94)",
      tooltipBorder: "rgba(148, 163, 184, 0.28)",
      tagBg: "#3b4a5e",
      tagText: "#f4f8fd",
      ma: ["#f4c454", "#67a7ff", "#c58cff", "#4fd2b6", "#ff9361"],
      series: ["#e8b45b", "#6aa8ff", "#b58cf0", "#4fc7b2", "#f3875b"],
      bar: "#e0a84f",
      heatZero: "#28313d",
      heatPos: "#e5484d",
      heatNeg: "#12a594",
      heatEmpty: "rgba(148, 163, 184, 0.07)"
    },
    light: {
      text: "#788496",
      textStrong: "#202b3a",
      textDim: "#9aa5b4",
      grid: "rgba(30, 41, 59, 0.08)",
      axis: "rgba(30, 41, 59, 0.2)",
      crosshair: "rgba(51, 65, 85, 0.48)",
      tooltipBg: "rgba(255, 255, 255, 0.96)",
      tooltipBorder: "rgba(30, 41, 59, 0.16)",
      tagBg: "#3b4a5e",
      tagText: "#ffffff",
      ma: ["#b7791f", "#2563eb", "#7c3aed", "#0f766e", "#c2521f"],
      series: ["#b7791f", "#2563eb", "#7c3aed", "#0f766e", "#c2521f"],
      bar: "#b7791f",
      heatZero: "#edf1f6",
      heatPos: "#d9303c",
      heatNeg: "#0b8378",
      heatEmpty: "rgba(30, 41, 59, 0.05)"
    }
  };

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function extend(target) {
    for (var i = 1; i < arguments.length; i += 1) {
      var source = arguments[i];
      if (!source) {
        continue;
      }
      for (var key in source) {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
          target[key] = source[key];
        }
      }
    }
    return target;
  }

  function toFiniteNumber(value) {
    if (value === null || value === undefined || value === "") {
      return null;
    }
    var number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function asText(value) {
    if (value instanceof Date) {
      return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : "";
    }
    return value === null || value === undefined ? "" : String(value);
  }

  function fixed(value, digits) {
    var number = Number(value);
    if (!Number.isFinite(number)) {
      return "—";
    }
    var text = number.toFixed(digits);
    // 避免 -0.00 这种不美观的轴标签
    if (/^-0(?:\.0+)?$/.test(text)) {
      text = text.slice(1);
    }
    return text;
  }

  function trimFixed(value, digits) {
    var text = fixed(value, digits);
    if (text.indexOf(".") !== -1) {
      text = text.replace(/0+$/, "").replace(/\.$/, "");
    }
    return text;
  }

  function formatPercent(value, digits) {
    return fixed(value * 100, digits) + "%";
  }

  function formatSignedPercent(value, digits) {
    var number = value * 100;
    var text = fixed(number, digits) + "%";
    return number > 0 ? "+" + text : text;
  }

  function formatCellPercent(value) {
    var number = value * 100;
    var text = fixed(number, 2) + "%";
    return number > 0 ? "+" + text : text;
  }

  function formatVolume(value) {
    var number = Number(value);
    if (!Number.isFinite(number)) {
      return "—";
    }
    var abs = Math.abs(number);
    if (abs >= 100000000) {
      return trimFixed(number / 100000000, 2) + "亿";
    }
    if (abs >= 10000) {
      return trimFixed(number / 10000, 2) + "万";
    }
    return trimFixed(number, 0);
  }

  function formatCompact(value) {
    var number = Number(value);
    if (!Number.isFinite(number)) {
      return "—";
    }
    var abs = Math.abs(number);
    if (abs >= 100000000) {
      return trimFixed(number / 100000000, 2) + "亿";
    }
    if (abs >= 10000) {
      return trimFixed(number / 10000, 2) + "万";
    }
    return trimFixed(number, 2);
  }

  function formatPrice(value) {
    var number = Number(value);
    if (!Number.isFinite(number)) {
      return "—";
    }
    return fixed(number, Math.abs(number) >= 1000 ? 0 : 2);
  }

  function shortenText(ctx, text, maxWidth) {
    var value = asText(text);
    if (ctx.measureText(value).width <= maxWidth) {
      return value;
    }
    var ellipsis = "…";
    while (value.length > 0 && ctx.measureText(value + ellipsis).width > maxWidth) {
      value = value.slice(0, -1);
    }
    return value + ellipsis;
  }

  function shortDate(value) {
    var text = asText(value);
    var match = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(text);
    if (match) {
      return match[2] + "-" + match[3];
    }
    if (/^\d{4}-\d{2}$/.test(text)) {
      return text;
    }
    return text.length > 10 ? text.slice(0, 10) : text;
  }

  function dateTimestamp(value) {
    var text = asText(value);
    if (!/^\d{4}-\d{2}/.test(text)) {
      return null;
    }
    var normalized = text.length === 7 ? text + "-01" : text.replace(" ", "T");
    var stamp = Date.parse(normalized);
    return Number.isFinite(stamp) ? stamp : null;
  }

  function parseColor(value) {
    if (typeof value !== "string") {
      return null;
    }
    var text = value.trim().toLowerCase();
    if (!text) {
      return null;
    }
    if (text.charAt(0) === "#") {
      var hex = text.slice(1);
      if (hex.length === 3 || hex.length === 4) {
        var letters = hex.split("");
        hex = letters.map(function (letter) {
          return letter + letter;
        }).join("");
      }
      if (hex.length !== 6 && hex.length !== 8) {
        return null;
      }
      var r = parseInt(hex.slice(0, 2), 16);
      var g = parseInt(hex.slice(2, 4), 16);
      var b = parseInt(hex.slice(4, 6), 16);
      var a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        return null;
      }
      return { r: r, g: g, b: b, a: a };
    }
    var match = /^rgba?\(\s*([^)]+)\)$/.exec(text);
    if (!match) {
      return null;
    }
    var parts = match[1].replace(/\//g, " ").trim().split(/[\s,]+/);
    if (parts.length < 3) {
      return null;
    }
    var channels = [];
    for (var i = 0; i < 3; i += 1) {
      var part = parts[i];
      var number = part.indexOf("%") !== -1 ? parseFloat(part) * 2.55 : parseFloat(part);
      if (!Number.isFinite(number)) {
        return null;
      }
      channels.push(clamp(number, 0, 255));
    }
    var alpha = 1;
    if (parts.length > 3) {
      var alphaPart = parts[3];
      alpha = alphaPart.indexOf("%") !== -1 ? parseFloat(alphaPart) / 100 : parseFloat(alphaPart);
      alpha = Number.isFinite(alpha) ? clamp(alpha, 0, 1) : 1;
    }
    return { r: channels[0], g: channels[1], b: channels[2], a: alpha };
  }

  function rgbaString(color, alpha) {
    var parsed = typeof color === "string" ? parseColor(color) : color;
    if (!parsed) {
      return color;
    }
    return "rgba(" + Math.round(parsed.r) + ", " + Math.round(parsed.g) + ", " + Math.round(parsed.b) + ", " + alpha + ")";
  }

  function withAlpha(color, alpha) {
    return rgbaString(color, alpha);
  }

  function mixColor(from, to, amount) {
    var start = typeof from === "string" ? parseColor(from) : from;
    var end = typeof to === "string" ? parseColor(to) : to;
    if (!start || !end) {
      return from;
    }
    var ratio = clamp(amount, 0, 1);
    return {
      r: start.r + (end.r - start.r) * ratio,
      g: start.g + (end.g - start.g) * ratio,
      b: start.b + (end.b - start.b) * ratio
    };
  }

  function colorCss(color) {
    if (!color) {
      return "transparent";
    }
    if (typeof color === "string") {
      return color;
    }
    return "rgb(" + Math.round(color.r) + ", " + Math.round(color.g) + ", " + Math.round(color.b) + ")";
  }

  function relativeLuminance(color) {
    var parsed = typeof color === "string" ? parseColor(color) : color;
    if (!parsed) {
      return 0;
    }
    var channels = [parsed.r / 255, parsed.g / 255, parsed.b / 255].map(function (channel) {
      return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  function nearestBackgroundColor(element) {
    var node = element;
    while (node) {
      try {
        var background = window.getComputedStyle(node).backgroundColor;
        var parsed = parseColor(background);
        if (parsed && parsed.a > 0.05) {
          return parsed;
        }
      } catch (error) {
        return null;
      }
      node = node.parentElement;
    }
    return null;
  }

  function resolveTheme(canvas, options) {
    var requested = options && options.theme;
    if (requested === "dark" || requested === "light") {
      return requested;
    }
    var color = "";
    try {
      color = window.getComputedStyle(canvas).color || "";
    } catch (error) {
      color = "";
    }
    var parsed = parseColor(color);
    if (parsed) {
      var luminance = relativeLuminance(parsed);
      if (luminance > 0.62) {
        return "dark";
      }
      if (luminance < 0.36) {
        return "light";
      }
    }
    var background = nearestBackgroundColor(canvas);
    if (background) {
      return relativeLuminance(background) < 0.42 ? "dark" : "light";
    }
    return parsed && relativeLuminance(parsed) > 0.5 ? "dark" : "light";
  }

  function niceScale(min, max, targetTicks) {
    var target = Math.max(2, targetTicks || 5);
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = 0;
      max = 1;
    }
    if (min > max) {
      var temporary = min;
      min = max;
      max = temporary;
    }
    if (min === max) {
      var padding = Math.abs(min) * 0.05 || 1;
      min -= padding;
      max += padding;
    }
    var range = max - min;
    var roughStep = range / (target - 1);
    var magnitude = Math.pow(10, Math.floor(Math.log(roughStep) / Math.LN10));
    var normalized = roughStep / magnitude;
    var niceNormalized;
    if (normalized <= 1) {
      niceNormalized = 1;
    } else if (normalized <= 2) {
      niceNormalized = 2;
    } else if (normalized <= 2.5) {
      niceNormalized = 2.5;
    } else if (normalized <= 5) {
      niceNormalized = 5;
    } else {
      niceNormalized = 10;
    }
    var step = niceNormalized * magnitude;
    var decimals = 0;
    var probe = Math.abs(step);
    while (decimals < 8 && Math.abs(Math.round(probe) - probe) > 1e-7) {
      probe *= 10;
      decimals += 1;
    }
    var niceMin = Math.floor(min / step + 1e-9) * step;
    var niceMax = Math.ceil(max / step - 1e-9) * step;
    if (niceMax <= niceMin) {
      niceMax = niceMin + step;
    }
    var ticks = [];
    var value = niceMin;
    var guard = 0;
    while (value <= niceMax + step * 1e-6 && guard < 24) {
      ticks.push(Number(value.toFixed(decimals)));
      value += step;
      guard += 1;
    }
    return {
      min: Number(niceMin.toFixed(decimals)),
      max: Number(niceMax.toFixed(decimals)),
      step: step,
      ticks: ticks,
      decimals: decimals
    };
  }

  function sampleIndices(count, width, labelWidth, gap) {
    if (count <= 0) {
      return [];
    }
    if (count === 1) {
      return [0];
    }
    var minSpace = Math.max(46, labelWidth + (gap || 16));
    var maxCount = Math.max(2, Math.min(count, Math.floor(width / minSpace) + 1));
    var indices = [];
    for (var i = 0; i < maxCount; i += 1) {
      var index = Math.round((i * (count - 1)) / Math.max(1, maxCount - 1));
      if (indices[indices.length - 1] !== index) {
        indices.push(index);
      }
    }
    return indices;
  }

  function roundedRectPath(ctx, x, y, width, height, radius) {
    var r = Math.min(radius, Math.abs(width) / 2, Math.abs(height) / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.arcTo(x + width, y, x + width, y + r, r);
    ctx.lineTo(x + width, y + height - r);
    ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
    ctx.lineTo(x + r, y + height);
    ctx.arcTo(x, y + height, x, y + height - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
  }

  function drawCenteredEmpty(ctx, width, height, palette, message) {
    ctx.save();
    ctx.font = "12px " + FONT_FAMILY;
    ctx.fillStyle = palette.textDim;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(message || "暂无数据", width / 2, height / 2);
    ctx.restore();
  }

  function strokeLine(ctx, x1, y1, x2, y2, color, width, dash) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width || 1;
    ctx.setLineDash(dash || []);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.restore();
  }

  function drawAxisTag(ctx, text, x, y, width, height, palette) {
    ctx.save();
    roundedRectPath(ctx, x, y, width, height, 4);
    ctx.fillStyle = palette.tagBg;
    ctx.fill();
    ctx.font = "10px " + MONO_FAMILY;
    ctx.fillStyle = palette.tagText;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x + width / 2, y + height / 2 + 0.5);
    ctx.restore();
  }

  // ---------------------------------------------------------------------------
  // 通用生命周期：DPR / ResizeObserver / 事件清理 / update / resize / destroy
  // ---------------------------------------------------------------------------

  function Chart(canvas, options, implementation) {
    if (!canvas || typeof canvas.getContext !== "function") {
      throw new TypeError("QuantCharts: 第一个参数必须是 canvas 元素");
    }
    var ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("QuantCharts: 当前环境不支持 Canvas 2D");
    }
    this.canvas = canvas;
    this.ctx = ctx;
    this.options = extend({}, options || {});
    this.implementation = implementation;
    this.hover = null;
    this.hidden = [];
    this.layout = null;
    this.mouse = null;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.isDestroyed = false;
    this._frame = 0;
    this._cursor = "default";
    this._theme = "light";
    this._palette = PALETTES.light;

    var self = this;
    this._onPointerMove = function (event) {
      self._handlePointerMove(event);
    };
    this._onPointerLeave = function () {
      self._handlePointerLeave();
    };
    this._onClick = function (event) {
      self._handleClick(event);
    };
    this._onWindowResize = function () {
      self._refreshTheme();
      self._schedule();
    };
    this._onObservedResize = function () {
      if (self.isDestroyed) {
        return;
      }
      self.hover = null;
      self._refreshTheme();
      self._schedule();
    };

    this._applyHeight();
    this._refreshTheme();
    this._bindEvents();
    this._observe();
    this._drawNow();

    this.api = {
      update: function (nextOptions) {
        if (self.isDestroyed) {
          return self.api;
        }
        self.options = extend({}, self.options, nextOptions || {});
        self._applyHeight();
        self.hover = null;
        self.hidden = [];
        self.layout = null;
        self.mouse = null;
        self._refreshTheme();
        self._drawNow();
        return self.api;
      },
      resize: function () {
        if (self.isDestroyed) {
          return self.api;
        }
        self.hover = null;
        self._refreshTheme();
        self._drawNow();
        return self.api;
      },
      destroy: function () {
        self._destroy();
      }
    };
  }

  Chart.prototype._applyHeight = function () {
    var height = toFiniteNumber(this.options.height);
    if (height !== null && height > 0) {
      this.canvas.style.height = Math.round(height) + "px";
    }
  };

  Chart.prototype._refreshTheme = function () {
    this._theme = resolveTheme(this.canvas, this.options);
    this._palette = PALETTES[this._theme] || PALETTES.light;
  };

  Chart.prototype._bindEvents = function () {
    this.canvas.addEventListener("pointermove", this._onPointerMove, { passive: true });
    this.canvas.addEventListener("pointerleave", this._onPointerLeave);
    this.canvas.addEventListener("pointercancel", this._onPointerLeave);
    this.canvas.addEventListener("click", this._onClick);
    window.addEventListener("resize", this._onWindowResize);
  };

  Chart.prototype._observe = function () {
    var self = this;
    if (typeof window.ResizeObserver === "function") {
      this._resizeObserver = new window.ResizeObserver(function () {
        self._onObservedResize();
      });
      this._resizeObserver.observe(this.canvas);
    }
  };

  Chart.prototype._syncSize = function () {
    var rect = this.canvas.getBoundingClientRect();
    var width = Math.round(rect.width);
    var height = Math.round(rect.height);
    if (width <= 0 || height <= 0) {
      this.width = 0;
      this.height = 0;
      return false;
    }
    var dpr = clamp(Number(window.devicePixelRatio) || 1, 1, 4);
    var backingWidth = Math.max(1, Math.round(width * dpr));
    var backingHeight = Math.max(1, Math.round(height * dpr));
    if (this.canvas.width !== backingWidth || this.canvas.height !== backingHeight) {
      this.canvas.width = backingWidth;
      this.canvas.height = backingHeight;
      // 裸 canvas 在 HiDPI 下会因固有尺寸变化而“越长越大”，这里锁定初测 CSS 尺寸
      var after = this.canvas.getBoundingClientRect();
      if (Math.abs(after.width - width) > 0.6 && !this.canvas.style.width) {
        this.canvas.style.width = width + "px";
      }
      if (Math.abs(after.height - height) > 0.6 && !this.canvas.style.height) {
        this.canvas.style.height = height + "px";
      }
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.lineCap = "round";
    this.ctx.lineJoin = "round";
    this.ctx.textBaseline = "middle";
    this.ctx.setLineDash([]);
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    return true;
  };

  Chart.prototype._drawCurrent = function () {
    var ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.save();
    this.implementation.render(this, ctx, this.options, this.width, this.height, this._palette, this._theme);
    ctx.restore();
    this.ctx.setLineDash([]);
  };

  Chart.prototype._drawNow = function () {
    if (this.isDestroyed) {
      return;
    }
    if (!this._syncSize()) {
      return;
    }
    this._drawCurrent();
    this.canvas.style.cursor = this._cursor;
  };

  Chart.prototype._schedule = function () {
    if (this.isDestroyed || this._frame) {
      return;
    }
    var self = this;
    this._frame = window.requestAnimationFrame(function () {
      self._frame = 0;
      self._drawNow();
    });
  };

  Chart.prototype._localPoint = function (event) {
    var rect = this.canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top
    };
  };

  Chart.prototype._handlePointerMove = function (event) {
    if (this.isDestroyed) {
      return;
    }
    var point = this._localPoint(event);
    this.mouse = point;
    this._cursor = "default";
    if (typeof this.implementation.onPointerMove === "function") {
      this.implementation.onPointerMove(this, point.x, point.y);
      this._schedule();
    }
    this.canvas.style.cursor = this._cursor;
  };

  Chart.prototype._handlePointerLeave = function () {
    if (this.isDestroyed) {
      return;
    }
    this.mouse = null;
    this.hover = null;
    this._cursor = "default";
    if (typeof this.implementation.onPointerLeave === "function") {
      this.implementation.onPointerLeave(this);
    }
    this.canvas.style.cursor = "default";
    if (typeof this.implementation.onPointerMove === "function") {
      this._schedule();
    }
  };

  Chart.prototype._handleClick = function (event) {
    if (this.isDestroyed || typeof this.implementation.onClick !== "function") {
      return;
    }
    var point = this._localPoint(event);
    this.mouse = point;
    this.implementation.onClick(this, point.x, point.y);
    this._schedule();
  };

  Chart.prototype._destroy = function () {
    if (this.isDestroyed) {
      return;
    }
    this.isDestroyed = true;
    this.canvas.removeEventListener("pointermove", this._onPointerMove);
    this.canvas.removeEventListener("pointerleave", this._onPointerLeave);
    this.canvas.removeEventListener("pointercancel", this._onPointerLeave);
    this.canvas.removeEventListener("click", this._onClick);
    window.removeEventListener("resize", this._onWindowResize);
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._frame) {
      window.cancelAnimationFrame(this._frame);
      this._frame = 0;
    }
    var ctx = this.ctx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.restore();
    this.canvas.style.cursor = "";
    this.layout = null;
    this.hover = null;
    this.mouse = null;
  };

  // ---------------------------------------------------------------------------
  // K 线图：主图 72% + 成交量副图 + MA + 十字光标 + 悬浮明细
  // ---------------------------------------------------------------------------

  function normalizeBars(rawBars) {
    var bars = [];
    if (!Array.isArray(rawBars)) {
      return bars;
    }
    rawBars.forEach(function (item, index) {
      if (!item) {
        return;
      }
      var open = toFiniteNumber(item.open);
      var high = toFiniteNumber(item.high);
      var low = toFiniteNumber(item.low);
      var close = toFiniteNumber(item.close);
      if (open === null || high === null || low === null || close === null) {
        return;
      }
      var volume = toFiniteNumber(item.volume);
      bars.push({
        date: item.date !== undefined && item.date !== null ? asText(item.date) : String(index + 1),
        open: open,
        high: Math.max(high, open, close),
        low: Math.min(low, open, close),
        close: close,
        volume: volume !== null && volume >= 0 ? volume : 0
      });
    });
    return bars;
  }

  function normalizeMA(rawMA) {
    if (!Array.isArray(rawMA)) {
      return [];
    }
    var result = [];
    rawMA.forEach(function (item, index) {
      if (!item) {
        return;
      }
      var values = Array.isArray(item.values) ? item.values : (Array.isArray(item.data) ? item.data : []);
      result.push({
        label: item.label !== undefined && item.label !== null ? asText(item.label) : "MA" + (index + 1),
        color: typeof item.color === "string" ? item.color : "",
        values: values
      });
    });
    return result;
  }

  function drawCandleInfo(ctx, bar, previousClose, palette, left, top, maxWidth, upColor, downColor, compact) {
    var change = 0;
    if (previousClose) {
      change = (bar.close - previousClose) / previousClose;
    } else if (bar.open) {
      change = (bar.close - bar.open) / bar.open;
    }
    var changeColor = change >= 0 ? upColor : downColor;
    var fontSize = compact ? 9.5 : 10.5;
    var dateFont = "500 " + fontSize + "px " + FONT_FAMILY;
    var monoFont = fontSize + "px " + MONO_FAMILY;
    var rowGap = compact ? 14 : 16;
    ctx.save();
    ctx.font = dateFont;
    var headline = bar.date;
    ctx.font = monoFont;
    var changeText = "涨跌 " + formatSignedPercent(change, 2);
    var volumeText = "量 " + formatVolume(bar.volume);
    var lineTwo = "开 " + formatPrice(bar.open) + "   高 " + formatPrice(bar.high) +
      "   低 " + formatPrice(bar.low) + "   收 " + formatPrice(bar.close);
    var lineOneWidth = ctx.measureText(headline).width + 12 + ctx.measureText(changeText).width + 14 + ctx.measureText(volumeText).width;
    var lineTwoWidth = ctx.measureText(lineTwo).width;
    var width = Math.min(maxWidth, Math.max(lineOneWidth, lineTwoWidth) + 20);
    var height = rowGap * 2 + 13;
    roundedRectPath(ctx, left, top, width, height, 6);
    ctx.fillStyle = palette.tooltipBg;
    ctx.fill();
    ctx.strokeStyle = palette.tooltipBorder;
    ctx.lineWidth = 1;
    ctx.stroke();

    var x = left + 10;
    var firstY = top + 6 + rowGap / 2;
    ctx.font = dateFont;
    ctx.fillStyle = palette.textStrong;
    ctx.textAlign = "left";
    ctx.fillText(headline, x, firstY);
    x += ctx.measureText(headline).width + 12;
    ctx.font = monoFont;
    ctx.fillStyle = changeColor;
    ctx.fillText(changeText, x, firstY);
    x += ctx.measureText(changeText).width + 14;
    ctx.fillStyle = palette.text;
    ctx.fillText(volumeText, x, firstY);
    ctx.font = monoFont;
    ctx.fillStyle = palette.textStrong;
    ctx.fillText(shortenText(ctx, lineTwo, width - 20), left + 10, firstY + rowGap);
    ctx.restore();
  }

  var candlesImplementation = {
    render: function (chart, ctx, options, width, height, palette) {
      var bars = normalizeBars(options.bars);
      if (bars.length < 2) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var maList = normalizeMA(options.ma);
      var upColor = typeof options.upColor === "string" ? options.upColor : UP_COLOR;
      var downColor = typeof options.downColor === "string" ? options.downColor : DOWN_COLOR;
      var compact = width < 520;
      var left = compact ? 6 : 10;
      var right = compact ? 48 : 62;
      var topPad = height < 230 ? 22 : 28;
      var bottomPad = height < 230 ? 18 : 22;
      var gap = clamp(height * 0.032, 8, 14);
      var plotRight = width - right;
      var plotWidth = plotRight - left;
      if (plotWidth < 40 || height < 90) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var usableHeight = height - topPad - bottomPad - gap;
      var mainHeight = usableHeight * 0.72;
      var volumeHeight = usableHeight - mainHeight;
      if (volumeHeight < 18) {
        volumeHeight = Math.min(26, Math.max(12, usableHeight * 0.2));
        mainHeight = usableHeight - volumeHeight;
      }
      var mainRect = {
        left: left,
        top: topPad,
        width: plotWidth,
        height: mainHeight,
        bottom: topPad + mainHeight
      };
      var volumeRect = {
        left: left,
        top: mainRect.bottom + gap,
        width: plotWidth,
        height: volumeHeight,
        bottom: mainRect.bottom + gap + volumeHeight
      };

      var minPrice = Infinity;
      var maxPrice = -Infinity;
      bars.forEach(function (bar) {
        minPrice = Math.min(minPrice, bar.low);
        maxPrice = Math.max(maxPrice, bar.high);
      });
      maList.forEach(function (line) {
        for (var i = 0; i < Math.min(line.values.length, bars.length); i += 1) {
          var value = toFiniteNumber(line.values[i]);
          if (value !== null) {
            minPrice = Math.min(minPrice, value);
            maxPrice = Math.max(maxPrice, value);
          }
        }
      });
      if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice)) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var rawSpan = maxPrice - minPrice;
      var pricePadding = rawSpan > 0 ? rawSpan * 0.07 : Math.abs(maxPrice) * 0.02 || 1;
      var scale = niceScale(minPrice - pricePadding, maxPrice + pricePadding, height < 260 ? 4 : 5);
      var scaleSpan = scale.max - scale.min || 1;
      var step = plotWidth / bars.length;
      var bodyWidth = clamp(step * 0.62, 1, 10);
      var volumeMax = 0;
      bars.forEach(function (bar) {
        volumeMax = Math.max(volumeMax, bar.volume);
      });

      function priceToY(value) {
        return mainRect.top + ((scale.max - value) / scaleSpan) * mainRect.height;
      }

      function volumeToY(value) {
        var ratio = volumeMax > 0 ? value / volumeMax : 0;
        return volumeRect.bottom - clamp(ratio, 0, 1) * volumeRect.height * 0.92;
      }

      function candleX(index) {
        return left + (index + 0.5) * step;
      }

      ctx.save();
      ctx.font = "10px " + FONT_FAMILY;
      var dateLabelWidth = 30;
      var selectedDates = sampleIndices(bars.length, plotWidth - step, dateLabelWidth, 22);
      var selectedSet = Object.create(null);
      selectedDates.forEach(function (index) {
        selectedSet[index] = true;
      });

      // 网格：价格横线与日期竖线
      ctx.strokeStyle = palette.grid;
      ctx.lineWidth = 1;
      scale.ticks.forEach(function (tick) {
        var y = priceToY(tick);
        ctx.beginPath();
        ctx.moveTo(left, Math.round(y) + 0.5);
        ctx.lineTo(plotRight, Math.round(y) + 0.5);
        ctx.stroke();
      });
      selectedDates.forEach(function (index) {
        var x = Math.round(candleX(index)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, mainRect.top);
        ctx.lineTo(x, volumeRect.bottom);
        ctx.stroke();
      });

      // 右侧价格刻度
      ctx.font = "10px " + FONT_FAMILY;
      ctx.fillStyle = palette.text;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      var priceFormatter = typeof options.yLabelFormat === "function" ? options.yLabelFormat : formatPrice;
      scale.ticks.forEach(function (tick) {
        var text = asText(priceFormatter(tick));
        ctx.fillText(shortenText(ctx, text, right - 8), plotRight + 6, priceToY(tick));
      });

      // 成交量网格与标签
      ctx.strokeStyle = palette.grid;
      ctx.beginPath();
      ctx.moveTo(left, Math.round(volumeRect.top) + 0.5);
      ctx.lineTo(plotRight, Math.round(volumeRect.top) + 0.5);
      ctx.stroke();
      if (volumeHeight > 24) {
        ctx.font = "9px " + FONT_FAMILY;
        ctx.fillStyle = palette.textDim;
        ctx.fillText("成交量", left + 1, volumeRect.top + 9);
        if (volumeMax > 0 && right >= 56) {
          ctx.textAlign = "left";
          ctx.fillText(formatVolume(volumeMax), plotRight + 6, volumeRect.top + 9);
        }
      }

      // 顶部标题 / MA 图例
      var headerY = Math.max(11, topPad / 2);
      var legendX = left;
      ctx.font = "10px " + FONT_FAMILY;
      ctx.textAlign = "left";
      if (!compact) {
        ctx.fillStyle = palette.textDim;
        ctx.fillText("日K", legendX, headerY);
        legendX += ctx.measureText("日K").width + 14;
      }
      maList.forEach(function (line, index) {
        var color = line.color || palette.ma[index % palette.ma.length];
        if (legendX > plotRight - 52) {
          return;
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(legendX, headerY);
        ctx.lineTo(legendX + 11, headerY);
        ctx.stroke();
        ctx.fillStyle = palette.text;
        var label = shortenText(ctx, line.label, Math.max(24, plotRight - legendX - 28));
        ctx.fillText(label, legendX + 15, headerY);
        legendX += 15 + ctx.measureText(label).width + 13;
      });

      // K 线主体与均线
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, mainRect.top, plotWidth, mainRect.height);
      ctx.clip();
      ctx.lineWidth = 1;
      bars.forEach(function (bar, index) {
        var x = candleX(index);
        var color = bar.close >= bar.open ? upColor : downColor;
        var highY = priceToY(bar.high);
        var lowY = priceToY(bar.low);
        var openY = priceToY(bar.open);
        var closeY = priceToY(bar.close);
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, highY);
        ctx.lineTo(Math.round(x) + 0.5, lowY);
        ctx.stroke();
        var top = Math.min(openY, closeY);
        var bodyHeight = Math.max(1, Math.abs(closeY - openY));
        ctx.fillRect(x - bodyWidth / 2, top, bodyWidth, bodyHeight);
      });
      maList.forEach(function (line, index) {
        var color = line.color || palette.ma[index % palette.ma.length];
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.35;
        ctx.setLineDash([]);
        ctx.beginPath();
        var drawing = false;
        for (var i = 0; i < Math.min(line.values.length, bars.length); i += 1) {
          var value = toFiniteNumber(line.values[i]);
          if (value === null) {
            drawing = false;
            continue;
          }
          var x = candleX(i);
          var y = priceToY(value);
          if (!drawing) {
            ctx.moveTo(x, y);
            drawing = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      });
      ctx.restore();

      // 成交量副图
      ctx.save();
      ctx.beginPath();
      ctx.rect(volumeRect.left, volumeRect.top, volumeRect.width, volumeRect.height);
      ctx.clip();
      bars.forEach(function (bar, index) {
        if (bar.volume <= 0) {
          return;
        }
        var x = candleX(index);
        var y = volumeToY(bar.volume);
        ctx.fillStyle = withAlpha(bar.close >= bar.open ? upColor : downColor, 0.66);
        ctx.fillRect(x - bodyWidth / 2, y, Math.max(1, bodyWidth), volumeRect.bottom - y);
      });
      ctx.restore();

      // 底部日期轴（按可用宽度抽稀，标签互不重叠）
      ctx.font = "10px " + FONT_FAMILY;
      ctx.fillStyle = palette.text;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      var dateY = height - Math.max(8, bottomPad / 2 + 1);
      selectedDates.forEach(function (index) {
        var x = clamp(candleX(index), left + dateLabelWidth / 2, plotRight - dateLabelWidth / 2);
        ctx.fillText(shortDate(bars[index].date), x, dateY);
      });
      ctx.textAlign = "left";

      // 十字光标与悬浮明细
      if (chart.hover && typeof chart.hover.index === "number") {
        var hoverIndex = clamp(chart.hover.index, 0, bars.length - 1);
        var hoverX = candleX(hoverIndex);
        var mouse = chart.mouse || { x: hoverX, y: mainRect.top + mainRect.height / 2 };
        ctx.save();
        ctx.strokeStyle = palette.crosshair;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(Math.round(hoverX) + 0.5, mainRect.top);
        ctx.lineTo(Math.round(hoverX) + 0.5, volumeRect.bottom);
        ctx.stroke();

        if (mouse.y >= mainRect.top && mouse.y <= mainRect.bottom) {
          var crossY = clamp(mouse.y, mainRect.top + 1, mainRect.bottom - 1);
          ctx.beginPath();
          ctx.moveTo(left, Math.round(crossY) + 0.5);
          ctx.lineTo(plotRight, Math.round(crossY) + 0.5);
          ctx.stroke();
          var crossPrice = scale.max - ((crossY - mainRect.top) / mainRect.height) * scaleSpan;
          var crossPriceText = asText(priceFormatter(crossPrice));
          drawAxisTag(ctx, crossPriceText, plotRight + 2, crossY - 8.5, Math.max(30, right - 5), 17, palette);
        } else if (mouse.y >= volumeRect.top && mouse.y <= volumeRect.bottom) {
          var volumeRatio = (volumeRect.bottom - mouse.y) / (volumeRect.height * 0.92);
          var crossVolume = volumeRatio * volumeMax;
          ctx.beginPath();
          ctx.moveTo(left, Math.round(mouse.y) + 0.5);
          ctx.lineTo(plotRight, Math.round(mouse.y) + 0.5);
          ctx.stroke();
          drawAxisTag(ctx, formatVolume(crossVolume), plotRight + 2, mouse.y - 8.5, Math.max(30, right - 5), 17, palette);
        }
        ctx.restore();

        var previousClose = hoverIndex > 0 ? bars[hoverIndex - 1].close : bars[hoverIndex].open;
        drawCandleInfo(
          ctx,
          bars[hoverIndex],
          previousClose,
          palette,
          left + 8,
          mainRect.top + 8,
          plotWidth - 16,
          upColor,
          downColor,
          compact
        );
      }

      chart.layout = {
        bars: bars,
        left: left,
        right: plotRight,
        step: step,
        mainTop: mainRect.top,
        mainBottom: mainRect.bottom,
        volumeTop: volumeRect.top,
        volumeBottom: volumeRect.bottom,
        scale: scale,
        upColor: upColor,
        downColor: downColor
      };
      ctx.restore();
    },

    onPointerMove: function (chart, x, y) {
      var layout = chart.layout;
      if (!layout) {
        chart.hover = null;
        return;
      }
      var insideMain = x >= layout.left && x <= layout.right && y >= layout.mainTop && y <= layout.mainBottom;
      var insideVolume = x >= layout.left && x <= layout.right && y >= layout.volumeTop && y <= layout.volumeBottom;
      if (!insideMain && !insideVolume) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      var index = clamp(Math.floor((x - layout.left) / layout.step), 0, layout.bars.length - 1);
      chart.hover = { index: index };
      chart._cursor = "crosshair";
    },

    onPointerLeave: function (chart) {
      chart.hover = null;
      chart._cursor = "default";
    }
  };

  // ---------------------------------------------------------------------------
  // 多序列折线图：净值 vs 基准 / 可选面积 / 可点击图例
  // ---------------------------------------------------------------------------

  function normalizeLineSeries(rawSeries, palette) {
    var result = [];
    if (!Array.isArray(rawSeries)) {
      return result;
    }
    rawSeries.forEach(function (item, seriesIndex) {
      if (!item) {
        return;
      }
      var rawPoints = Array.isArray(item.points) ? item.points : [];
      var points = [];
      rawPoints.forEach(function (point, pointIndex) {
        var x;
        var y;
        if (point !== null && typeof point === "object") {
          x = point.x !== undefined && point.x !== null ? point.x : (point.date !== undefined ? point.date : pointIndex);
          y = point.y !== undefined ? point.y : (point.value !== undefined ? point.value : point.close);
        } else {
          x = pointIndex;
          y = point;
        }
        var value = toFiniteNumber(y);
        if (value === null || x === null || x === undefined || x === "") {
          return;
        }
        points.push({ key: asText(x), x: x, y: value });
      });
      result.push({
        index: seriesIndex,
        label: item.label !== undefined && item.label !== null ? asText(item.label) : "序列" + (seriesIndex + 1),
        color: typeof item.color === "string" ? item.color : palette.series[seriesIndex % palette.series.length],
        fill: item.fill === true,
        dashed: item.dashed === true,
        points: points
      });
    });
    return result;
  }

  function collectXKeys(seriesList) {
    var keys = [];
    var seen = Object.create(null);
    seriesList.forEach(function (series) {
      series.points.forEach(function (point) {
        if (!seen[point.key]) {
          seen[point.key] = true;
          keys.push(point.key);
        }
      });
    });
    var allDates = keys.length > 0 && keys.every(function (key) {
      return dateTimestamp(key) !== null;
    });
    if (allDates) {
      keys.sort(function (a, b) {
        return dateTimestamp(a) - dateTimestamp(b);
      });
      return keys;
    }
    var allNumeric = keys.length > 0 && keys.every(function (key) {
      return Number.isFinite(Number(key)) && String(Number(key)) === String(key).trim();
    });
    if (allNumeric) {
      keys.sort(function (a, b) {
        return Number(a) - Number(b);
      });
    }
    return keys;
  }

  function buildLinePositions(series, xIndexMap, xCount) {
    var values = new Array(xCount);
    var latest = null;
    for (var i = 0; i < xCount; i += 1) {
      values[i] = null;
    }
    series.points.forEach(function (point) {
      var index = xIndexMap[point.key];
      if (typeof index === "number") {
        values[index] = point.y;
      }
    });
    for (var j = values.length - 1; j >= 0; j -= 1) {
      if (values[j] !== null) {
        latest = values[j];
        break;
      }
    }
    return { values: values, latest: latest };
  }

  function buildSegments(values, xForIndex, yForValue) {
    var segments = [];
    var current = [];
    for (var i = 0; i < values.length; i += 1) {
      var value = values[i];
      if (value === null || value === undefined || !Number.isFinite(value)) {
        if (current.length > 0) {
          segments.push(current);
          current = [];
        }
        continue;
      }
      current.push({ x: xForIndex(i), y: yForValue(value) });
    }
    if (current.length > 0) {
      segments.push(current);
    }
    return segments;
  }

  function drawLineHoverTooltip(ctx, chart, layout, palette, formatter) {
    if (!chart.hover || typeof chart.hover.index !== "number" || !chart.mouse) {
      return;
    }
    var index = clamp(chart.hover.index, 0, layout.xKeys.length - 1);
    var entries = layout.entries.filter(function (entry) {
      return !chart.hidden[entry.index];
    });
    if (entries.length === 0) {
      return;
    }
    var x = layout.xPositions[index];
    ctx.save();
    ctx.strokeStyle = palette.crosshair;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, layout.plotTop);
    ctx.lineTo(Math.round(x) + 0.5, layout.plotBottom);
    ctx.stroke();

    entries.forEach(function (entry) {
      var value = entry.values[index];
      if (value === null || value === undefined) {
        return;
      }
      var y = layout.yForValue(value);
      ctx.beginPath();
      ctx.arc(x, y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = entry.color;
      ctx.fill();
      ctx.strokeStyle = palette.tooltipBg;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    });
    ctx.restore();

    var width = 150;
    var height = 24 + entries.length * 16;
    ctx.save();
    ctx.font = "10px " + FONT_FAMILY;
    var header = asText(layout.xKeys[index]);
    width = Math.max(width, ctx.measureText(header).width + 22);
    ctx.font = "10px " + MONO_FAMILY;
    entries.forEach(function (entry) {
      var label = entry.label + "  " + (entry.values[index] === null ? "—" : formatter(entry.values[index]));
      width = Math.max(width, ctx.measureText(label).width + 42);
    });
    width = Math.min(width, layout.width - 16);
    var mouseX = chart.mouse.x;
    var mouseY = chart.mouse.y;
    var tooltipX = mouseX + 14;
    if (tooltipX + width > layout.width - 8) {
      tooltipX = mouseX - width - 14;
    }
    tooltipX = clamp(tooltipX, 8, layout.width - width - 8);
    var tooltipY = clamp(mouseY - height / 2, layout.plotTop + 6, layout.plotBottom - height - 6);
    roundedRectPath(ctx, tooltipX, tooltipY, width, height, 7);
    ctx.fillStyle = palette.tooltipBg;
    ctx.fill();
    ctx.strokeStyle = palette.tooltipBorder;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = "500 10.5px " + FONT_FAMILY;
    ctx.fillStyle = palette.textStrong;
    ctx.fillText(shortenText(ctx, header, width - 20), tooltipX + 10, tooltipY + 12);
    entries.forEach(function (entry, rowIndex) {
      var rowY = tooltipY + 28 + rowIndex * 16;
      ctx.beginPath();
      ctx.arc(tooltipX + 14, rowY, 3, 0, Math.PI * 2);
      ctx.fillStyle = entry.color;
      ctx.fill();
      ctx.font = "10px " + FONT_FAMILY;
      ctx.fillStyle = palette.text;
      var value = entry.values[index];
      var valueText = value === null || value === undefined ? "—" : formatter(value);
      var label = shortenText(ctx, entry.label, width - 92);
      ctx.fillText(label, tooltipX + 22, rowY);
      ctx.font = "10px " + MONO_FAMILY;
      ctx.fillStyle = palette.textStrong;
      ctx.textAlign = "right";
      ctx.fillText(valueText, tooltipX + width - 10, rowY);
      ctx.textAlign = "left";
    });
    ctx.restore();
  }

  var lineImplementation = {
    render: function (chart, ctx, options, width, height, palette) {
      var series = normalizeLineSeries(options.series, palette);
      var xKeys = collectXKeys(series);
      if (series.length === 0 || xKeys.length < 2) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var xIndexMap = Object.create(null);
      xKeys.forEach(function (key, index) {
        xIndexMap[key] = index;
      });
      var entries = series.map(function (item) {
        var built = buildLinePositions(item, xIndexMap, xKeys.length);
        return {
          index: item.index,
          label: item.label,
          color: item.color,
          fill: item.fill,
          dashed: item.dashed,
          values: built.values,
          latest: built.latest
        };
      });
      var yFormat = typeof options.yFormat === "function" ? options.yFormat : function (value) {
        return fixed(value, 2);
      };
      var showLegend = options.showLegend !== false;
      var compact = width < 480;
      var left = compact ? 6 : 10;
      var right = compact ? 48 : 60;
      var bottomPad = 26;
      var legendHits = [];
      var legendRows = 0;
      var legendRowHeight = 20;
      ctx.save();
      if (showLegend) {
        ctx.font = "10px " + FONT_FAMILY;
        var x = left;
        var row = 0;
        var legendRight = width - 12;
        entries.forEach(function (entry) {
          ctx.font = "10px " + FONT_FAMILY;
          var hidden = !!chart.hidden[entry.index];
          var latestText = entry.latest === null ? "—" : asText(yFormat(entry.latest));
          var labelWidth = ctx.measureText(entry.label).width;
          var valueWidth = ctx.measureText(latestText).width;
          var itemWidth = 12 + labelWidth + 8 + valueWidth + 18;
          var available = legendRight - x;
          if (x > left && itemWidth > available) {
            row += 1;
            x = left;
            available = legendRight - x;
          }
          if (itemWidth > available) {
            labelWidth = Math.max(20, available - 12 - 8 - valueWidth - 18);
            itemWidth = available;
          }
          var itemY = 8 + row * legendRowHeight;
          legendHits.push({
            x: x - 4,
            y: itemY - 3,
            width: itemWidth + 4,
            height: legendRowHeight - 2,
            index: entry.index
          });
          ctx.beginPath();
          ctx.arc(x + 4, itemY + 8.5, 3.2, 0, Math.PI * 2);
          if (hidden) {
            ctx.strokeStyle = palette.textDim;
            ctx.lineWidth = 1.2;
            ctx.stroke();
          } else {
            ctx.fillStyle = entry.color;
            ctx.fill();
          }
          ctx.font = "10px " + FONT_FAMILY;
          ctx.fillStyle = hidden ? palette.textDim : palette.text;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          var label = shortenText(ctx, entry.label, labelWidth);
          ctx.fillText(label, x + 12, itemY + 8.5);
          if (hidden) {
            var strikeWidth = Math.min(labelWidth, ctx.measureText(label).width);
            strokeLine(ctx, x + 12, itemY + 8.5, x + 12 + strikeWidth, itemY + 8.5, palette.textDim, 1, []);
          }
          ctx.font = "10px " + MONO_FAMILY;
          ctx.fillStyle = hidden ? palette.textDim : entry.color;
          ctx.fillText(latestText, x + 20 + labelWidth, itemY + 8.5);
          x += itemWidth;
        });
        legendRows = row + 1;
      }
      var plotTop = showLegend ? 8 + legendRows * legendRowHeight + 4 : 14;
      var plotBottom = height - bottomPad;
      var plotRight = width - right;
      var plotWidth = plotRight - left;
      if (plotWidth < 40 || plotBottom - plotTop < 40) {
        ctx.restore();
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var visibleEntries = entries.filter(function (entry) {
        return !chart.hidden[entry.index];
      });
      if (visibleEntries.length === 0) {
        ctx.font = "10px " + FONT_FAMILY;
        ctx.fillStyle = palette.textDim;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("暂无显示序列", width / 2, height / 2);
        ctx.restore();
        chart.layout = {
          width: width,
          height: height,
          left: left,
          plotRight: plotRight,
          plotTop: plotTop,
          plotBottom: plotBottom,
          xKeys: xKeys,
          entries: entries,
          legendHits: legendHits,
          xPositions: [],
          yForValue: function () {
            return 0;
          }
        };
        return;
      }
      var minValue = Infinity;
      var maxValue = -Infinity;
      visibleEntries.forEach(function (entry) {
        entry.values.forEach(function (value) {
          if (value !== null && Number.isFinite(value)) {
            minValue = Math.min(minValue, value);
            maxValue = Math.max(maxValue, value);
          }
        });
      });
      var baseline = toFiniteNumber(options.baseline);
      if (baseline !== null) {
        minValue = Math.min(minValue, baseline);
        maxValue = Math.max(maxValue, baseline);
      }
      var hasRange = Number.isFinite(minValue) && Number.isFinite(maxValue);
      if (!hasRange) {
        ctx.font = "10px " + FONT_FAMILY;
        ctx.fillStyle = palette.textDim;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("暂无数据", width / 2, height / 2);
        ctx.restore();
        chart.layout = null;
        return;
      }
      var span = maxValue - minValue;
      var padding = span > 0 ? span * 0.08 : Math.abs(maxValue) * 0.04 || 0.05;
      var scale = niceScale(minValue - padding, maxValue + padding, height < 230 ? 4 : 5);
      var scaleSpan = scale.max - scale.min || 1;
      var plot = {
        left: left,
        right: plotRight,
        top: plotTop,
        bottom: plotBottom,
        width: plotWidth,
        height: plotBottom - plotTop
      };
      var xPositions = xKeys.map(function (key, index) {
        return left + (index / Math.max(1, xKeys.length - 1)) * plotWidth;
      });
      function yForValue(value) {
        return plot.top + ((scale.max - value) / scaleSpan) * plot.height;
      }

      // 横向价格网格与右侧刻度
      ctx.strokeStyle = palette.grid;
      ctx.lineWidth = 1;
      scale.ticks.forEach(function (tick) {
        var y = Math.round(yForValue(tick)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(plotRight, y);
        ctx.stroke();
      });
      ctx.font = "10px " + FONT_FAMILY;
      ctx.fillStyle = palette.text;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      scale.ticks.forEach(function (tick) {
        ctx.fillText(shortenText(ctx, asText(yFormat(tick)), right - 8), plotRight + 6, yForValue(tick));
      });

      // 日期网格与抽稀后的 x 轴标签
      ctx.font = "10px " + FONT_FAMILY;
      var dateWidth = ctx.measureText("00-00").width;
      var dateTicks = sampleIndices(xKeys.length, plotWidth, dateWidth, 20);
      ctx.strokeStyle = palette.grid;
      dateTicks.forEach(function (index) {
        var x = Math.round(xPositions[index]) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, plot.top);
        ctx.lineTo(x, plot.bottom);
        ctx.stroke();
      });
      ctx.fillStyle = palette.text;
      ctx.textAlign = "center";
      var dateY = height - 12;
      dateTicks.forEach(function (index) {
        var label = shortDate(xKeys[index]);
        var textWidth = ctx.measureText(label).width;
        var labelX = clamp(xPositions[index], left + textWidth / 2, plotRight - textWidth / 2);
        ctx.fillText(label, labelX, dateY);
      });
      ctx.textAlign = "left";

      // 基准参考线（计入 y 轴范围）
      if (baseline !== null && baseline >= scale.min && baseline <= scale.max) {
        var baselineY = yForValue(baseline);
        ctx.save();
        ctx.strokeStyle = palette.axis;
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(left, Math.round(baselineY) + 0.5);
        ctx.lineTo(plotRight, Math.round(baselineY) + 0.5);
        ctx.stroke();
        ctx.restore();
        ctx.font = "9px " + FONT_FAMILY;
        ctx.fillStyle = palette.text;
        var baselineText = "基准 " + asText(yFormat(baseline));
        var baselineTextY = baselineY - 9;
        if (baselineTextY < plot.top + 8) {
          baselineTextY = baselineY + 12;
        }
        ctx.fillText(shortenText(ctx, baselineText, plotWidth - 12), left + 4, baselineTextY);
      }

      // 面积填充（先全部填充，再画折线，避免后画序列遮住前画线条）
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, plot.top, plotWidth, plot.height);
      ctx.clip();
      visibleEntries.forEach(function (entry) {
        if (!entry.fill) {
          return;
        }
        var segments = buildSegments(entry.values, function (index) {
          return xPositions[index];
        }, yForValue);
        var gradient = ctx.createLinearGradient(0, plot.top, 0, plot.bottom);
        gradient.addColorStop(0, withAlpha(entry.color, 0.2));
        gradient.addColorStop(0.65, withAlpha(entry.color, 0.07));
        gradient.addColorStop(1, withAlpha(entry.color, 0.01));
        ctx.fillStyle = gradient;
        segments.forEach(function (segment) {
          if (segment.length < 2) {
            return;
          }
          ctx.beginPath();
          ctx.moveTo(segment[0].x, plot.bottom);
          segment.forEach(function (point) {
            ctx.lineTo(point.x, point.y);
          });
          ctx.lineTo(segment[segment.length - 1].x, plot.bottom);
          ctx.closePath();
          ctx.fill();
        });
      });
      visibleEntries.forEach(function (entry) {
        var segments = buildSegments(entry.values, function (index) {
          return xPositions[index];
        }, yForValue);
        ctx.strokeStyle = entry.color;
        ctx.lineWidth = 1.8;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.setLineDash(entry.dashed ? [5, 4] : []);
        segments.forEach(function (segment) {
          if (segment.length === 1) {
            ctx.beginPath();
            ctx.arc(segment[0].x, segment[0].y, 1.8, 0, Math.PI * 2);
            ctx.fillStyle = entry.color;
            ctx.fill();
            return;
          }
          ctx.beginPath();
          ctx.moveTo(segment[0].x, segment[0].y);
          for (var i = 1; i < segment.length; i += 1) {
            ctx.lineTo(segment[i].x, segment[i].y);
          }
          ctx.stroke();
        });
        ctx.setLineDash([]);
        var lastSegment = segments[segments.length - 1];
        if (lastSegment) {
          var lastPoint = lastSegment[lastSegment.length - 1];
          ctx.beginPath();
          ctx.arc(lastPoint.x, lastPoint.y, 2.6, 0, Math.PI * 2);
          ctx.fillStyle = entry.color;
          ctx.fill();
        }
      });
      ctx.restore();

      var layout = {
        width: width,
        height: height,
        left: left,
        plotRight: plotRight,
        plotTop: plot.top,
        plotBottom: plot.bottom,
        xKeys: xKeys,
        xPositions: xPositions,
        entries: entries,
        legendHits: legendHits,
        yForValue: yForValue
      };
      chart.layout = layout;
      drawLineHoverTooltip(ctx, chart, layout, palette, yFormat);
      ctx.restore();
    },

    onPointerMove: function (chart, x, y) {
      var layout = chart.layout;
      if (!layout) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      var hitLegend = layout.legendHits.some(function (hit) {
        return x >= hit.x && x <= hit.x + hit.width && y >= hit.y && y <= hit.y + hit.height;
      });
      if (hitLegend) {
        chart.hover = null;
        chart._cursor = "pointer";
        return;
      }
      if (x < layout.left || x > layout.plotRight ||
          y < layout.plotTop || y > layout.plotBottom || !layout.xPositions.length) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      var usableWidth = layout.xPositions[layout.xPositions.length - 1] - layout.left;
      var ratio = usableWidth > 0 ? (x - layout.left) / usableWidth : 0;
      var index = clamp(Math.round(ratio * (layout.xPositions.length - 1)), 0, layout.xPositions.length - 1);
      chart.hover = { index: index };
      chart._cursor = "crosshair";
    },

    onPointerLeave: function (chart) {
      chart.hover = null;
      chart._cursor = "default";
    },

    onClick: function (chart, x, y) {
      var layout = chart.layout;
      if (!layout) {
        return;
      }
      for (var i = 0; i < layout.legendHits.length; i += 1) {
        var hit = layout.legendHits[i];
        if (x >= hit.x && x <= hit.x + hit.width && y >= hit.y && y <= hit.y + hit.height) {
          chart.hidden[hit.index] = !chart.hidden[hit.index];
          chart.hover = null;
          chart._cursor = "pointer";
          return;
        }
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 回撤面积图：以 0 为基准向下填充
  // ---------------------------------------------------------------------------

  function normalizeDrawdownPoints(options) {
    var raw = options && Array.isArray(options.points) ? options.points : null;
    if (!raw && options && Array.isArray(options.data)) {
      raw = options.data;
    }
    if (!raw && options && Array.isArray(options.series) && options.series[0]) {
      raw = options.series[0].points;
    }
    if (!Array.isArray(raw)) {
      return [];
    }
    var points = [];
    raw.forEach(function (item, index) {
      var x;
      var value;
      if (item !== null && typeof item === "object") {
        x = item.x !== undefined && item.x !== null ? item.x : (item.date !== undefined ? item.date : index);
        value = item.y !== undefined ? item.y : (item.value !== undefined ? item.value : item.drawdown);
      } else {
        x = index;
        value = item;
      }
      var number = toFiniteNumber(value);
      if (number === null) {
        return;
      }
      // 回撤天然向下，正数输入也按负回撤展示
      points.push({ key: asText(x), x: x, value: -Math.abs(number) });
    });
    return points;
  }

  var drawdownImplementation = {
    render: function (chart, ctx, options, width, height, palette) {
      var points = normalizeDrawdownPoints(options);
      if (points.length < 2) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var color = typeof options.color === "string" ? options.color : DOWN_COLOR;
      var left = width < 480 ? 6 : 10;
      var right = width < 480 ? 48 : 58;
      var topPad = 26;
      var bottomPad = 25;
      var plotRight = width - right;
      var plotWidth = plotRight - left;
      if (plotWidth < 40 || height < 100) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var formatter = typeof options.yFormat === "function" ? options.yFormat : function (value) {
        return formatPercent(value, 1);
      };
      var minValue = 0;
      var maxValue = 0;
      var minimumIndex = 0;
      points.forEach(function (point, index) {
        if (point.value < minValue) {
          minValue = point.value;
          minimumIndex = index;
        }
        maxValue = Math.max(maxValue, point.value);
      });
      if (minValue === maxValue) {
        minValue = -0.01;
      }
      var padding = Math.abs(minValue) * 0.06;
      var scale = niceScale(minValue - padding, Math.max(0, maxValue), height < 220 ? 4 : 5);
      var scaleSpan = scale.max - scale.min || 1;
      var plotTop = topPad;
      var plotBottom = height - bottomPad;
      var plotHeight = plotBottom - plotTop;
      var baselineY = plotTop + ((scale.max - 0) / scaleSpan) * plotHeight;
      function valueToY(value) {
        return plotTop + ((scale.max - value) / scaleSpan) * plotHeight;
      }
      function xAtIndex(index) {
        return left + (index / Math.max(1, points.length - 1)) * plotWidth;
      }

      // 顶部说明：最大回撤
      ctx.save();
      ctx.font = "10px " + FONT_FAMILY;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = palette.textDim;
      ctx.fillText("最大回撤", left, 13);
      var labelWidth = ctx.measureText("最大回撤").width;
      ctx.font = "10px " + MONO_FAMILY;
      ctx.fillStyle = color;
      ctx.fillText(formatter(points[minimumIndex].value), left + labelWidth + 8, 13);

      // 网格与右侧百分比刻度
      ctx.font = "10px " + FONT_FAMILY;
      ctx.strokeStyle = palette.grid;
      ctx.lineWidth = 1;
      scale.ticks.forEach(function (tick) {
        var y = Math.round(valueToY(tick)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(plotRight, y);
        ctx.stroke();
      });
      ctx.fillStyle = palette.text;
      ctx.textAlign = "left";
      scale.ticks.forEach(function (tick) {
        ctx.fillText(shortenText(ctx, asText(formatter(tick)), right - 8), plotRight + 6, valueToY(tick));
      });

      // 日期轴
      ctx.font = "10px " + FONT_FAMILY;
      var dateWidth = ctx.measureText("00-00").width;
      var dateTicks = sampleIndices(points.length, plotWidth, dateWidth, 20);
      ctx.strokeStyle = palette.grid;
      dateTicks.forEach(function (index) {
        var x = Math.round(xAtIndex(index)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, plotTop);
        ctx.lineTo(x, plotBottom);
        ctx.stroke();
      });
      ctx.fillStyle = palette.text;
      ctx.textAlign = "center";
      dateTicks.forEach(function (index) {
        var label = shortDate(points[index].x);
        var textWidth = ctx.measureText(label).width;
        ctx.fillText(label, clamp(xAtIndex(index), left + textWidth / 2, plotRight - textWidth / 2), height - 11);
      });
      ctx.textAlign = "left";

      ctx.save();
      ctx.beginPath();
      ctx.rect(left, plotTop, plotWidth, plotHeight);
      ctx.clip();
      var baseline = valueToY(0);
      var gradient = ctx.createLinearGradient(0, plotTop, 0, plotBottom);
      gradient.addColorStop(0, withAlpha(color, 0.3));
      gradient.addColorStop(0.55, withAlpha(color, 0.14));
      gradient.addColorStop(1, withAlpha(color, 0.03));
      ctx.beginPath();
      ctx.moveTo(xAtIndex(0), baseline);
      points.forEach(function (point, index) {
        ctx.lineTo(xAtIndex(index), valueToY(point.value));
      });
      ctx.lineTo(xAtIndex(points.length - 1), baseline);
      ctx.closePath();
      ctx.fillStyle = gradient;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(xAtIndex(0), valueToY(points[0].value));
      for (var i = 1; i < points.length; i += 1) {
        ctx.lineTo(xAtIndex(i), valueToY(points[i].value));
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.7;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke();

      // 最大回撤位置标记
      ctx.beginPath();
      ctx.arc(xAtIndex(minimumIndex), valueToY(points[minimumIndex].value), 2.6, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = palette.tooltipBg;
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.restore();

      // 零轴
      strokeLine(ctx, left, Math.round(baseline) + 0.5, plotRight, Math.round(baseline) + 0.5, palette.axis, 1, []);

      // 悬浮十字光标
      if (chart.hover && typeof chart.hover.index === "number" && chart.mouse) {
        var hoverIndex = clamp(chart.hover.index, 0, points.length - 1);
        var hoverX = xAtIndex(hoverIndex);
        var hoverY = valueToY(points[hoverIndex].value);
        ctx.save();
        ctx.strokeStyle = palette.crosshair;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(Math.round(hoverX) + 0.5, plotTop);
        ctx.lineTo(Math.round(hoverX) + 0.5, plotBottom);
        ctx.stroke();
        ctx.restore();
        ctx.beginPath();
        ctx.arc(hoverX, hoverY, 3, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = palette.tooltipBg;
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.font = "10.5px " + MONO_FAMILY;
        var valueText = formatter(points[hoverIndex].value);
        var dateText = asText(points[hoverIndex].x);
        ctx.font = "10px " + FONT_FAMILY;
        var tooltipWidth = Math.max(ctx.measureText(dateText).width, ctx.measureText(valueText).width) + 24;
        tooltipWidth = Math.max(118, tooltipWidth);
        var tooltipHeight = 46;
        var tooltipX = chart.mouse.x + 14;
        if (tooltipX + tooltipWidth > width - 8) {
          tooltipX = chart.mouse.x - tooltipWidth - 14;
        }
        tooltipX = clamp(tooltipX, 8, width - tooltipWidth - 8);
        var tooltipY = clamp(chart.mouse.y - tooltipHeight / 2, plotTop + 6, plotBottom - tooltipHeight - 6);
        roundedRectPath(ctx, tooltipX, tooltipY, tooltipWidth, tooltipHeight, 7);
        ctx.fillStyle = palette.tooltipBg;
        ctx.fill();
        ctx.strokeStyle = palette.tooltipBorder;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = palette.text;
        ctx.fillText(dateText, tooltipX + 10, tooltipY + 14);
        ctx.font = "10.5px " + MONO_FAMILY;
        ctx.fillStyle = color;
        ctx.fillText(valueText, tooltipX + 10, tooltipY + 31);
      }
      ctx.restore();

      chart.layout = {
        left: left,
        right: plotRight,
        top: plotTop,
        bottom: plotBottom,
        count: points.length,
        points: points
      };
    },

    onPointerMove: function (chart, x, y) {
      var layout = chart.layout;
      if (!layout) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      if (x < layout.left || x > layout.right || y < layout.top || y > layout.bottom) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      var ratio = (x - layout.left) / Math.max(1, layout.right - layout.left);
      chart.hover = {
        index: clamp(Math.round(ratio * (layout.count - 1)), 0, layout.count - 1)
      };
      chart._cursor = "crosshair";
    },

    onPointerLeave: function (chart) {
      chart.hover = null;
      chart._cursor = "default";
    }
  };

  // ---------------------------------------------------------------------------
  // 月度收益热力图：行 = 年份，列 = 1~12 月
  // ---------------------------------------------------------------------------

  function normalizeHeatmap(options) {
    var records = Object.create(null);
    var yearSet = Object.create(null);
    var validCount = 0;
    var source = options && Array.isArray(options.months) ? options.months : [];
    source.forEach(function (item) {
      if (!item) {
        return;
      }
      var monthText = asText(item.month !== undefined ? item.month : item.date);
      var match = /^(\d{4})-(\d{1,2})$/.exec(monthText);
      if (!match) {
        return;
      }
      var year = Number(match[1]);
      var month = Number(match[2]);
      var returnValue = toFiniteNumber(item.ret !== undefined ? item.ret : item.return);
      if (!Number.isFinite(year) || month < 1 || month > 12 || returnValue === null) {
        return;
      }
      var key = year + "-" + (month < 10 ? "0" + month : String(month));
      if (!records[key]) {
        validCount += 1;
      }
      records[key] = { year: year, month: month, ret: returnValue, key: key };
      yearSet[year] = true;
    });
    if (options && Array.isArray(options.years)) {
      options.years.forEach(function (year) {
        var number = toFiniteNumber(year);
        if (number !== null && number >= 1900 && number <= 2200) {
          yearSet[Math.round(number)] = true;
        }
      });
    }
    var years = Object.keys(yearSet).map(function (year) {
      return Number(year);
    }).sort(function (a, b) {
      return a - b;
    });
    return { records: records, years: years, validCount: validCount };
  }

  function heatColor(ret, maxRet, palette) {
    var intensity = maxRet > 0 ? clamp(Math.abs(ret) / maxRet, 0, 1) : 0;
    var target = parseColor(ret >= 0 ? palette.heatPos : palette.heatNeg);
    var zero = parseColor(palette.heatZero);
    var amount = intensity > 0 ? 0.16 + 0.84 * Math.pow(intensity, 0.72) : 0;
    var mixed = mixColor(zero, target, amount);
    return { color: mixed, css: colorCss(mixed), intensity: intensity };
  }

  var heatmapImplementation = {
    render: function (chart, ctx, options, width, height, palette) {
      var normalized = normalizeHeatmap(options);
      if (normalized.years.length === 0 || normalized.validCount < 2) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var years = normalized.years;
      var records = normalized.records;
      var left = width < 420 ? 34 : 46;
      var right = 12;
      var top = 24;
      var bottom = 24;
      var gridWidth = width - left - right;
      var gridHeight = height - top - bottom;
      if (gridWidth < 80 || gridHeight < 50) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var rows = years.length;
      var cols = 12;
      var cellWidth = gridWidth / cols;
      var cellHeight = gridHeight / rows;
      var gapX = clamp(cellWidth * 0.075, 2, 6);
      var gapY = clamp(cellHeight * 0.1, 2, 6);
      var maxRet = toFiniteNumber(options.maxRet);
      if (maxRet === null || maxRet <= 0) {
        maxRet = 0;
        Object.keys(records).forEach(function (key) {
          maxRet = Math.max(maxRet, Math.abs(records[key].ret));
        });
      }
      if (maxRet <= 0) {
        maxRet = 0.01;
      }

      ctx.save();
      ctx.textBaseline = "middle";
      // 顶部色阶图例
      if (width > 430) {
        var legendWidth = Math.min(94, gridWidth * 0.2);
        // 右侧预留 36px 给 +8.0% 标签，避免被画布裁切
        var legendX = width - right - legendWidth - 36;
        var gradient = ctx.createLinearGradient(legendX, 0, legendX + legendWidth, 0);
        gradient.addColorStop(0, palette.heatNeg);
        gradient.addColorStop(0.5, palette.heatZero);
        gradient.addColorStop(1, palette.heatPos);
        ctx.fillStyle = gradient;
        ctx.fillRect(legendX, 7, legendWidth, 5);
        ctx.font = "8px " + FONT_FAMILY;
        ctx.fillStyle = palette.textDim;
        ctx.textAlign = "right";
        ctx.fillText("-" + formatPercent(maxRet, 1), legendX - 5, 9.5);
        ctx.textAlign = "left";
        ctx.fillText("+" + formatPercent(maxRet, 1), legendX + legendWidth + 5, 9.5);
      }

      // 行标题（年份）
      ctx.font = "10px " + FONT_FAMILY;
      ctx.textAlign = "right";
      years.forEach(function (year, row) {
        var centerY = top + cellHeight * (row + 0.5);
        ctx.fillStyle = palette.text;
        ctx.fillText(String(year), left - 9, centerY);
      });

      var cells = [];
      years.forEach(function (year, row) {
        for (var month = 1; month <= 12; month += 1) {
          var key = year + "-" + (month < 10 ? "0" + month : String(month));
          var record = records[key] || null;
          var x = left + (month - 1) * cellWidth + gapX / 2;
          var y = top + row * cellHeight + gapY / 2;
          var cellW = cellWidth - gapX;
          var cellH = cellHeight - gapY;
          ctx.beginPath();
          var radius = Math.min(4, Math.min(cellW, cellH) * 0.16);
          roundedRectPath(ctx, x, y, cellW, cellH, radius);
          if (!record) {
            ctx.fillStyle = palette.heatEmpty;
            ctx.fill();
            cells.push({ row: row, col: month - 1, record: null, x: x, y: y, width: cellW, height: cellH });
            continue;
          }
          var colored = heatColor(record.ret, maxRet, palette);
          ctx.fillStyle = colored.css;
          ctx.fill();
          if (cellW >= 34 && cellH >= 18) {
            var fontSize = cellW >= 56 ? 10.5 : 9.5;
            ctx.font = fontSize + "px " + FONT_FAMILY;
            var text = formatCellPercent(record.ret);
            if (ctx.measureText(text).width <= cellW - 8) {
              var luminance = relativeLuminance(colored.color);
              var textColor;
              if (colored.intensity < 0.1) {
                textColor = palette.text;
              } else {
                textColor = luminance > 0.46 ? palette.textStrong : "#ffffff";
              }
              ctx.fillStyle = textColor;
              ctx.textAlign = "center";
              ctx.fillText(text, x + cellW / 2, y + cellH / 2 + 0.5);
            }
          }
          cells.push({ row: row, col: month - 1, record: record, x: x, y: y, width: cellW, height: cellH });
        }
      });

      // 月份标签放在底部
      ctx.font = "9.5px " + FONT_FAMILY;
      ctx.fillStyle = palette.text;
      ctx.textAlign = "center";
      var showEveryOtherMonth = cellWidth < 19;
      for (var monthIndex = 0; monthIndex < 12; monthIndex += 1) {
        if (showEveryOtherMonth && monthIndex % 2 === 1) {
          continue;
        }
        var label = cellWidth >= 31 ? (monthIndex + 1) + "月" : String(monthIndex + 1);
        var labelX = left + (monthIndex + 0.5) * cellWidth;
        if (label.length > 1 && ctx.measureText(label).width > cellWidth - 2) {
          label = String(monthIndex + 1);
        }
        ctx.fillText(label, labelX, height - 11);
      }

      // 悬浮高亮与提示
      if (chart.hover && chart.layout) {
        var hoverCell = null;
        for (var i = 0; i < cells.length; i += 1) {
          if (cells[i].row === chart.hover.row && cells[i].col === chart.hover.col) {
            hoverCell = cells[i];
            break;
          }
        }
        if (hoverCell) {
          ctx.beginPath();
          roundedRectPath(ctx, hoverCell.x + 0.5, hoverCell.y + 0.5, hoverCell.width - 1, hoverCell.height - 1, 4);
          ctx.strokeStyle = palette.textStrong;
          ctx.lineWidth = 1.4;
          ctx.stroke();
          if (hoverCell.record && chart.mouse) {
            var tooltipText = hoverCell.record.key + "  " + formatCellPercent(hoverCell.record.ret);
            ctx.font = "10px " + FONT_FAMILY;
            var tooltipWidth = ctx.measureText(tooltipText).width + 22;
            var tooltipHeight = 24;
            var tooltipX = clamp(chart.mouse.x + 12, 8, width - tooltipWidth - 8);
            var tooltipY = chart.mouse.y + 14;
            if (tooltipY + tooltipHeight > height - 6) {
              tooltipY = chart.mouse.y - tooltipHeight - 10;
            }
            tooltipY = clamp(tooltipY, 6, height - tooltipHeight - 6);
            roundedRectPath(ctx, tooltipX, tooltipY, tooltipWidth, tooltipHeight, 6);
            ctx.fillStyle = palette.tooltipBg;
            ctx.fill();
            ctx.strokeStyle = palette.tooltipBorder;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = palette.textStrong;
            ctx.textAlign = "left";
            ctx.fillText(tooltipText, tooltipX + 11, tooltipY + tooltipHeight / 2);
          }
        }
      }
      ctx.restore();

      chart.layout = {
        left: left,
        top: top,
        cellWidth: cellWidth,
        cellHeight: cellHeight,
        cols: cols,
        rows: rows,
        years: years,
        records: records,
        cells: cells,
        width: width,
        height: height
      };
    },

    onPointerMove: function (chart, x, y) {
      var layout = chart.layout;
      if (!layout) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      if (x < layout.left || y < layout.top ||
          x >= layout.left + layout.cols * layout.cellWidth ||
          y >= layout.top + layout.rows * layout.cellHeight) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      var col = clamp(Math.floor((x - layout.left) / layout.cellWidth), 0, layout.cols - 1);
      var row = clamp(Math.floor((y - layout.top) / layout.cellHeight), 0, layout.rows - 1);
      var year = layout.years[row];
      var key = year + "-" + (col + 1 < 10 ? "0" + (col + 1) : String(col + 1));
      if (!layout.records[key]) {
        chart.hover = null;
        chart._cursor = "default";
        return;
      }
      chart.hover = { row: row, col: col };
      chart._cursor = "crosshair";
    },

    onPointerLeave: function (chart) {
      chart.hover = null;
      chart._cursor = "default";
    }
  };

  // ---------------------------------------------------------------------------
  // 柱状图：支持纵向 / 横向
  // ---------------------------------------------------------------------------

  function normalizeBarItems(options) {
    var raw = [];
    if (options && Array.isArray(options.items)) {
      raw = options.items;
    } else if (options && Array.isArray(options.labels) && Array.isArray(options.values)) {
      raw = options.labels.map(function (label, index) {
        return { label: label, value: options.values[index] };
      });
    } else if (options && Array.isArray(options.data)) {
      raw = options.data;
    }
    var items = [];
    raw.forEach(function (item, index) {
      var label;
      var value;
      if (item !== null && typeof item === "object") {
        label = item.label !== undefined ? item.label : (item.name !== undefined ? item.name : (item.category !== undefined ? item.category : item.date));
        value = item.value !== undefined ? item.value : (item.amount !== undefined ? item.amount : item.close);
      } else {
        label = index + 1;
        value = item;
      }
      var number = toFiniteNumber(value);
      if (number === null) {
        return;
      }
      items.push({
        label: label === undefined || label === null ? String(index + 1) : asText(label),
        value: number,
        color: typeof item === "object" && item && typeof item.color === "string" ? item.color : ""
      });
    });
    return items;
  }

  function niceBarScale(items, targetTicks) {
    var minValue = 0;
    var maxValue = 0;
    items.forEach(function (item) {
      minValue = Math.min(minValue, item.value);
      maxValue = Math.max(maxValue, item.value);
    });
    var span = maxValue - minValue;
    if (span <= 0) {
      span = Math.abs(maxValue) || 1;
    }
    if (maxValue > 0) {
      maxValue += span * 0.03;
    }
    if (minValue < 0) {
      minValue -= span * 0.03;
    }
    return niceScale(minValue, maxValue, targetTicks);
  }

  var barsImplementation = {
    render: function (chart, ctx, options, width, height, palette) {
      var items = normalizeBarItems(options);
      if (items.length < 2) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var horizontal = /^(h|横)/i.test(asText(options.orientation || "vertical"));
      var upColor = typeof options.upColor === "string" ? options.upColor : palette.bar;
      var downColor = typeof options.downColor === "string" ? options.downColor : DOWN_COLOR;
      var valueFormatter = typeof options.valueFormat === "function" ? options.valueFormat :
        (typeof options.yFormat === "function" ? options.yFormat : formatCompact);
      var colors = Array.isArray(options.colors) ? options.colors : [];
      var defaultColor = typeof options.color === "string" ? options.color : "";
      function colorFor(item, index) {
        if (item.color) {
          return item.color;
        }
        if (colors[index]) {
          return colors[index];
        }
        if (defaultColor) {
          return item.value < 0 ? downColor : defaultColor;
        }
        return item.value < 0 ? downColor : upColor;
      }

      ctx.save();
      ctx.textBaseline = "middle";
      if (horizontal) {
        var labelFont = "10.5px " + FONT_FAMILY;
        ctx.font = labelFont;
        var maxLabelWidth = 0;
        items.forEach(function (item) {
          maxLabelWidth = Math.max(maxLabelWidth, ctx.measureText(item.label).width);
        });
        var left = clamp(maxLabelWidth + 22, 48, Math.min(132, width * 0.36));
        var right = width < 420 ? 48 : 62;
        var top = 10;
        var bottom = height < 180 ? 22 : 28;
        var plotRight = width - right;
        var plotTop = top;
        var plotBottom = height - bottom;
        var plotWidth = plotRight - left;
        var plotHeight = plotBottom - plotTop;
        if (plotWidth < 50 || plotHeight < 40) {
          drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
          ctx.restore();
          chart.layout = null;
          return;
        }
        var scale = niceBarScale(items, 4);
        var scaleSpan = scale.max - scale.min || 1;
        function valueToX(value) {
          return left + ((value - scale.min) / scaleSpan) * plotWidth;
        }
        var zeroX = valueToX(0);
        ctx.strokeStyle = palette.grid;
        ctx.lineWidth = 1;
        scale.ticks.forEach(function (tick) {
          var tickX = Math.round(valueToX(tick)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(tickX, plotTop);
          ctx.lineTo(tickX, plotBottom);
          ctx.stroke();
        });
        var rowHeight = plotHeight / items.length;
        var barHeight = clamp(rowHeight * 0.54, 5, 23);
        items.forEach(function (item, index) {
          var centerY = plotTop + rowHeight * (index + 0.5);
          var barY = centerY - barHeight / 2;
          var valueX = valueToX(item.value);
          var barX = Math.min(zeroX, valueX);
          var barW = Math.max(1, Math.abs(valueX - zeroX));
          ctx.font = labelFont;
          ctx.fillStyle = palette.text;
          ctx.textAlign = "right";
          var label = shortenText(ctx, item.label, Math.max(12, left - 18));
          ctx.fillText(label, left - 10, centerY);
          ctx.beginPath();
          roundedRectPath(ctx, barX, barY, barW, barHeight, Math.min(3, barHeight / 2));
          ctx.fillStyle = colorFor(item, index);
          ctx.fill();
          var valueText = asText(valueFormatter(item.value));
          ctx.font = "10px " + MONO_FAMILY;
          var valueWidth = ctx.measureText(valueText).width;
          if (item.value >= 0) {
            var valueLabelX = valueX + 7;
            if (valueLabelX + valueWidth > width - 5) {
              valueLabelX = width - 5 - valueWidth;
            }
            ctx.fillStyle = palette.textStrong;
            ctx.textAlign = "left";
            ctx.fillText(valueText, valueLabelX, centerY);
          } else {
            var negativeLabelX = valueX - 7;
            if (negativeLabelX - valueWidth < left + 2) {
              ctx.fillStyle = "#ffffff";
              ctx.textAlign = "left";
              ctx.fillText(valueText, valueX + 6, centerY);
            } else {
              ctx.fillStyle = palette.textStrong;
              ctx.textAlign = "right";
              ctx.fillText(valueText, negativeLabelX, centerY);
            }
          }
        });
        strokeLine(ctx, Math.round(zeroX) + 0.5, plotTop, Math.round(zeroX) + 0.5, plotBottom, palette.axis, 1, []);
        ctx.fillStyle = palette.text;
        ctx.font = "10px " + FONT_FAMILY;
        ctx.textAlign = "center";
        var tickLabelWidths = scale.ticks.map(function (tick) {
          return ctx.measureText(asText(valueFormatter(tick))).width;
        });
        var tickLabels = scale.ticks.map(function (tick) {
          return asText(valueFormatter(tick));
        });
        for (var i = 0; i < scale.ticks.length; i += 1) {
          var tickX = valueToX(scale.ticks[i]);
          var labelText = tickLabels[i];
          var half = tickLabelWidths[i] / 2;
          var labelX = clamp(tickX, left + half, plotRight - half);
          if (i > 0) {
            var previousX = valueToX(scale.ticks[i - 1]);
            var previousHalf = tickLabelWidths[i - 1] / 2;
            if (labelX - half < previousX + previousHalf + 5) {
              continue;
            }
          }
          ctx.fillText(labelText, labelX, height - 12);
        }
        ctx.textAlign = "left";
      } else {
        var categoryFont = "10px " + FONT_FAMILY;
        ctx.font = categoryFont;
        var vLeft = 52;
        var vRight = 18;
        var vTop = 18;
        var vBottom = height < 180 ? 30 : 38;
        var vPlotRight = width - vRight;
        var vPlotTop = vTop;
        var vPlotBottom = height - vBottom;
        var vPlotWidth = vPlotRight - vLeft;
        var vPlotHeight = vPlotBottom - vPlotTop;
        if (vPlotWidth < 50 || vPlotHeight < 40) {
          drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
          ctx.restore();
          chart.layout = null;
          return;
        }
        var vScale = niceBarScale(items, 5);
        var vScaleSpan = vScale.max - vScale.min || 1;
        function valueToY(value) {
          return vPlotTop + ((vScale.max - value) / vScaleSpan) * vPlotHeight;
        }
        var zeroY = valueToY(0);
        ctx.strokeStyle = palette.grid;
        ctx.lineWidth = 1;
        vScale.ticks.forEach(function (tick) {
          var tickY = Math.round(valueToY(tick)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(vLeft, tickY);
          ctx.lineTo(vPlotRight, tickY);
          ctx.stroke();
        });
        ctx.font = "10px " + FONT_FAMILY;
        ctx.fillStyle = palette.text;
        ctx.textAlign = "right";
        vScale.ticks.forEach(function (tick) {
          ctx.fillText(shortenText(ctx, asText(valueFormatter(tick)), vLeft - 9), vLeft - 9, valueToY(tick));
        });
        var cellWidth = vPlotWidth / items.length;
        var barWidth = clamp(cellWidth * 0.56, 2, 48);
        items.forEach(function (item, index) {
          var centerX = vLeft + cellWidth * (index + 0.5);
          var valueY = valueToY(item.value);
          var barX = centerX - barWidth / 2;
          var barY = Math.min(zeroY, valueY);
          var barHeight = Math.max(1, Math.abs(valueY - zeroY));
          ctx.beginPath();
          roundedRectPath(ctx, barX, barY, barWidth, barHeight, Math.min(3, barWidth / 2));
          ctx.fillStyle = colorFor(item, index);
          ctx.fill();
          if (cellWidth >= 42 && items.length <= 16) {
            ctx.font = "9.5px " + MONO_FAMILY;
            ctx.fillStyle = palette.textStrong;
            ctx.textAlign = "center";
            var valueText = asText(valueFormatter(item.value));
            var valueYLabel = item.value >= 0 ? barY - 8 : barY + barHeight + 9;
            ctx.fillText(valueText, centerX, clamp(valueYLabel, 8, height - 8));
          }
        });
        strokeLine(ctx, vLeft, Math.round(zeroY) + 0.5, vPlotRight, Math.round(zeroY) + 0.5, palette.axis, 1, []);
        ctx.font = categoryFont;
        ctx.fillStyle = palette.text;
        ctx.textAlign = "center";
        var approximateLabelWidth = Math.max(26, Math.min(72, cellWidth));
        var labelIndices = sampleIndices(items.length, vPlotWidth, approximateLabelWidth, 8);
        labelIndices.forEach(function (index) {
          var centerX = vLeft + cellWidth * (index + 0.5);
          var label = shortenText(ctx, items[index].label, Math.max(12, cellWidth - 5));
          ctx.fillText(label, centerX, height - 13);
        });
        ctx.textAlign = "left";
      }
      ctx.restore();
      chart.layout = null;
    }
  };

  // ---------------------------------------------------------------------------
  // 迷你走势线：适合列表行内嵌
  // ---------------------------------------------------------------------------

  function normalizeMiniValues(rawValues) {
    var values = [];
    if (!Array.isArray(rawValues)) {
      return values;
    }
    rawValues.forEach(function (item) {
      var value;
      if (item !== null && typeof item === "object") {
        value = item.y !== undefined ? item.y : (item.value !== undefined ? item.value : item.close);
      } else {
        value = item;
      }
      var number = toFiniteNumber(value);
      if (number !== null) {
        values.push(number);
      }
    });
    return values;
  }

  var miniImplementation = {
    render: function (chart, ctx, options, width, height, palette) {
      var values = normalizeMiniValues(options.values);
      if (values.length < 2) {
        drawCenteredEmpty(ctx, width, height, palette, "暂无数据");
        chart.layout = null;
        return;
      }
      var minValue = Math.min.apply(null, values);
      var maxValue = Math.max.apply(null, values);
      if (minValue === maxValue) {
        minValue -= 1;
        maxValue += 1;
      }
      var span = maxValue - minValue;
      var padding = span * 0.12;
      minValue -= padding;
      maxValue += padding;
      span = maxValue - minValue;
      var padX = Math.max(2, width * 0.012);
      var padY = Math.max(3, height * 0.12);
      var plotWidth = width - padX * 2;
      var plotHeight = height - padY * 2;
      var directionUp = values[values.length - 1] >= values[0];
      var color = typeof options.color === "string" ? options.color :
        (directionUp ? (typeof options.upColor === "string" ? options.upColor : UP_COLOR) :
          (typeof options.downColor === "string" ? options.downColor : DOWN_COLOR));
      var points = values.map(function (value, index) {
        return {
          x: padX + (index / Math.max(1, values.length - 1)) * plotWidth,
          y: padY + ((maxValue - value) / span) * plotHeight
        };
      });
      if (options.fill !== false) {
        var gradient = ctx.createLinearGradient(0, 0, 0, height);
        gradient.addColorStop(0, withAlpha(color, 0.28));
        gradient.addColorStop(1, withAlpha(color, 0.015));
        ctx.beginPath();
        ctx.moveTo(points[0].x, height - 1);
        points.forEach(function (point) {
          ctx.lineTo(point.x, point.y);
        });
        ctx.lineTo(points[points.length - 1].x, height - 1);
        ctx.closePath();
        ctx.fillStyle = gradient;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (var i = 1; i < points.length; i += 1) {
        ctx.lineTo(points[i].x, points[i].y);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke();
      var lastPoint = points[points.length - 1];
      ctx.beginPath();
      ctx.arc(lastPoint.x, lastPoint.y, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = withAlpha(color, 0.18);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(lastPoint.x, lastPoint.y, 2.1, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      chart.layout = null;
    }
  };

  // ---------------------------------------------------------------------------
  // 对外 API：仅挂载一个全局 window.QuantCharts
  // ---------------------------------------------------------------------------

  window.QuantCharts = {
    candles: function (canvas, options) {
      return new Chart(canvas, options, candlesImplementation).api;
    },
    line: function (canvas, options) {
      return new Chart(canvas, options, lineImplementation).api;
    },
    drawdown: function (canvas, options) {
      return new Chart(canvas, options, drawdownImplementation).api;
    },
    heatmap: function (canvas, options) {
      return new Chart(canvas, options, heatmapImplementation).api;
    },
    bars: function (canvas, options) {
      return new Chart(canvas, options, barsImplementation).api;
    },
    mini: function (canvas, values, options) {
      var settings = extend({}, options || {});
      settings.values = values;
      return new Chart(canvas, settings, miniImplementation).api;
    },
    version: VERSION
  };

}());
