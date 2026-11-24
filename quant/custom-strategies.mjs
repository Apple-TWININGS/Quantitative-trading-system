/**
 * 自定义策略沙箱加载器
 *
 * 用户把策略文件放进 strategies/ 目录，本模块负责：
 * 1. 在独立的 node:vm 上下文里求值策略源码（不提供 require / process / fs / import）；
 * 2. 校验策略结构（kind / name / params / prepare / decide）；
 * 3. 产出两份结果：definition（含真实函数，交给回测引擎）与 meta（纯数据，交给前端 / AI）。
 *
 * 策略文件内容是一个表达式，求值结果就是策略对象；也接受
 * module.exports = { ... } 与 exports.default = { ... } 两种写法。
 *
 * 安全边界说明：
 * - 沙箱是“防手滑”而不是“防恶意”的隔离：它拿不到文件系统、进程、网络和模块加载能力；
 * - 沙箱里只有 api、受限 console 与语言内建（Math / JSON / Number / Array / Object / ...）；
 * - 求值有 800ms 超时，代码上限 200 KB，动态 import(...) 在加载阶段直接拒绝。
 */
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";

import { sma, ema, rsi, boll, macd, atr, highest, lowest, crossOver, crossUnder } from "./indicators.mjs";
import { factorValue } from "./factors.mjs";

/* ============================================================
   1. 常量
   ============================================================ */

// 策略源码上限：200 KB
const MAX_CODE_BYTES = 200 * 1024;
// 求值超时：800ms
const EVAL_TIMEOUT_MS = 800;
// warnings 上限与单条长度上限
const MAX_WARNINGS = 50;
const MAX_WARNING_TEXT = 200;
// name / description 上限
const MAX_NAME_LENGTH = 40;
const MAX_DESCRIPTION_LENGTH = 500;
// kind 与参数 key 的命名规则
const KIND_PATTERN = /^[a-z][a-z0-9_]{2,40}$/u;
const PARAM_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*$/u;
// 内置策略占用的 kind，自定义策略不得重名
const BUILTIN_KINDS = Object.freeze([
  "buy_hold",
  "ma_cross",
  "rsi_reversal",
  "boll_breakout",
  "momentum_rank",
  "macd_trend",
  "channel_breakout",
  "factor_rank",
]);
// 被视为策略文件的扩展名
const STRATEGY_EXTENSIONS = Object.freeze([".js", ".mjs"]);
// 沙箱里保存引导对象的全局名
const SANDBOX_KEY = "__dsh_custom_strategy_sandbox__";
const DEFAULT_FILENAME = "custom-strategy.js";
const TIMEOUT_MESSAGE = "策略初始化超时（超过 800ms）：请检查策略代码里是否有死循环或过重的初始化计算";

/* ============================================================
   2. 通用工具
   ============================================================ */

// 把未知值转成可读的错误文本，永不抛异常
function describeError(error) {
  try {
    if (error && typeof error === "object") {
      if (typeof error.message === "string" && error.message !== "") {
        return error.message.length > 300 ? error.message.slice(0, 300) : error.message;
      }
      return String(error);
    }
    const text = String(error);
    return text.length > 300 ? text.slice(0, 300) : text;
  } catch {
    return "未知错误";
  }
}

// 追加一条 warning：单条截断 200 字，总数最多 50 条
function pushWarning(warnings, message) {
  if (!Array.isArray(warnings) || warnings.length >= MAX_WARNINGS) return false;
  let text = typeof message === "string" ? message : describeError(message);
  if (text.length > MAX_WARNING_TEXT) text = text.slice(0, MAX_WARNING_TEXT);
  warnings.push(text);
  return true;
}

// 判断是否为 vm 超时错误；只认 Node 的超时错误码与固定提示，避免误判用户异常
function isTimeoutError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return true;
  return typeof error.message === "string" && /Script execution timed out/u.test(error.message);
}

// thenable 判定（用于识别策略误返回 Promise）
function isThenable(value) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  try {
    return typeof value.then === "function";
  } catch {
    return false;
  }
}

/* ============================================================
   3. 沙箱 API
   ============================================================ */

// 把数值限制在 [min, max]；非法输入返回有限数，保证纯函数不抛异常
function clamp(value, min, max) {
  const lowCandidate = Number.isFinite(min) ? min : -Infinity;
  const highCandidate = Number.isFinite(max) ? max : Infinity;
  const low = Math.min(lowCandidate, highCandidate);
  const high = Math.max(lowCandidate, highCandidate);
  const input = Number.isFinite(value) ? value : 0;
  return Math.min(high, Math.max(low, input));
}

// 相对变化率：(value - base) / base；base 为 0 或任一参数非有限数时返回 null
function pctChange(value, base) {
  if (!Number.isFinite(value) || !Number.isFinite(base) || base === 0) return null;
  const change = (value - base) / base;
  return Number.isFinite(change) ? change : null;
}

/**
 * 构造给自定义策略使用的只读 API。
 * 前 8 个指标与 crossOver / crossUnder 直接复用 indicators.mjs，factorValue 复用 factors.mjs，
 * clamp / pctChange 为沙箱专用小工具。返回对象被冻结，策略代码无法增删改。
 */
export function createSandboxApi() {
  return Object.freeze({
    sma,
    ema,
    rsi,
    boll,
    macd,
    atr,
    highest,
    lowest,
    crossOver,
    crossUnder,
    factorValue,
    clamp,
    pctChange,
  });
}

/* ============================================================
   4. 沙箱引导代码（在 vm 上下文里执行）
   ============================================================ */

