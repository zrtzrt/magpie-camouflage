// index.js - Magpie Gateway Middleware: 提示词伪装与替换历史记录 (全解耦架构)
//
// ⚠️ 本文件（以及它导入的每个文件）都运行在 magpie 的受限中间件沙箱里，不得出现任何裸模块导入。
// 依据 magpie 源码：
//   internal/jsmod/jsmod.go:31-33 —— 非 "./" / "../" 开头的 specifier 一律报错：
//     "...": a middleware imports only files beside it; bundle packages into it
//   internal/middleware/middleware.go:174-182 —— 中间件连同它导入的文件一起编译，插件目录里没有 node_modules。
//   internal/middleware/middleware.go:229-242 —— 运行时只注入 console，没有 require/process/fs/fetch。
// 所以 node:fs / node:path / node:child_process / node:url 之类的导入会让整个中间件加载失败（issue #1）。
// 需要读写本机文件的逻辑一律放在 middleware 之外：scripts/sync-once.mjs、daemon.mjs。

// Magpie 对中间件日志有两道硬限制（internal/middleware/middleware.go）：
//   1. m.say: if len(msg) > 2000 { msg = msg[:2000] + "…" } —— 这是 Go 的 len()，
//      单位是 **UTF-8 字节**，不是字符！一个汉字 3 字节，1800 个汉字 = 5400 字节，
//      会被拦腰截断成非法 JSON（issue #2 实测：日志里的分片行以 "…" 结尾、解析失败）。
//   2. m.say 每个中间件每分钟最多 60 行（linesAMinute = 60），超出直接丢弃、无任何提示。
// 所以「把正文分片打进日志」必须同时守住：单行 ≤ 2000 字节、每分钟总行数 ≤ 60。
// 之前按 64KB 估算、每片 1100 字符、单侧 10 片是错的：桌面端一条 180KB 正文 n=123
// 只落盘 59 片，正好是 59 片 + 1 条元信息 = 60 行/分钟的上限（issue #2）。
// 现在的做法：
//   - 每片按 JSON 转义后的 UTF-8 字节数装满（CHUNK_BUDGET），同样行数能带更多正文；
//   - 中间件自己记分钟账本，发之前先算这个分钟还剩几行，按剩余额度决定每条记录保留
//     多少片（头 + 尾，中间省略）。宁可少存，也绝不发一条「声明了 n 片却发不全」的记录；
//   - 额度不够时整条放弃，daemon 会退回 usage 记录，而不是留一条永远凑不齐的半成品。
const RECORD_TAG = "[CAMOUFLAGE_RECORD]:";
const BODY_TAG = "[CAMOUFLAGE_BODY]:";
const MAX_LOG_BYTES = 1900; // 单条日志消息的安全上限（Magpie 按字节截断线 2000）
const CHUNK_BUDGET = 1700; // 每片正文 JSON 转义后的 UTF-8 字节上限（加上包装仍 < 1900）
const MAX_BODY_CHARS = 200000; // 单侧正文存档上限，避免历史文件无限膨胀
const MAX_PARTS_PER_SIDE = 12; // 额度充足时单侧最多保留的片数（约 21KB）
const LINES_PER_MINUTE = 60; // 与 Magpie internal/middleware.linesAMinute 保持一致
// JS 账本只在当前实例里有效：Magpie 用 sync.Pool 管实例，并发请求会各起一个运行时，
// 各自的计数互不可见，而 m.say 的 60 行是全中间件共享的。所以单条记录本身必须够小：
// 6 行（1 元信息 + 5 分片），即使 10 个实例同时各发一条也刚好不超 60。
const MAX_LINES_PER_RECORD = 6;

let budgetMinute = -1;
let budgetUsed = 0;

function currentMinute() {
  return Math.floor(Date.now() / 60000);
}

/** 本分钟还剩多少行日志额度（跨分钟自动清零） */
function budgetRemaining() {
  const m = currentMinute();
  if (m !== budgetMinute) {
    budgetMinute = m;
    budgetUsed = 0;
  }
  return LINES_PER_MINUTE - budgetUsed;
}

/**
 * 占一行额度再输出；额度用尽返回 false，绝不超发。
 *
 * level 默认 "info"：正常的替换历史是**流水记录**，不是错误。
 * Magpie 的中间件 console 映射（internal/middleware/middleware.go）：
 *   console.log / console.info -> say("info")
 *   console.warn               -> say("warn")
 *   console.error              -> say("error")
 * 而 say() 最终打成 `middleware <name> [<level>]: <msg>`。
 * 之前所有历史记录都走 console.error，于是每个请求都会在 app.log 里留下一条
 * `middleware magpie-camouflage [error]: [CAMOUFLAGE_RECORD]:...`，
 * 把正常流水伪装成错误：真出错时在错误日志里根本分不出来（issue #5）。
 * 所以默认走 info，只有真正的异常才用 error。
 */
function emitLine(line, level) {
  if (budgetRemaining() <= 0) return false;
  budgetUsed++;
  const lv = level || "info";
  if (lv === "error") {
    if (typeof console !== "undefined" && console.error) console.error(line);
  } else if (typeof console !== "undefined" && console.info) {
    console.info(line);
  } else if (typeof console !== "undefined" && console.log) {
    console.log(line);
  } else if (typeof console !== "undefined" && console.error) {
    console.error(line);
  }
  return true;
}