// 这段代码在沙箱里执行：包装 api（返回沙箱 realm 的副本）、限制 console、安装 module / exports，
// 并暴露 setValue / resolveStrategy 供宿主读取“快照”。所有属性读取都发生在 vm 超时保护范围内。
const SANDBOX_BOOT_SOURCE = `(function installCustomStrategySandbox(hostApi, consoleSink) {
  "use strict";
  var globalObject = globalThis;
  var defineProperty = Object.defineProperty;
  var freeze = Object.freeze;
  var isArray = Array.isArray;
  var isFiniteNumber = Number.isFinite;
  var keys = Object.keys;
  var jsonStringify = JSON.stringify;
  var maxConsoleLines = 50;

  // 把宿主函数返回的数组 / 普通对象复制成沙箱自己的对象，避免宿主 realm 的对象泄漏给策略
  function copyValue(value, depth) {
    if (depth > 6) return null;
    if (isArray(value)) {
      var list = [];
      for (var i = 0; i < value.length; i += 1) list.push(copyValue(value[i], depth + 1));
      return list;
    }
    if (value !== null && typeof value === "object") {
      var plain = {};
      var names = keys(value);
      for (var j = 0; j < names.length; j += 1) plain[names[j]] = copyValue(value[names[j]], depth + 1);
      return plain;
    }
    return value;
  }

  // 冻结的只读 api：每个函数都是沙箱自己的函数，返回值也复制到沙箱 realm
  var api = {};
  (function buildApi() {
    var names = keys(hostApi);
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      var hostFunction = hostApi[name];
      if (typeof hostFunction !== "function") continue;
      api[name] = (function (callable) {
        return function () {
          var args = [];
          for (var j = 0; j < arguments.length; j += 1) args.push(arguments[j]);
          return copyValue(callable.apply(undefined, args), 0);
        };
      })(hostFunction);
    }
  })();
  freeze(api);

  // 把 console 输出格式化成字符串后交给宿主收集，最多 50 条
  function describeValue(value) {
    if (typeof value === "string") return value;
    try {
      if (value !== null && typeof value === "object") {
        if (value instanceof Error) {
          return typeof value.message === "string" && value.message !== "" ? value.message : String(value);
        }
        var text = jsonStringify(value);
        if (text !== undefined) return text;
      }
      return String(value);
    } catch (error) {
      return "[无法显示的值]";
    }
  }
  var consoleLines = 0;
  function printLine() {
    if (consoleLines >= maxConsoleLines) return;
    consoleLines += 1;
    var parts = [];
    for (var i = 0; i < arguments.length; i += 1) parts.push(describeValue(arguments[i]));
    try {
      consoleSink(parts.join(" "));
    } catch (error) {
      // 收集失败不能影响策略本身
    }
  }
  var sandboxConsole = freeze({ log: printLine, warn: printLine, error: printLine });

  // 读取一个属性：getter 抛错时记录下来，而不是让整个校验崩掉
  function readProperty(target, key) {
    try {
      return { ok: true, value: target[key] };
    } catch (error) {
      return { ok: false, error: describeValue(error) };
    }
  }

  function typeOf(value) {
    if (value === null) return "null";
    return typeof value;
  }

  var STRING_FIELDS = ["key", "label", "type"];
  var NUMBER_FIELDS = ["default", "min", "max", "step"];

  // 单个参数声明的快照：只保留基本类型，宿主读取时不会触发任何用户代码
  function snapshotParam(list, index) {
    var info = { readError: null, itemType: "undefined", isObject: false, fields: {} };
    var read = readProperty(list, index);
    if (!read.ok) {
      info.itemType = "throw";
      info.readError = read.error;
      return info;
    }
    var item = read.value;
    info.itemType = typeOf(item);
    info.isObject = item !== null && typeof item === "object" && !isArray(item);
    if (!info.isObject) return info;
    for (var i = 0; i < STRING_FIELDS.length; i += 1) {
      var name = STRING_FIELDS[i];
      var fieldRead = readProperty(item, name);
      if (!fieldRead.ok) {
        info.readError = info.readError === null ? name + " 读取失败：" + fieldRead.error : info.readError;
        info.fields[name] = { type: "throw", text: "" };
        continue;
      }
      info.fields[name] = {
        type: typeOf(fieldRead.value),
        text: typeof fieldRead.value === "string" ? fieldRead.value : "",
      };
    }
    for (var j = 0; j < NUMBER_FIELDS.length; j += 1) {
      var numberName = NUMBER_FIELDS[j];
      var numberRead = readProperty(item, numberName);
      if (!numberRead.ok) {
        info.readError = info.readError === null ? numberName + " 读取失败：" + numberRead.error : info.readError;
        info.fields[numberName] = { type: "throw", present: true, number: null };
        continue;
      }
      var raw = numberRead.value;
      info.fields[numberName] = {
        type: typeOf(raw),
        present: raw !== undefined,
        number: typeof raw === "number" && isFiniteNumber(raw) ? raw : null,
      };
    }
    return info;
  }

  // 策略定义的快照：kind / name / description / params / prepare / decide 全部在这里读出，
  // 之后宿主只访问快照上的普通属性，不会再执行策略代码。
  function snapshotDefinition(definition) {
    var info = {
      valueType: typeOf(definition),
      isObject: false,
      readError: null,
      kind: { type: "undefined", text: "" },
      name: { type: "undefined", text: "" },
      description: { type: "undefined", text: "" },
      params: { type: "undefined", isArray: false, length: 0, items: [] },
      prepare: { type: "undefined", value: null },
      decide: { type: "undefined", value: null },
    };
    info.isObject = definition !== null && typeof definition === "object" && !isArray(definition);
    if (!info.isObject) return info;

    var TEXT_FIELDS = ["kind", "name", "description"];
    for (var i = 0; i < TEXT_FIELDS.length; i += 1) {
      var name = TEXT_FIELDS[i];
      var read = readProperty(definition, name);
      if (!read.ok) {
        info.readError = info.readError === null ? name + " 读取失败：" + read.error : info.readError;
        continue;
      }
      info[name] = {
        type: typeOf(read.value),
        text: typeof read.value === "string" ? read.value : "",
      };
    }

    var paramsRead = readProperty(definition, "params");
    if (!paramsRead.ok) {
      info.readError = info.readError === null ? "params 读取失败：" + paramsRead.error : info.readError;
    } else {
      var rawParams = paramsRead.value;
      info.params.type = typeOf(rawParams);
      if (isArray(rawParams)) {
        info.params.isArray = true;
        var length = rawParams.length;
        info.params.length = typeof length === "number" && isFiniteNumber(length) ? length : 0;
        for (var j = 0; j < info.params.length; j += 1) info.params.items.push(snapshotParam(rawParams, j));
      }
    }

    var FUNCTION_FIELDS = ["prepare", "decide"];
    for (var k = 0; k < FUNCTION_FIELDS.length; k += 1) {
      var functionName = FUNCTION_FIELDS[k];
      var functionRead = readProperty(definition, functionName);
      if (!functionRead.ok) {
        info.readError = info.readError === null ? functionName + " 读取失败：" + functionRead.error : info.readError;
        continue;
      }
      info[functionName] = {
        type: typeOf(functionRead.value),
        value: typeof functionRead.value === "function" ? functionRead.value : null,
      };
    }
    return info;
  }

  // module.exports / exports.default / 表达式求值结果 三种来源的取值优先级
  var moduleObject = { exports: {} };
  var initialExports = moduleObject.exports;
  var slot = { value: undefined };
  function setValue(value) {
    slot.value = value;
  }
  function pick() {
    if (slot.value !== undefined) return slot.value;
    if (moduleObject.exports !== initialExports) return moduleObject.exports;
    if (initialExports !== null && initialExports !== undefined && initialExports.default !== undefined) {
      return initialExports.default;
    }
    return undefined;
  }
  function resolveStrategy() {
    try {
      return { failed: false, error: null, snapshot: snapshotDefinition(pick()) };
    } catch (error) {
      return { failed: true, error: describeValue(error), snapshot: null };
    }
  }

  var service = { api: api, setValue: setValue, resolveStrategy: resolveStrategy };
  freeze(service);
  defineProperty(globalObject, "${SANDBOX_KEY}", {
    value: service,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  globalObject.api = api;
  globalObject.console = sandboxConsole;
  globalObject.module = moduleObject;
  globalObject.exports = initialExports;
  return service;
})`;

/* ============================================================
   5. 动态 import 检测
   ============================================================ */

// 把注释与字符串内容替换成空格，只保留可能的代码，避免把注释里的 import( 当成真代码
function stripNonCode(source) {
  let out = "";
  let index = 0;
  const length = source.length;
  // 状态：code 代码 / line 行注释 / block 块注释 / single 单引号 / double 双引号 / template 模板
  let state = "code";
  // 模板插值栈：记录每层 ${ 里的大括号深度
  const templateStack = [];

  while (index < length) {
    const char = source[index];
    const next = source[index + 1];
    if (state === "code") {
      if (char === "/" && next === "/") {
        state = "line";
        index += 2;
        out += " ";
        continue;
      }
      if (char === "/" && next === "*") {
        state = "block";
        index += 2;
        out += " ";
        continue;
      }
      if (char === "\"") {
        state = "double";
        index += 1;
        out += " ";
        continue;
      }
      if (char === "'") {
        state = "single";
        index += 1;
        out += " ";
        continue;
      }
      if (char === "`") {
        state = "template";
        index += 1;
        out += " ";
        continue;
      }
      if (char === "{") {
        if (templateStack.length > 0) templateStack[templateStack.length - 1] += 1;
        out += char;
        index += 1;
        continue;
      }
      if (char === "}") {
        if (templateStack.length > 0 && templateStack[templateStack.length - 1] === 0) {
          templateStack.pop();
          state = "template";
          index += 1;
          out += " ";
          continue;
        }
        if (templateStack.length > 0) templateStack[templateStack.length - 1] -= 1;
        out += char;
        index += 1;
        continue;
      }
      out += char;
      index += 1;
      continue;
    }
    if (state === "line") {
      if (char === "\n") {
        state = "code";
        out += "\n";
      }
      index += 1;
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        state = "code";
        index += 2;
        out += " ";
      } else {
        index += 1;
      }
      continue;
    }
    if (state === "template") {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "`") {
        state = "code";
        index += 1;
        out += " ";
        continue;
      }
      if (char === "$" && next === "{") {
        templateStack.push(0);
        state = "code";
        index += 2;
        out += " ";
        continue;
      }
      index += 1;
      continue;
    }
    // 单引号 / 双引号字符串
    if (char === "\\") {
      index += 2;
      continue;
    }
    if ((state === "double" && char === "\"") || (state === "single" && char === "'")) {
      state = "code";
      index += 1;
      out += " ";
      continue;
    }
    index += 1;
  }
  return out;
}