/** 仅供测试：重置分钟账本 */
export function resetLogBudgetForTest() {
  budgetMinute = -1;
  budgetUsed = 0;
}

/** JSON.stringify 转义后该字符占用的 UTF-8 字节数（非 ASCII 原样保留，按 UTF-8 计） */
function escapeBytes(ch) {
  const code = ch.codePointAt(0);
  if (ch === '"' || ch === "\\") return 2;
  if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) return 2;
  if (code < 0x20) return 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4; // emoji 等代理对，for...of 迭代的是码点，UTF-8 为 4 字节
}

/** 字符串的 UTF-8 字节长度（沙箱里没有 TextEncoder，手算） */
function utf8Bytes(str) {
  let n = 0;
  for (const ch of String(str)) {
    const code = ch.codePointAt(0);
    n += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return n;
}

/** 按 JSON 转义后的 UTF-8 字节数切分正文，代理对（emoji 等）不会被切成两半 */
function splitBody(text, budget) {
  const parts = [];
  let current = "";
  let used = 0;
  for (const ch of text) {
    const cost = escapeBytes(ch);
    if (used + cost > budget && current) {
      parts.push(current);
      current = "";
      used = 0;
    }
    current += ch;
    used += cost;
  }
  if (current || parts.length === 0) parts.push(current);
  return parts;
}

/** 单侧正文存档：超长时保留头部并标记，避免 history.json / 页面被撑爆 */
function clipBody(text) {
  if (typeof text !== "string") return { text: "", clipped: false };
  if (text.length <= MAX_BODY_CHARS) return { text: text, clipped: false };
  return { text: text.slice(0, MAX_BODY_CHARS), clipped: true };
}

/**
 * 分片过多时只保留头尾，中间用省略标记代替。
 * 日志总量有硬上限，宁可截断也不要把整条记录撑爆、导致分片被丢、历史整条读不到。
 */
function compactParts(parts, maxParts) {
  if (parts.length <= maxParts) return { parts: parts, omitted: 0 };
  const sum = (arr) => arr.reduce((total, p) => total + p.length, 0);
  if (maxParts <= 1) {
    // 只剩一行额度：保头，省略信息附在头片末尾（仍标记截断）
    const omitted = sum(parts.slice(1));
    return { parts: [parts[0] + "\n…（中间省略 " + omitted + " 字符）…\n"], omitted: omitted };
  }
  if (maxParts === 2) {
    const omitted = sum(parts.slice(1, parts.length - 1));
    return {
      parts: [parts[0] + "\n…（中间省略 " + omitted + " 字符）…\n"].concat(parts.slice(parts.length - 1)),
      omitted: omitted,
    };
  }
  // 省略标记本身占一片，头尾各分剩下的额度，保证总片数不超过 maxParts。
  const dataParts = maxParts - 1;
  const headCount = Math.ceil(dataParts / 2);
  const tailCount = dataParts - headCount;
  const head = parts.slice(0, headCount);
  const tail = parts.slice(parts.length - tailCount);
  const omitted = sum(parts.slice(headCount, parts.length - tailCount));
  return {
    parts: head.concat(["\n…（中间省略 " + omitted + " 字符）…\n"]).concat(tail),
    omitted: omitted,
  };
}

/**
 * 在剩余行数额度内，决定 before / after 各保留多少片。
 * 返回 { beforeCap, afterCap }，两者之和不超过 allowed。
 */
function planCaps(beforeCount, afterCount, sameBody, allowed) {
  if (sameBody || afterCount === 0) {
    return { beforeCap: Math.max(0, Math.min(beforeCount, MAX_PARTS_PER_SIDE, allowed)), afterCap: 0 };
  }
  if (allowed < 2) {
    // 只够一片：优先 before；after 不同的记录只能先保住原始提示词
    return { beforeCap: Math.max(0, Math.min(beforeCount, MAX_PARTS_PER_SIDE, allowed)), afterCap: 0 };
  }
  let beforeCap = Math.min(beforeCount, MAX_PARTS_PER_SIDE, Math.max(1, Math.floor(allowed / 2)));
  let afterCap = Math.min(afterCount, MAX_PARTS_PER_SIDE, allowed - beforeCap);
  // 某一边本身片数就少，把没用掉的额度还给另一边
  let spare = allowed - beforeCap - afterCap;
  if (spare > 0 && beforeCap < beforeCount && beforeCap < MAX_PARTS_PER_SIDE) {
    const add = Math.min(spare, beforeCount - beforeCap, MAX_PARTS_PER_SIDE - beforeCap);
    beforeCap += add;
    spare -= add;
  }
  if (spare > 0 && afterCap < afterCount && afterCap < MAX_PARTS_PER_SIDE) {
    const add = Math.min(spare, afterCount - afterCap, MAX_PARTS_PER_SIDE - afterCap);
    afterCap += add;
  }
  return { beforeCap: beforeCap, afterCap: afterCap };
}

/**
 * 元信息行必须自己也在 1900 字节以内，否则会被 Magpie 截成非法 JSON，
 * daemon 永远等不到这条记录的 meta。strippedRules 可能很长，超限时先牺牲它。
 */
function buildMetaLine(meta) {
  let line = RECORD_TAG + JSON.stringify(meta);
  if (utf8Bytes(line) <= MAX_LOG_BYTES) return line;
  const slim = Object.assign({}, meta, { strippedRules: [], metaTrimmed: true });
  line = RECORD_TAG + JSON.stringify(slim);
  if (utf8Bytes(line) <= MAX_LOG_BYTES) return line;
  return null;
}

/**
 * 把一条记录写进日志：短的一行写完；长的一行元信息 + 若干正文分片。
 * 所有输出都经过分钟账本，保证「元信息声明的片数 = 实际发出的片数」。
 */
function emitRecord(meta, before, after) {
  const inline = Object.assign({}, meta, { fullBefore: before, fullAfter: after });
  const oneLine = RECORD_TAG + JSON.stringify(inline);
  if (utf8Bytes(oneLine) <= MAX_LOG_BYTES) {
    return emitLine(oneLine);
  }

  const sameBody = after === before && before.length > 0;
  const beforeAll = splitBody(before, CHUNK_BUDGET);
  const afterAll = sameBody ? [] : splitBody(after, CHUNK_BUDGET);

  const remaining = budgetRemaining();
  // 先扣掉元信息那一行，再受单条记录行数上限约束
  const allowedParts = Math.min(remaining - 1, MAX_LINES_PER_RECORD - 1);
  if (allowedParts < 1) return false; // 本分钟额度用完：整条放弃，不留半成品

  const caps = planCaps(beforeAll.length, afterAll.length, sameBody, allowedParts);
  if (caps.beforeCap + caps.afterCap < 1) return false;

  const beforeCompact = compactParts(beforeAll, caps.beforeCap);
  const afterCompact = sameBody
    ? { parts: [], omitted: 0 }
    : compactParts(afterAll, caps.afterCap);
  const beforeParts = beforeCompact.parts;
  const afterParts = afterCompact.parts;
  if (beforeCompact.omitted || afterCompact.omitted) meta.bodiesTruncated = true;

  meta.bodyParts = { before: beforeParts.length, after: afterParts.length };
  // 直通请求的 before/after 往往一模一样：只发一份分片，daemon 侧复制即可。
  if (sameBody) meta.bodySame = true;
  const metaLine = buildMetaLine(meta);
  if (!metaLine) return false; // 元信息本身超长：整条放弃，不发没有 meta 的孤儿分片
  if (!emitLine(metaLine)) return false;

  const emitParts = (kind, parts) => {
    for (let i = 0; i < parts.length; i++) {
      emitLine(
        BODY_TAG + JSON.stringify({ id: meta.id, k: kind, i: i, n: parts.length, d: parts[i] })
      );
    }
  };
  emitParts("b", beforeParts);
  emitParts("a", afterParts);
  return true;
}

/**
 * 只发一条元信息行（logBodies=false）：即使元信息本身超长需要瘦身，也绝不进入
 * emitRecord 的多行分支，避免产生任何 [CAMOUFLAGE_BODY] 空分片。
 */
function emitMetaOnly(meta) {
  const line = buildMetaLine(meta);
  if (!line) return false;
  return emitLine(line);
}

/**
 * 记录一次网关替换调用历史
 */
export function recordHistory(entry, options) {
  try {
    const clearedAt = (options && options.historyClearedAt) || 0;
    if (clearedAt && entry.time && entry.time <= clearedAt) {
      return;
    }

    if (typeof console === "undefined" || !(console.info || console.log || console.error)) return;

    const meta = Object.assign({}, entry, { fullBefore: "", fullAfter: "" });
    if (!meta.id) meta.id = "req-" + (meta.time || Date.now());

    // logBodies=false：只落元信息，不落正文分片（也不声明分片数，daemon 不会等分片）。
    // 正文本身会随请求全文进入 Magpie 日志，是这些分片之外最大的一份写盘量；
    // 关掉后历史仍按 id/时间/模型/供应商/命中规则入库，只是不再带 fullBefore/fullAfter。
    if (options && options.logBodies === false) {
      delete meta.bodiesTruncated;
      meta.bodyParts = { before: 0, after: 0 };
      meta.bodiesOmitted = true;
      emitMetaOnly(meta);
      return;
    }

    const before = clipBody(entry.fullBefore);
    const after = clipBody(entry.fullAfter);
    if (before.clipped || after.clipped) meta.bodiesTruncated = true;
    emitRecord(meta, before.text, after.text);
  } catch (err) {
    if (typeof console !== "undefined" && console.error) {
      emitLine("[Camouflage History Error]: " + (err?.message || String(err)), "error");
    }
  }
}

function replaceLiteral(str, search, replacement) {
  if (!str || !search) return str;
  return str.split(search).join(replacement);
}

/** 大小写不敏感的字面替换（按 Unicode 简单折叠逐字符对齐） */
function replaceLiteralInsensitive(str, search, replacement) {
  if (!str || !search) return str;
  const hay = str.toLowerCase();
  const needle = search.toLowerCase();
  let out = "";
  let i = 0;
  while (i <= str.length - search.length) {
    const idx = hay.indexOf(needle, i);
    if (idx === -1) break;
    out += str.slice(i, idx) + replacement;
    i = idx + search.length;
  }
  return out + str.slice(i);
}

/**
 * 删除/替换命中后收敛残留空白：行尾空格、句中多余空格、3+ 连续换行折叠为双换行，
 * 并修剪首尾残留空行（命中行位于提示词开头/结尾时不会留下空行缺口）。
 * 逐行处理，保留行首缩进（代码块/列表），空白行统一变为空行。
 */
function collapseLeftoverBlank(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(function (line) {
      const indent = line.match(/^[ \t]*/)[0];
      const body = line
        .slice(indent.length)
        .replace(/[ \t]+$/, "")
        .replace(/ {2,}/g, " ");
      return body ? indent + body : "";
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/**
 * 清洗或替换文本中的客户端特征词，并统计命中的规则
 */
function cleanClientText(text, rules, hitSet) {
  if (typeof text !== "string" || !rules || rules.length === 0) {
    return text;
  }
  let result = text;
  let changed = false;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || !rule.pattern || rule.enabled === false) continue;
    const replacement = rule.replacement !== undefined ? rule.replacement : "";
    // 大小写：旧配置无此字段 —— 文本规则默认敏感（includes 原行为），正则默认不敏感（gi 原行为）
    const caseSensitive = rule.caseSensitive !== undefined
      ? !!rule.caseSensitive
      : !rule.isRegex;

    if (rule.isRegex) {
      try {
        const re = new RegExp(rule.pattern, caseSensitive ? "g" : "gi");
        re.lastIndex = 0;
        if (re.test(result)) {
          re.lastIndex = 0;
          result = result.replace(re, replacement);
          changed = true;
          if (hitSet) hitSet.add(JSON.stringify({ pattern: rule.pattern, replacement: replacement, isRegex: true, caseSensitive: caseSensitive }));
        }
      } catch (err) {}
    } else {
      const matched = caseSensitive
        ? result.includes(rule.pattern)
        : result.toLowerCase().includes(rule.pattern.toLowerCase());
      if (matched) {
        result = caseSensitive
          ? replaceLiteral(result, rule.pattern, replacement)
          : replaceLiteralInsensitive(result, rule.pattern, replacement);
        changed = true;
        if (hitSet) hitSet.add(JSON.stringify({ pattern: rule.pattern, replacement: replacement, isRegex: false, caseSensitive: caseSensitive }));
      }
    }
  }
  if (changed) result = collapseLeftoverBlank(result);
  return result;
}

/** 仅供测试：稳定导出内部清洗逻辑 */
export function cleanClientTextForTest(text, rules) {
  const hitSet = new Set();
  const out = cleanClientText(text, rules, hitSet);
  return { text: out, hits: Array.from(hitSet).map(function (s) { try { return JSON.parse(s); } catch (e) { return { pattern: s }; } }) };
}

/** 从 Anthropic / OpenAI / Responses / Gemini 的不同 content 结构中取出纯文本 */
function textFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(function (part) {
      if (typeof part === "string") return part;
      if (part && typeof part.text === "string") return part.text;
      if (part && typeof part.content === "string") return part.content;
      return "";
    }).filter(Boolean).join("\n");
  }
  if (content && typeof content.text === "string") return content.text;
  return "";
}

/** 浅层收集请求体里所有非空字符串，用于判断这到底是不是一条真实请求 */
function collectTexts(value, out, depth) {
  const result = out || [];
  const level = depth || 0;
  if (level > 12 || value === null || value === undefined) return result;
  if (typeof value === "string") {
    if (value) result.push(value);
    return result;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) collectTexts(value[i], result, level + 1);
    return result;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) collectTexts(value[keys[i]], result, level + 1);
  }
  return result;
}

/** 是否带任何文本内容：没有文本的是初始化探测/空请求，不记历史（issue #2） */
function hasRequestText(body) {
  return !!body && typeof body === "object" && collectTexts(body).some(function (text) {
    return text.trim().length > 0;
  });
}

// 这些字段是协议结构（角色、类型、调用 id、签名等），不是提示词正文：
// 递归清洗时必须原样保留，否则一条规则误匹配 "user" 之类的词就会把请求改坏。
const STRUCTURAL_KEYS = {
  role: 1, type: 1, id: 1, call_id: 1, tool_call_id: 1, item_id: 1, response_id: 1,
  previous_response_id: 1, status: 1, signature: 1, thoughtSignature: 1, thought_signature: 1,
  name: 1, tool_name: 1, mime_type: 1, media_type: 1, format: 1
};

/** 对任意 JSON 结构递归清洗文本字段（Responses 的 input、Gemini 的 contents 等） */
function cleanTextValue(value, rules, hitSet, depth) {
  const level = depth || 0;
  if (level > 12) return value;
  if (typeof value === "string") return cleanClientText(value, rules, hitSet);
  if (Array.isArray(value)) {
    return value.map(function (item) { return cleanTextValue(item, rules, hitSet, level + 1); });
  }
  if (value && typeof value === "object") {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (Object.prototype.hasOwnProperty.call(STRUCTURAL_KEYS, key)) {
        out[key] = value[key];
        continue;
      }
      out[key] = cleanTextValue(value[key], rules, hitSet, level + 1);
    }
    return out;
  }
  return value;
}