// 找到动态 import(...) 所在行号；没有返回 0。vm 里的动态 import 会异步拒绝并可能让进程崩溃，所以直接拒绝。
function findDynamicImport(code) {
  if (typeof code !== "string" || code.indexOf("import") < 0) return 0;
  const codeOnly = stripNonCode(code);
  const match = /(?<![\w$.#])import\s*\(/u.exec(codeOnly);
  if (!match) return 0;
  return codeOnly.slice(0, match.index).split("\n").length;
}

/* ============================================================
   6. 快照校验
   ============================================================ */

// 读取参数声明里的字符串字段
function textFieldOf(item, name) {
  const field = item && item.fields ? item.fields[name] : null;
  if (!field || typeof field !== "object") return { type: "undefined", text: "" };
  return {
    type: typeof field.type === "string" ? field.type : "undefined",
    text: typeof field.text === "string" ? field.text : "",
  };
}

// 读取参数声明里的数值字段
function numberFieldOf(item, name) {
  const field = item && item.fields ? item.fields[name] : null;
  if (!field || typeof field !== "object") return { type: "undefined", present: false, number: null };
  return {
    type: typeof field.type === "string" ? field.type : "undefined",
    present: field.present === true,
    number: typeof field.number === "number" ? field.number : null,
  };
}

// 校验参数声明，返回可序列化的参数数组；错误写进 errors，提醒写进 warnings
function validateParamsSnapshot(params, warnings, errors) {
  const sanitized = [];
  if (!params || params.isArray !== true) return sanitized;
  const items = params.items;
  const count = typeof params.length === "number" && Number.isFinite(params.length) ? params.length : 0;
  const seenKeys = new Set();
  for (let i = 0; i < count; i += 1) {
    const item = items[i];
    if (!item || typeof item !== "object") {
      errors.push(`params[${i}] 必须是对象`);
      continue;
    }
    if (typeof item.readError === "string" && item.readError !== "") {
      errors.push(`params[${i}] 读取失败：${item.readError}`);
    }
    if (item.itemType !== "object" || item.isObject !== true) {
      errors.push(`params[${i}] 必须是对象`);
      continue;
    }

    const keyField = textFieldOf(item, "key");
    const key = keyField.text;
    let keyOk = true;
    if (keyField.type !== "string" || key === "") {
      errors.push(`params[${i}].key 必须是非空字符串`);
      keyOk = false;
    } else if (!PARAM_KEY_PATTERN.test(key)) {
      errors.push(`params[${i}].key 非法：${key}（需字母开头，只含字母、数字、下划线）`);
      keyOk = false;
    } else if (seenKeys.has(key)) {
      pushWarning(warnings, `params 里 key 重复：${key}，请改成唯一的 key`);
    } else {
      seenKeys.add(key);
    }

    const defaultField = numberFieldOf(item, "default");
    const defaultValue = defaultField.number;
    if (defaultField.type !== "number" || defaultValue === null) {
      errors.push(`params[${i}]（${key || "?"}）的 default 必须是有限数`);
    }

    const minField = numberFieldOf(item, "min");
    const maxField = numberFieldOf(item, "max");
    let min = null;
    let max = null;
    if (minField.present) {
      if (minField.type !== "number" || minField.number === null) {
        errors.push(`params[${i}]（${key || "?"}）的 min 必须是有限数`);
      } else {
        min = minField.number;
      }
    }
    if (maxField.present) {
      if (maxField.type !== "number" || maxField.number === null) {
        errors.push(`params[${i}]（${key || "?"}）的 max 必须是有限数`);
      } else {
        max = maxField.number;
      }
    }
    if (min !== null && max !== null && min > max) {
      errors.push(`params[${i}]（${key || "?"}）的 min 不能大于 max`);
    }
    if (defaultValue !== null) {
      if (min !== null && defaultValue < min) {
        errors.push(`params[${i}]（${key || "?"}）的 default 小于 min`);
      }
      if (max !== null && defaultValue > max) {
        errors.push(`params[${i}]（${key || "?"}）的 default 大于 max`);
      }
    }

    const stepField = numberFieldOf(item, "step");
    let step = 1;
    if (stepField.present) {
      if (stepField.type !== "number" || stepField.number === null || stepField.number <= 0) {
        pushWarning(warnings, `params[${i}]（${key || "?"}）的 step 非法，已按 1 处理`);
      } else {
        step = stepField.number;
      }
    }

    const labelField = textFieldOf(item, "label");
    let label = labelField.text;
    if (labelField.type !== "string" && labelField.type !== "undefined") {
      pushWarning(warnings, `params[${i}] 的 label 不是字符串，已用 key 代替`);
      label = "";
    }
    if (label.trim() === "") label = key || `参数${i}`;

    const typeField = textFieldOf(item, "type");
    if (typeField.type !== "undefined" && (typeField.type !== "string" || typeField.text !== "number")) {
      pushWarning(warnings, `params[${i}]（${key || "?"}）的 type 只支持 number，已按 number 处理`);
    }

    if (!keyOk) continue;
    const param = { key, label, type: "number", default: defaultValue };
    if (min !== null) param.min = min;
    if (max !== null) param.max = max;
    param.step = step;
    sanitized.push(param);
  }
  return sanitized;
}

// 校验快照，返回 { meta, prepare, decide, api } 或 null（errors 非空时一定返回 null）
function validateSnapshot(snapshot, warnings, errors, api) {
  if (!snapshot || snapshot.isObject !== true) {
    const actual = snapshot && typeof snapshot.valueType === "string" ? snapshot.valueType : "unknown";
    errors.push(`策略文件必须返回一个对象（当前得到 ${actual}）：请写成 ({ ... }) 或 module.exports = { ... }`);
    return null;
  }
  if (typeof snapshot.readError === "string" && snapshot.readError !== "") {
    errors.push(`读取策略定义失败：${snapshot.readError}`);
  }

  // kind
  const kindField = snapshot.kind && typeof snapshot.kind === "object" ? snapshot.kind : { type: "undefined", text: "" };
  let kind = null;
  if (kindField.type !== "string") {
    errors.push("kind 必须是字符串");
  } else {
    kind = kindField.text;
    if (!KIND_PATTERN.test(kind)) {
      errors.push(`kind 格式非法：${kind}（需小写字母开头、3~41 位小写字母/数字/下划线）`);
    } else if (BUILTIN_KINDS.includes(kind)) {
      errors.push(`kind 与内置策略重名：${kind} 已被内置策略占用，请换一个`);
    }
  }

  // name
  const nameField = snapshot.name && typeof snapshot.name === "object" ? snapshot.name : { type: "undefined", text: "" };
  let name = "";
  if (nameField.type !== "string") {
    errors.push("name 必须是字符串");
  } else {
    name = nameField.text.trim();
    if (name === "") errors.push("name 不能为空");
    else if (name.length > MAX_NAME_LENGTH) errors.push(`name 过长：${name.length} 字，上限 ${MAX_NAME_LENGTH} 字`);
  }

  // description
  let description = "";
  const descriptionField =
    snapshot.description && typeof snapshot.description === "object"
      ? snapshot.description
      : { type: "undefined", text: "" };
  if (descriptionField.type === "string") {
    description = descriptionField.text.trim();
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      errors.push(`description 过长：${description.length} 字，上限 ${MAX_DESCRIPTION_LENGTH} 字`);
    }
  } else if (descriptionField.type !== "undefined" && descriptionField.type !== "null") {
    errors.push("description 必须是字符串");
  }

  // params
  let params = [];
  const paramsField =
    snapshot.params && typeof snapshot.params === "object"
      ? snapshot.params
      : { type: "undefined", isArray: false, length: 0, items: [] };
  if (paramsField.type !== "undefined") {
    if (paramsField.type === "null") {
      errors.push("params 必须是数组（收到 null）");
    } else if (paramsField.isArray !== true) {
      errors.push(`params 必须是数组（收到 ${paramsField.type}）`);
    } else {
      params = validateParamsSnapshot(paramsField, warnings, errors);
    }
  }

  // prepare
  const prepareField =
    snapshot.prepare && typeof snapshot.prepare === "object"
      ? snapshot.prepare
      : { type: "undefined", value: null };
  if (prepareField.type !== "undefined" && prepareField.type !== "function") {
    errors.push("prepare 若存在必须是函数");
  }

  // decide
  const decideField =
    snapshot.decide && typeof snapshot.decide === "object" ? snapshot.decide : { type: "undefined", value: null };
  if (decideField.type !== "function" || typeof decideField.value !== "function") {
    errors.push("decide 函数缺失：策略必须提供 decide(ctx, prepared, params, state)");
  }

  if (errors.length > 0) return null;
  return {
    meta: {
      kind,
      name,
      description,
      params: params.map((item) => ({ ...item })),
    },
    prepare: typeof prepareField.value === "function" ? prepareField.value : null,
    decide: decideField.value,
    api,
  };
}

/* ============================================================
   7. 沙箱求值
   ============================================================ */

// 去掉文件末尾的分号、空白与说明性注释，得到“表达式候选”
function toExpressionCode(code) {
  let text = code.trim();
  const trailingComment = /(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)[\s;]*$/u;
  for (let guard = 0; guard < 20; guard += 1) {
    const before = text;
    text = text.replace(/[\s;]+$/u, "");
    if (trailingComment.test(text)) text = text.replace(trailingComment, "");
    text = text.replace(/[\s;]+$/u, "");
    if (text === before) break;
  }
  return text;
}

// 在独立上下文里求值策略源码，返回 { ok, snapshot, api } 或 { ok:false, error }
function evaluateInSandbox(code, options, warnings) {
  const filename = typeof options.filename === "string" && options.filename !== "" ? options.filename : DEFAULT_FILENAME;
  const context = vm.createContext(Object.create(null));

  // 1) 引导：安装 api / console / module / exports 与快照工具
  let service;
  try {
    const bootFactory = new vm.Script(SANDBOX_BOOT_SOURCE, { filename: "custom-strategy-sandbox-boot.js" }).runInContext(
      context,
      { timeout: EVAL_TIMEOUT_MS }
    );
    service = bootFactory(createSandboxApi(), (text) => pushWarning(warnings, text));
  } catch (error) {
    if (isTimeoutError(error)) return { ok: false, error: TIMEOUT_MESSAGE };
    return { ok: false, error: `初始化策略沙箱失败：${describeError(error)}` };
  }

  // 2) 优先按“表达式”求值：({ ... })、module.exports = {...}、exports.default = {...} 都能直接求值
  const resolveSnippet = `${SANDBOX_KEY}.resolveStrategy();`;
  const expressionCode = toExpressionCode(code);
  const expressionSource = `${SANDBOX_KEY}.setValue(\n(\n${expressionCode}\n)\n);\n${resolveSnippet}`;
  let script = null;
  try {
    script = new vm.Script(expressionSource, { filename });
  } catch {
    script = null;
  }

  // 3) 表达式形式不成立时退回“语句”形式：支持先声明再 module.exports / exports.default
  if (script === null) {
    const programSource = `{\n${code}\n;\n}\n;${resolveSnippet}`;
    try {
      script = new vm.Script(programSource, { filename });
    } catch (error) {
      return {
        ok: false,
        error: `策略代码语法错误：${describeError(error)}。文件内容必须是一个表达式（例如 ({ ... })）或 module.exports = { ... }`,
      };
    }
  }

  // 4) 执行并读取快照（读取动作也在超时保护内）
  try {
    const resolved = script.runInContext(context, { timeout: EVAL_TIMEOUT_MS });
    if (resolved && resolved.failed === true) {
      const reason = typeof resolved.error === "string" && resolved.error !== "" ? resolved.error : "未知错误";
      return { ok: false, error: `策略初始化失败：${reason}` };
    }
    const snapshot = resolved && typeof resolved === "object" ? resolved.snapshot : null;
    if (!snapshot || typeof snapshot !== "object") {
      return { ok: false, error: "策略初始化失败：无法读取策略对象" };
    }
    return { ok: true, snapshot, api: service.api };
  } catch (error) {
    if (isTimeoutError(error)) return { ok: false, error: TIMEOUT_MESSAGE };
    return { ok: false, error: `策略初始化失败：${describeError(error)}` };
  }
}

/* ============================================================
   8. definition 构造
   ============================================================ */

// 由快照校验结果构造供引擎调用的 definition：带真实函数、参数为普通对象
function buildDefinition(checked) {
  const meta = checked.meta;
  const sandboxDecide = checked.decide;
  const sandboxPrepare = checked.prepare;
  const sandboxApi = checked.api;
  const params = meta.params.map((item) => ({ ...item }));
  return {
    kind: meta.kind,
    name: meta.name,
    description: meta.description,
    supportsMulti: true,
    params,
    // prepare 只调用一次；没有写 prepare 的策略返回空对象，保证引擎无脑调用也安全
    prepare(input) {
      if (typeof sandboxPrepare !== "function") return {};
      const payload = input && typeof input === "object" ? Object.assign({}, input) : {};
      payload.api = sandboxApi;
      return sandboxPrepare(payload);
    },
    // decide 直接转发给沙箱函数，异常交给 safeDecide 兜底
    decide(ctx, prepared, paramsValue, state) {
      return sandboxDecide(ctx, prepared, paramsValue, state);
    },
  };
}

/* ============================================================
   9. 对外接口
   ============================================================ */

/**
 * 校验一段策略源码。
 *
 * @param {string} code 策略源码（表达式 / module.exports = {...} / exports.default = {...}）
 * @param {{ filename?: string }} [options] 仅用于错误信息里的文件名
 * @returns {{ ok: boolean, errors: string[], warnings: string[], definition: object|null, meta: object|null }}
 */
export function validateStrategyCode(code, options = {}) {
  const warnings = [];
  const errors = [];
  const optionsObject = options && typeof options === "object" ? options : {};
  const failure = () => ({ ok: false, errors, warnings, definition: null, meta: null });

  try {
    if (typeof code !== "string") {
      errors.push("策略代码必须是字符串");
      return failure();
    }
    if (code.trim() === "") {
      errors.push("策略代码为空");
      return failure();
    }
    // 用 UTF-8 字节数计量，中文注释也算进 200 KB 上限
    const bytes = Buffer.byteLength(code, "utf8");
    if (bytes > MAX_CODE_BYTES) {
      errors.push(`策略代码过大：约 ${Math.ceil(bytes / 1024)} KB（${bytes} 字节），上限 200 KB`);
      return failure();
    }

    // 动态 import 会绕过 vm 超时并异步拒绝，直接在加载阶段拒绝
    const importLine = findDynamicImport(code);
    if (importLine > 0) {
      errors.push(`沙箱不允许使用 import：策略代码不能加载外部模块（第 ${importLine} 行）`);
      return failure();
    }

    const evaluated = evaluateInSandbox(code, optionsObject, warnings);
    if (!evaluated.ok) {
      errors.push(evaluated.error);
      return failure();
    }

    const checked = validateSnapshot(evaluated.snapshot, warnings, errors, evaluated.api);
    if (checked === null || errors.length > 0) return failure();

    const definition = buildDefinition(checked);
    return { ok: true, errors, warnings, definition, meta: checked.meta };
  } catch (error) {
    errors.push(`校验策略代码失败：${describeError(error)}`);
    return { ok: false, errors, warnings, definition: null, meta: null };
  }
}

/**
 * 读取并校验一个策略文件。
 *
 * @param {string} filePath 策略文件路径
 * @returns {{ ok: boolean, errors: string[], warnings: string[], definition: object|null, mtimeMs: number|null, file: string }}
 */
export function loadStrategyFile(filePath) {
  const file = typeof filePath === "string" ? filePath : "";
  const errors = [];
  const warnings = [];
  const fail = (message, mtimeMs = null) => {
    if (message) errors.push(message);
    return { ok: false, errors, warnings, definition: null, mtimeMs, file };
  };
  try {
    if (file === "") return fail("策略文件路径不能为空");

    let stat;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      return fail(`读取策略文件失败：${describeError(error)}`);
    }
    if (!stat || typeof stat.isFile !== "function" || !stat.isFile()) {
      return fail(`不是普通文件：${file}`);
    }
    const mtimeMs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;

    let code;
    try {
      code = fs.readFileSync(file, "utf8");
    } catch (error) {
      return fail(`读取策略文件失败：${describeError(error)}`, mtimeMs);
    }
    if (typeof code !== "string") return fail("策略文件内容读取失败", mtimeMs);

    const result = validateStrategyCode(code, { filename: file });
    return {
      ok: result.ok,
      errors: result.errors,
      warnings: result.warnings,
      definition: result.definition,
      mtimeMs,
      file,
    };
  } catch (error) {
    return fail(`加载策略文件失败：${describeError(error)}`);
  }
}