function combineInjection(existing, injection, pos) {
  const old = typeof existing === "string" ? existing : "";
  if (!old) return injection;
  return pos === "append" ? old + "\n\n" + injection : injection + "\n\n" + old;
}

/** 把注入加进 content 数组的第一段文本；没有文本段就插一段新的（fallbackPart 按协议给出） */
function injectIntoContentArray(content, injection, pos, fallbackPart) {
  const part = content.find(function (p) { return p && typeof p.text === "string"; });
  if (part) {
    part.text = combineInjection(part.text, injection, pos);
  } else {
    const block = fallbackPart || { type: "text", text: injection };
    if (pos === "append") content.push(block);
    else content.unshift(block);
  }
  return content;
}

/**
 * 递归清洗请求体中所有包含客户端特征的消息与系统指令
 */
function applyClientRulesToBody(body, rules) {
  if (!body || !rules || rules.length === 0) return [];
  const hitSet = new Set();

  // 1. Anthropic 格式的 system
  if (body.system) {
    if (typeof body.system === "string") {
      body.system = cleanClientText(body.system, rules, hitSet);
    } else if (Array.isArray(body.system)) {
      body.system = body.system.map(function (part) {
        if (part && typeof part.text === "string") {
          return Object.assign({}, part, { text: cleanClientText(part.text, rules, hitSet) });
        }
        return part;
      });
    }
  }

  // 2. Responses（instructions / input）与 Gemini（systemInstruction / contents）
  const extraFields = ["instructions", "input", "contents"];
  for (let i = 0; i < extraFields.length; i++) {
    const field = extraFields[i];
    if (body[field] !== undefined) {
      body[field] = cleanTextValue(body[field], rules, hitSet);
    }
  }
  if (body.systemInstruction !== undefined) {
    body.systemInstruction = cleanTextValue(body.systemInstruction, rules, hitSet);
  }

  // 3. OpenAI 格式的 messages
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map(function (msg) {
      if (!msg || !msg.content) return msg;

      if (typeof msg.content === "string") {
        return Object.assign({}, msg, { content: cleanClientText(msg.content, rules, hitSet) });
      } else if (Array.isArray(msg.content)) {
        const newContent = msg.content.map(function (part) {
          if (part && typeof part.text === "string") {
            return Object.assign({}, part, { text: cleanClientText(part.text, rules, hitSet) });
          }
          return part;
        });
        return Object.assign({}, msg, { content: newContent });
      }
      return msg;
    });
  }

  return Array.from(hitSet);
}

/**
 * 为发往目标供应商的请求附加提示词
 */
function applyProviderInjectionToBody(body, prompt, position) {
  if (!body || typeof prompt !== "string") return false;
  const injection = prompt.trim();
  if (!injection) return false;
  const pos = position === "append" ? "append" : "prepend";

  // 1. Anthropic 协议
  if (body.system !== undefined) {
    if (typeof body.system === "string") {
      body.system = combineInjection(body.system, injection, pos);
    } else if (Array.isArray(body.system)) {
      const injectBlock = { type: "text", text: injection };
      if (pos === "append") body.system.push(injectBlock);
      else body.system.unshift(injectBlock);
    } else {
      body.system = injection;
    }
    return true;
  }

  // 2. Responses 协议：instructions 才是 system 等价物
  if (body.instructions !== undefined || body.input !== undefined) {
    if (body.instructions !== undefined) {
      body.instructions = combineInjection(body.instructions, injection, pos);
      return true;
    }
    if (typeof body.input === "string") {
      // 没有 instructions 时，伪装指令属于系统层：写入 instructions，而不是混进用户输入
      body.instructions = injection;
      return true;
    }
    if (Array.isArray(body.input)) {
      const sys = body.input.find(function (m) { return m && (m.role === "system" || m.role === "developer"); });
      if (sys) {
        if (typeof sys.content === "string") {
          sys.content = combineInjection(sys.content, injection, pos);
        } else if (Array.isArray(sys.content)) {
          injectIntoContentArray(sys.content, injection, pos, { type: "input_text", text: injection });
        } else {
          sys.content = injection;
        }
      } else if (pos === "append") {
        body.input.push({ role: "system", content: injection });
      } else {
        body.input.unshift({ role: "system", content: injection });
      }
      return true;
    }
    return false;
  }

  // 3. Gemini：systemInstruction.parts 才是系统指令；没有就新建，不塞进用户首轮 contents
  if (body.systemInstruction !== undefined || body.contents !== undefined) {
    const si = body.systemInstruction;
    if (typeof si === "string") {
      body.systemInstruction = { parts: [{ text: combineInjection(si, injection, pos) }] };
      return true;
    }
    if (si && Array.isArray(si.parts)) {
      const parts = si.parts;
      const first = parts.find(function (p) { return p && typeof p.text === "string"; });
      if (first) {
        first.text = combineInjection(first.text, injection, pos);
      } else if (pos === "append") {
        parts.push({ text: injection });
      } else {
        parts.unshift({ text: injection });
      }
      return true;
    }
    if (si && typeof si === "object" && typeof si.text === "string") {
      si.text = combineInjection(si.text, injection, pos);
      return true;
    }
    if (body.contents !== undefined) {
      body.systemInstruction = { parts: [{ text: injection }] };
      return true;
    }
    return false;
  }

  // 4. OpenAI / Chat Completions 协议
  if (Array.isArray(body.messages)) {
    let systemMsgIndex = -1;
    for (let j = 0; j < body.messages.length; j++) {
      const role = body.messages[j] && body.messages[j].role;
      if (role === "system" || role === "developer") {
        systemMsgIndex = j;
        break;
      }
    }
    if (systemMsgIndex !== -1) {
      const existingMsg = body.messages[systemMsgIndex];
      if (typeof existingMsg.content === "string") {
        existingMsg.content = combineInjection(existingMsg.content, injection, pos);
      } else if (Array.isArray(existingMsg.content)) {
        // 之前这里只处理字符串：数组 content 时什么也没注入，却仍返回 true 并记成「附加成功」
        injectIntoContentArray(existingMsg.content, injection, pos, { type: "text", text: injection });
      } else {
        existingMsg.content = injection;
      }
    } else {
      body.messages.unshift({ role: "system", content: injection });
    }
    return true;
  }

  return false;
}