/**
 * 扫描策略目录，逐个加载 .js / .mjs 文件；目录不存在时返回空数组。
 *
 * @param {string} dir 策略目录
 * @returns {Array<{ file: string, basename: string, ok: boolean, errors: string[], warnings: string[], definition: object|null, mtimeMs: number|null }>}
 */
export function scanStrategyDir(dir) {
  try {
    if (typeof dir !== "string" || dir.trim() === "") return [];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const basenames = [];
    for (const entry of entries) {
      if (!entry || typeof entry.name !== "string") continue;
      let isFile = false;
      try {
        isFile = typeof entry.isFile === "function" ? entry.isFile() : false;
      } catch {
        isFile = false;
      }
      if (!isFile) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!STRATEGY_EXTENSIONS.includes(extension)) continue;
      basenames.push(entry.name);
    }
    basenames.sort();
    const results = [];
    for (const basename of basenames) {
      const file = path.join(dir, basename);
      const loaded = loadStrategyFile(file);
      results.push({
        file,
        basename,
        ok: loaded.ok,
        errors: loaded.errors,
        warnings: loaded.warnings,
        definition: loaded.definition,
        mtimeMs: loaded.mtimeMs,
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * 安全执行策略的 decide：捕获异常与非法返回值，任何情况下都不抛异常。
 *
 * @param {object} definition 策略定义（含 decide 函数）
 * @param {object} ctx 交易日上下文
 * @param {object} prepared prepare 的返回值
 * @param {object} params 参数对象
 * @param {object} state 跨交易日状态
 * @returns {{ weights: Record<string, number>, error: string|null }}
 */
export function safeDecide(definition, ctx, prepared, params, state) {
  const weights = {};
  try {
    if (!definition || typeof definition !== "object") {
      return { weights, error: "策略定义无效：definition 必须是对象" };
    }
    if (typeof definition.decide !== "function") {
      return { weights, error: "策略定义无效：缺少 decide 函数" };
    }

    const raw = definition.decide(ctx, prepared, params, state);

    // 策略误返回 Promise：不允许异步决策，顺手挂上空处理器，避免未处理的拒绝把进程带崩
    if (isThenable(raw)) {
      try {
        raw.then(
          () => {},
          () => {}
        );
      } catch {
        // 忽略 then 调用本身的异常
      }
      return { weights, error: "decide 不能返回 Promise：策略必须是同步函数" };
    }

    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { weights, error: "decide 必须返回 { secid: weight } 形式的对象" };
    }

    let entries;
    try {
      entries = Object.entries(raw);
    } catch (error) {
      return { weights, error: `读取 decide 返回值失败：${describeError(error)}` };
    }

    const dropped = [];
    for (const entry of entries) {
      const key = entry[0];
      const value = entry[1];
      // 防止 __proto__ 之类的键改写结果对象原型
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        dropped.push(key);
        continue;
      }
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        dropped.push(key);
        continue;
      }
      weights[key] = value;
    }

    if (dropped.length > 0) {
      const preview = dropped.slice(0, 5).join("、");
      const suffix = dropped.length > 5 ? " 等" : "";
      return { weights, error: `已丢弃 ${dropped.length} 个非法权重：${preview}${suffix}（权重必须是非负有限数）` };
    }
    return { weights, error: null };
  } catch (error) {
    return { weights: {}, error: `策略 decide 执行异常：${describeError(error)}` };
  }
}

/**
 * 返回一段可直接保存为 strategies/*.js 的示例策略源码（能通过 validateStrategyCode）。
 */
export function strategyTemplate() {
  return `// 自定义策略示例：20 日均线之上持有。
// 保存为 strategies/custom_ma_hold.js，程序扫描 strategies/ 目录时就会加载它。
//
// 文件内容是一个表达式，求值结果就是策略对象；
// 也可以写成 module.exports = { ... } 或 exports.default = { ... }。
({
  kind: "custom_ma_hold",
  name: "均线持有",
  description: "收盘价站上 N 日均线后持有、跌破均线离场；信号多于上限时按均线偏离度排序，只留最强的几只。",
  params: [
    { key: "window", label: "均线窗口", type: "number", default: 20, min: 2, max: 250, step: 1 },
    { key: "maxPositions", label: "最多持有只数", type: "number", default: 3, min: 1, max: 20, step: 1 }
  ],

  // prepare 在回测开始前只调用一次：把整段行情的指标一次算完，decide 里只做查表。
  // api 只在 prepare 里提供；如果 decide 也要用，可以放进返回值一起带走。
  prepare({ symbols, series, params, api }) {
    const window = api.clamp(Math.round(params.window || 20), 2, 250);
    const out = {};
    for (const secid of symbols) {
      out[secid] = api.sma(series[secid].close, window);
    }
    return out;
  },

  // decide 每个交易日收盘后调用，返回目标权重 { secid: weight }。
  decide(ctx, prepared, params) {
    const maxPositions = Math.max(1, Math.min(20, Math.round(params.maxPositions || 3)));
    const picks = [];
    for (const secid of ctx.symbols) {
      const j = ctx.idx(secid);
      if (j < 0) continue;
      const line = prepared[secid];
      if (!line) continue;
      const close = ctx.series(secid).close[j];
      const average = line[j];
      if (!Number.isFinite(close) || !Number.isFinite(average) || average <= 0) continue;
      if (close > average) picks.push({ secid, strength: close / average - 1 });
    }
    picks.sort((left, right) => right.strength - left.strength);
    const chosen = picks.slice(0, maxPositions);
    const out = {};
    if (chosen.length === 0) return out;
    const weight = 1 / chosen.length;
    for (const item of chosen) out[item.secid] = weight;
    return out;
  }
})`;
}

/**
 * 返回给 AI / 用户看的中文 API 说明。
 */
export function strategyDoc() {
  return `# 自定义策略 API 说明

## 一、文件与加载
- 策略文件放在项目的 strategies/ 目录里，一个文件一个策略，扩展名 .js（.mjs 也支持）。
- 文件内容是一个表达式，求值结果就是策略对象；也接受 module.exports = { ... } 与 exports.default = { ... }。
- 加载时在独立的 node:vm 上下文里求值：没有 require、process、fs、fetch、Buffer、setTimeout，也不能用 import(...)。
- 代码上限 200 KB；求值超时 800ms，超时或死循环会直接报错。

## 二、策略对象字段
- kind：必填，策略唯一 ID，正则 ^[a-z][a-z0-9_]{2,40}$，且不能与内置策略重名。
  内置策略：buy_hold、ma_cross、rsi_reversal、boll_breakout、momentum_rank、macd_trend、channel_breakout、factor_rank。
- name：必填，展示名，最多 40 字。
- description：可选，说明文字，最多 500 字。
- params：可选，参数声明数组，每项形如
  { key: "window", label: "窗口", type: "number", default: 20, min: 2, max: 250, step: 1 }。
  key 需匹配 ^[a-zA-Z][a-zA-Z0-9_]*$；default 必须是有限数；给了 min / max 时必须满足 min <= default <= max。
- prepare({ symbols, series, params, api })：可选，回测开始前调用一次，返回任意对象，作为 decide 的第二个参数。
- decide(ctx, prepared, params, state)：必填，每个交易日收盘后调用，返回目标权重对象。

## 三、prepare 的入参
- symbols：本次回测的标的代码数组。
- series：secid -> 行情对象，字段为 open / high / low / close / volume / amount，都是与交易日等长的数组，缺失值是 null。
- params：参数对象（已按声明补齐默认值）。
- api：只读指标 API（见第五节）。api 只在 prepare 里提供；decide 需要时可以把 api 放进返回值带走。

## 四、decide 的 ctx 字段
- ctx.date：当前交易日，字符串 YYYY-MM-DD。
- ctx.i：当前交易日在回测区间里的下标（从 0 开始）。
- ctx.symbols：本次回测的标的代码数组。
- ctx.params：参数对象。
- ctx.state：跨交易日的可变对象，可用来记录上次调仓日、持仓计数器等（每次回测从空对象开始）。
- ctx.series(secid)：返回该标的的行情对象 { open, high, low, close, volume, amount }。
- ctx.idx(secid)：返回该标的在当前交易日的下标；停牌或没有行情时返回 -1。
- ctx.currentWeights()：返回当前持仓的 { secid: 权重 } 快照。
- ctx.holdingWeight(secid)：返回当前该标的的持仓权重（0 到 1）。

## 五、可用 API
- api.sma(values, period) / api.ema / api.rsi：输入 number[]（可含 null），返回等长数组，无效位置为 null。
- api.boll(values, period, k)：返回 { mid, upper, lower, width }，每个字段都是等长数组。
- api.macd(values, fast, slow, signal)：返回 { dif, dea, hist }，每个字段都是等长数组。
- api.atr(bars, period)：bars 是 { high, low, close } 对象数组，返回等长数组（单位：价格）。
- api.highest(values, period) / api.lowest(values, period)：滚动最高 / 最低值，返回等长数组。
- api.crossOver(a, b) / api.crossUnder(a, b)：返回布尔数组；相等不算穿越，首个位置恒为 false。
- api.factorValue(spec, series, i)：单个标的的因子值，spec 例如 { type: "momentum", window: 20 }，返回 number 或 null。
- api.clamp(value, min, max)：把数值限制在 [min, max]，返回有限数。
- api.pctChange(value, base)：返回 (value - base) / base；base 为 0 或参数非有限数时返回 null。

## 六、decide 的返回格式
- 必须返回非 null 对象：{ "1.000001": 0.3, "0.000001": 0.3 }。键是 secid，值是目标权重。
- 权重必须是非负有限数；0 表示不持有，1 表示满仓；所有标的权重之和超过 1 时引擎会等比缩放。
- 返回空对象 {} 表示空仓。
- 返回 null、数组、Promise，或返回含 NaN / Infinity / 负数的键时，safeDecide 会拒绝或丢弃这些键，并给出 error 文本，不会让回测崩掉。
- 引擎按“信号日收盘算权重 -> 次日开盘价撮合”，策略不用关心手续费、滑点与 T+1。

## 七、沙箱与限制
- 沙箱是独立 JS 环境：除语言内建（Math、JSON、Number、Array、Object、String、Boolean、isFinite、isNaN 等）外，只额外提供 api 与受限 console。
- console.log / console.warn / console.error 的输出不会写到终端，而是收集进 warnings 数组：最多 50 条，每条最多 200 字。
- 没有 require、process、fs、fetch、Buffer、setTimeout，也不能用 import(...) 加载模块；策略不能读写文件、发网络请求或起定时器。
- prepare 抛异常会让这次回测失败；decide 抛异常会被 safeDecide 捕获并转成 error，不会中断回测。
- 性能建议：把指标计算放在 prepare 里一次算完，decide 只做查表；10 年 x 300 只标的也能跑得动。
- 可复现建议：不要依赖随机数与当前时间，同样的行情和历史应该给出同样的信号。

## 八、示例
把 strategyTemplate() 的返回值保存成 strategies/custom_ma_hold.js 即可直接使用：
${strategyTemplate()}`;
}