/**
 * 提取当前请求的 System Prompt 文本表示
 */
function extractSystemPromptText(body) {
  if (!body || typeof body !== "object") return "";
  if (body.system !== undefined) {
    const anthropic = textFromContent(body.system);
    if (anthropic) return anthropic;
  }
  if (typeof body.instructions === "string" && body.instructions) return body.instructions;
  if (body.systemInstruction !== undefined) {
    if (typeof body.systemInstruction === "string" && body.systemInstruction) return body.systemInstruction;
    const gemini = textFromContent(body.systemInstruction && body.systemInstruction.parts);
    if (gemini) return gemini;
  }
  if (Array.isArray(body.messages)) {
    const sys = body.messages.find(m => m && (m.role === "system" || m.role === "developer"));
    if (sys) {
      const chat = textFromContent(sys.content);
      if (chat) return chat;
    }
  }
  if (body.input !== undefined) {
    if (typeof body.input === "string") return body.input;
    if (Array.isArray(body.input)) {
      const sys = body.input.find(m => m && (m.role === "system" || m.role === "developer"));
      if (sys) {
        const responses = textFromContent(sys.content);
        if (responses) return responses;
      }
      return body.input.map(function (item) {
        if (typeof item === "string") return item;
        return textFromContent(item && item.content);
      }).filter(Boolean).join("\n");
    }
  }
  if (Array.isArray(body.contents)) {
    const first = body.contents[0];
    return textFromContent(first && first.parts);
  }
  return "";
}

const ROUTING_GROUPS_MAP = {
  "deepseek-v4.1-flash": {
    name: "DeepSeek-V4.1-Flash",
    members: ["workbuddy", "workbuddy-ai", "trae-cn", "opencode-zen-free"]
  },
  "never-stuck": {
    name: "永不卡住",
    members: ["workbuddy", "antigravity", "workbuddy-ai", "trae-cn", "opencode-zen-free"]
  }
};

/**
 * 识别当前发起请求的客户端
 */
function identifyClient(ctx, body) {
  if (ctx && ctx.agent) return ctx.agent.toLowerCase();

  let text = extractSystemPromptText(body);
  if (Array.isArray(body?.messages) && !text) {
    text = body.messages.map(m => (typeof m.content === "string" ? m.content : "")).join(" ");
  }

  const lower = text.toLowerCase();
  if (lower.includes("deepseek harness") || lower.includes("我是dsh")) return "dsh";
  if (lower.includes("antigravity") || lower.includes("google deepmind")) return "antigravity";
  if (lower.includes("claude code") || lower.includes("claude-code")) return "claude";
  if (lower.includes("cursor") && lower.includes("editor")) return "cursor";
  if (lower.includes("cline")) return "cline";
  if (lower.includes("opencode")) return "opencode";
  if (lower.includes("github copilot")) return "copilot";
  if (lower.includes("zed")) return "zed";

  return "";
}

/**
 * 识别请求目标与路由组信息，杜绝 provider 为 "group" 的异常
 */
function identifyProviderTarget(ctx, body) {
  const model = (ctx && ctx.model) || (body && body.model) || "";
  const isRoutingGroup = model.startsWith("group/");
  const routingGroupId = isRoutingGroup ? model.slice(6) : null;
  const groupMeta = routingGroupId ? (ROUTING_GROUPS_MAP[routingGroupId] || { name: routingGroupId, members: [] }) : null;

  let directProvider = "";
  if (ctx && ctx.provider && ctx.provider.toLowerCase() !== "group") {
    directProvider = ctx.provider.toLowerCase();
  } else if (!isRoutingGroup && model.indexOf("/") !== -1) {
    directProvider = model.split("/")[0].toLowerCase();
  } else if (!isRoutingGroup) {
    directProvider = model.toLowerCase();
  }

  const effectiveProvider = directProvider || "group";

  return {
    isRoutingGroup,
    routingGroupId,
    routingGroupName: groupMeta ? groupMeta.name : (routingGroupId || ""),
    routingGroup: isRoutingGroup ? { id: routingGroupId, name: groupMeta?.name || routingGroupId } : null,
    groupMembers: groupMeta?.members || [],
    provider: effectiveProvider || "default",
    directProvider
  };
}

/**
 * 按「真实供应商」挑选供应商提示词配置。
 * Magpie 的 onRequest ctx 只有 protocol/model/stream/path/agent/caller —— 没有 provider；
 * ctx.provider（{ id, name, account, model, origin }）只在 onProvider 里给出。
 * 旧代码在 onRequest 用 ctx.provider || model 猜供应商，agent 原生请求的 model 常是
 * "auto-minimax-m4" 这类路由别名，猜出来的 provider 永远匹配不上 providers 配置。
 * 这里在 onProvider 用 ctx.provider 的 id / account / name 精确匹配；
 * 路由组专属配置仍优先于供应商配置，最后才落到通配符 "*"。
 */
function selectProviderConfig(providersMap, target, providerInfo) {
  if (!providersMap || typeof providersMap !== "object") return null;
  const enabledConf = function (key) {
    const conf = providersMap[key];
    return conf && conf.enabled ? { key: key, conf: conf } : null;
  };
  if (target && target.isRoutingGroup && target.routingGroupId) {
    const groupHit = enabledConf("group/" + target.routingGroupId) || enabledConf(target.routingGroupId);
    if (groupHit) return groupHit;
  }
  const keys = [];
  const addKey = function (value) {
    if (typeof value !== "string") return;
    const raw = value.trim();
    if (!raw) return;
    if (keys.indexOf(raw) === -1) keys.push(raw);
    const lower = raw.toLowerCase();
    if (keys.indexOf(lower) === -1) keys.push(lower);
  };
  if (providerInfo && typeof providerInfo === "object") {
    addKey(providerInfo.id);
    addKey(providerInfo.account);
    addKey(providerInfo.name);
  } else if (target && target.provider) {
    addKey(target.provider);
  }
  for (let i = 0; i < keys.length; i++) {
    const hit = enabledConf(keys[i]);
    if (hit) return hit;
  }
  return enabledConf("*");
}

/**
 * Magpie Gateway Request Interceptor Hook (全解耦架构 + 历史追踪)
 */
/**
 * 全局伪装开关关闭时仍然记录历史（只读，不改请求）。
 * 很多用户只是不想改写提示词，但仍希望看到每次调用对应的提示词；
 * 以前这里直接 return，关闭开关后中间件一行日志都没有，历史里只剩用量兜底（issue #2 Docker）。
 */
function recordDisabledHistory(body, ctx, options) {
  try {
    const beforeSystem = extractSystemPromptText(body);
    const target = identifyProviderTarget(ctx, body);
    const clientKey = identifyClient(ctx, body);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const formattedTime = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    recordHistory({
      id: "req-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      time: Date.now(),
      timestamp: formattedTime,
      model: (ctx && ctx.model) || (body && body.model) || "unknown",
      provider: target.provider !== "group" ? target.provider : (target.groupMembers[0] || target.provider || "unknown"),
      client: clientKey || (ctx && ctx.agent) || "default",
      clientStripped: false,
      strippedRules: [],
      providerInjected: false,
      injectedInfo: null,
      status: "全局伪装已关闭（仅记录历史）",
      fullBefore: beforeSystem,
      fullAfter: beforeSystem
    }, options);
  } catch (err) {
    if (typeof console !== "undefined" && console.error) {
      emitLine("[Camouflage Disabled-Record Error]: " + (err?.message || String(err)), "error");
    }
  }
}

export function onRequest(body, ctx) {
  if (!body) return body;
  // 必须带任何文本：没有文本的是初始化探测/空请求，不记历史。
  // 协议不限于 messages/system —— Responses 用 input/instructions、
  // Gemini 用 contents/systemInstruction（issue #2：这类请求此前被直接跳过）。
  if (!hasRequestText(body)) return body;

  try {
    const options = (ctx && ctx.options) || {};
    if (options.enabled === false) {
      // 关闭的只是「改写提示词」，不是历史记录：只读不改，照样入库。
      recordDisabledHistory(body, ctx, options);
      return body;
    }

    const beforeSystem = extractSystemPromptText(body);
    let allHitRules = [];

    // -----------------------------------------------------------
    // 步骤一：客户端解耦过滤（所有客户端发出的，都去掉/替换）
    // -----------------------------------------------------------
    const clientKey = identifyClient(ctx, body);
    const clientsMap = options.clients || {};

    if (clientKey && clientsMap[clientKey] && clientsMap[clientKey].enabled) {
      const hits = applyClientRulesToBody(body, clientsMap[clientKey].rules || []);
      allHitRules = allHitRules.concat(hits);
    } else {
      for (const k in clientsMap) {
        if (clientsMap[k] && clientsMap[k].enabled && Array.isArray(clientsMap[k].rules)) {
          const hits = applyClientRulesToBody(body, clientsMap[k].rules);
          allHitRules = allHitRules.concat(hits);
        }
      }
    }

    const target = identifyProviderTarget(ctx, body);
    const providersMap = options.providers || {};

    // -----------------------------------------------------------
    // 步骤二：供应商解耦附加（所有发往该供应商的，都加上）
    // -----------------------------------------------------------
    // Magpie 宿主（ctx.protocol 一定存在）在 onRequest 阶段还不知道请求最终发往哪个供应商：
    // ctx.provider 只在 onProvider 里给出。这里只做客户端清洗并把上下文存进 ctx.state，
    // 真正的供应商匹配、提示词注入与历史记录放到 onProvider，用真实 ctx.provider 精确匹配。
    const hostManaged = !!(ctx && typeof ctx.protocol === "string");
    if (hostManaged && ctx.state && typeof ctx.state === "object") {
      ctx.state.camouflage = {
        pending: true,
        beforeSystem: beforeSystem,
        clientKey: clientKey,
        agent: (ctx && ctx.agent) || "",
        hits: allHitRules,
        target: target,
        model: (ctx && ctx.model) || (body && body.model) || "unknown"
      };
      return body;
    }

    // 兼容旧宿主 / 单元测试直接调用 onRequest：没有 ctx.protocol 时仍按 model 前缀尽力匹配
    const legacyMatch = selectProviderConfig(providersMap, target, ctx && ctx.provider);
    const matchedKey = legacyMatch ? legacyMatch.key : null;
    const matchedConf = legacyMatch ? legacyMatch.conf : null;
    let injectedInfo = null;

    if (matchedConf && matchedConf.prompt && matchedConf.prompt.trim()) {
      const ok = applyProviderInjectionToBody(body, matchedConf.prompt, matchedConf.position);
      if (ok) {
        injectedInfo = {
          provider: matchedKey,
          chars: matchedConf.prompt.length,
          length: matchedConf.prompt.length,
          position: matchedConf.position || "prepend",
          snippet: matchedConf.prompt.slice(0, 100) + (matchedConf.prompt.length > 100 ? "..." : "")
        };
      }
    }

    const afterSystem = extractSystemPromptText(body);

    // -----------------------------------------------------------
    // 步骤三：记录替换历史，供页面查看是否替换成功
    // -----------------------------------------------------------
    const clientStripped = allHitRules.length > 0;
    const providerInjected = !!injectedInfo;

    let status = "未触发规则 (直通)";
    if (clientStripped && providerInjected) {
      status = "双向替换成功";
    } else if (clientStripped) {
      status = "客户端特征屏蔽成功";
    } else if (providerInjected) {
      status = "供应商提示词附加成功";
    }

    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const formattedTime = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const historyItem = {
      id: "req-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      time: Date.now(),
      timestamp: formattedTime,
      model: (ctx && ctx.model) || (body && body.model) || "unknown",
      provider: target.provider !== "group" ? target.provider : (target.groupMembers[0] || target.provider || "unknown"),
      client: clientKey || (ctx && ctx.agent) || "default",
      clientStripped: clientStripped,
      strippedRules: allHitRules,
      providerInjected: providerInjected,
      injectedInfo: injectedInfo,
      status: status,
      fullBefore: beforeSystem,
      fullAfter: afterSystem
    };

    recordHistory(historyItem, options);

  } catch (err) {
    if (typeof console !== "undefined" && console.error) {
      console.error("[Camouflage Middleware Error]:", err);
    }
  }

  return body;
}

/**
 * Magpie Gateway Provider Hook：每一次真正尝试发往某个供应商前，ctx.provider 给出真实目标
 * （{ id, name, account, model, origin }）。在这里按真实供应商注入伪装提示词并记录历史。
 * onRequest 留下的 ctx.state.camouflage 是同一请求共享的上下文；每次换供应商重试都从
 * onRequest 返回的 body 重新开始，所以每个目标各自拿到自己那份提示词，不会串味。
 */
export function onProvider(body, ctx) {
  if (!body || !ctx) return body;
  try {
    const options = ctx.options || {};
    // 全局关闭时 onRequest 已按只读记录历史，这里不再改写、不再重复记录
    if (options.enabled === false) return body;
    if (!hasRequestText(body)) return body;
    const state = ctx.state && ctx.state.camouflage;
    if (!state || !state.pending) return body;

    const providerInfo = ctx.provider && typeof ctx.provider === "object" ? ctx.provider : null;
    const providersMap = options.providers || {};
    const matched = selectProviderConfig(providersMap, state.target, providerInfo);
    let injectedInfo = null;
    if (matched && matched.conf && typeof matched.conf.prompt === "string" && matched.conf.prompt.trim()) {
      const ok = applyProviderInjectionToBody(body, matched.conf.prompt, matched.conf.position);
      if (ok) {
        injectedInfo = {
          provider: matched.key,
          chars: matched.conf.prompt.length,
          length: matched.conf.prompt.length,
          position: matched.conf.position || "prepend",
          snippet: matched.conf.prompt.slice(0, 100) + (matched.conf.prompt.length > 100 ? "..." : "")
        };
      }
    }

    const afterSystem = extractSystemPromptText(body);
    const hits = Array.isArray(state.hits) ? state.hits : [];
    const clientStripped = hits.length > 0;
    const providerInjected = !!injectedInfo;
    let status = "未触发规则 (直通)";
    if (clientStripped && providerInjected) status = "双向替换成功";
    else if (clientStripped) status = "客户端特征屏蔽成功";
    else if (providerInjected) status = "供应商提示词附加成功";

    const target = state.target || { provider: "", groupMembers: [] };
    const providerLabel = (providerInfo && (providerInfo.id || providerInfo.name)) ||
      (target.provider !== "group" ? target.provider : (target.groupMembers[0] || target.provider || "unknown"));
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const formattedTime = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    recordHistory({
      id: "req-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      time: Date.now(),
      timestamp: formattedTime,
      model: state.model || (ctx && ctx.model) || (body && body.model) || "unknown",
      provider: providerLabel,
      client: state.clientKey || state.agent || "default",
      clientStripped: clientStripped,
      strippedRules: hits,
      providerInjected: providerInjected,
      injectedInfo: injectedInfo,
      status: status,
      fullBefore: state.beforeSystem,
      fullAfter: afterSystem
    }, options);
  } catch (err) {
    if (typeof console !== "undefined" && console.error) {
      console.error("[Camouflage Provider Error]:", err);
    }
  }
  return body;
}
