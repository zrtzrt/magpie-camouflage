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

// Magpie 会把日志的每条消息截断到约 2000 字符（实测 app.log 单行最长 2061，含 58
// 字符的日期/来源前缀，尾部补 "…"）。整条记录打一行时，正文一长就被切成残片，
// daemon 只能 JSON Parse error，历史记录于是退化成 usage 兜底（"无正文记录"），
// 页面上就读不到提示词了 —— issue #2。
// 处理办法：短记录仍然一行；长记录拆成一条元信息 + 若干正文分片，每片都远低于
// 截断阈值，由 daemon 按 id 重新拼回。
const RECORD_TAG = "[CAMOUFLAGE_RECORD]:";
const BODY_TAG = "[CAMOUFLAGE_BODY]:";
const MAX_LOG_CHARS = 1500; // 单条日志消息的安全上限（截断线约 2000）
const CHUNK_BUDGET = 1100; // 每片正文 JSON 转义后的字符上限
const MAX_BODY_CHARS = 200000; // 单侧正文存档上限，避免历史文件无限膨胀
// Magpie 对中间件一次请求产生的日志有约 64KB 的总量上限，超出的行会被整段丢弃。
// 分片一旦丢片，daemon 永远凑不齐 n，历史里就只剩「无正文记录」（issue #2 复现：
// 一条 180KB 的正文 n=123，实际只落盘 59 片）。所以单侧分片数必须封顶。
const MAX_PARTS_PER_SIDE = 10; // 10 × 1100 ≈ 11KB，两侧合计约 23KB，安全低于 64KB

/** JSON.stringify 会按这个长度转义单个字符（非 ASCII 原样保留，不转义） */
function escapeLength(ch) {
  const code = ch.codePointAt(0);
  if (ch === '"' || ch === "\\") return 2;
  if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) return 2;
  if (code < 0x20) return 6;
  return code > 0xffff ? 2 : 1;
}

/** 按转义后的长度切分正文，代理对（emoji 等）不会被切成两半 */
function splitBody(text, budget) {
  const parts = [];
  let current = "";
  let used = 0;
  for (const ch of text) {
    const cost = escapeLength(ch);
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
  // 省略标记本身占一片，头尾各分剩下的额度，保证总片数不超过 maxParts。
  const dataParts = Math.max(2, maxParts - 1);
  const headCount = Math.ceil(dataParts / 2);
  const tailCount = dataParts - headCount;
  const head = parts.slice(0, headCount);
  const tail = parts.slice(parts.length - tailCount);
  const omitted = parts.slice(headCount, parts.length - tailCount).reduce((sum, p) => sum + p.length, 0);
  return {
    parts: head.concat(["\n…（中间省略 " + omitted + " 字符）…\n"]).concat(tail),
    omitted: omitted,
  };
}

/** 把一条记录写进日志：短的一行写完，长的一行元信息 + 多行正文分片 */
function emitRecord(meta, before, after) {
  const beforeCompact = compactParts(splitBody(before, CHUNK_BUDGET), MAX_PARTS_PER_SIDE);
  const sameBody = after === before && before.length > 0;
  const afterCompact = sameBody
    ? { parts: [], omitted: 0 }
    : compactParts(splitBody(after, CHUNK_BUDGET), MAX_PARTS_PER_SIDE);
  const beforeParts = beforeCompact.parts;
  const afterParts = afterCompact.parts;
  if (beforeCompact.omitted || afterCompact.omitted) meta.bodiesTruncated = true;

  const inline = Object.assign({}, meta, { fullBefore: before, fullAfter: after });
  const oneLine = RECORD_TAG + JSON.stringify(inline);
  if (oneLine.length <= MAX_LOG_CHARS) {
    console.error(oneLine);
    return;
  }

  meta.bodyParts = { before: beforeParts.length, after: afterParts.length };
  // 直通请求的 before/after 往往一模一样：只发一份分片，daemon 侧复制即可。
  if (sameBody) meta.bodySame = true;
  console.error(RECORD_TAG + JSON.stringify(meta));

  const emitParts = (kind, parts) => {
    for (let i = 0; i < parts.length; i++) {
      console.error(
        BODY_TAG + JSON.stringify({ id: meta.id, k: kind, i: i, n: parts.length, d: parts[i] })
      );
    }
  };
  emitParts("b", beforeParts);
  emitParts("a", afterParts);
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

    if (typeof console === "undefined" || !console.error) return;

    const before = clipBody(entry.fullBefore);
    const after = clipBody(entry.fullAfter);
    const meta = Object.assign({}, entry, { fullBefore: "", fullAfter: "" });
    if (before.clipped || after.clipped) meta.bodiesTruncated = true;
    if (!meta.id) meta.id = "req-" + (meta.time || Date.now());

    emitRecord(meta, before.text, after.text);
  } catch (err) {
    if (typeof console !== "undefined" && console.error) {
      console.error("[Camouflage History Error]:", err?.message || String(err));
    }
  }
}

function replaceLiteral(str, search, replacement) {
  if (!str || !search) return str;
  return str.split(search).join(replacement);
}

/**
 * 清洗或替换文本中的客户端特征词，并统计命中的规则
 */
function cleanClientText(text, rules, hitSet) {
  if (typeof text !== "string" || !rules || rules.length === 0) {
    return text;
  }
  let result = text;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || !rule.pattern || rule.enabled === false) continue;
    const replacement = rule.replacement !== undefined ? rule.replacement : "";

    if (rule.isRegex) {
      try {
        const re = new RegExp(rule.pattern, "gi");
        if (re.test(result)) {
          if (hitSet) hitSet.add(rule.pattern);
          result = result.replace(re, replacement);
        }
      } catch (err) {}
    } else {
      if (result.includes(rule.pattern)) {
        if (hitSet) hitSet.add(rule.pattern);
        result = replaceLiteral(result, rule.pattern, replacement);
      }
    }
  }
  return result;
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

  // 2. OpenAI 格式的 messages
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map(function (msg) {
      if (!msg || !msg.content) return msg;

      if (typeof msg.content === "string") {
        return Object.assign({}, msg, { content: cleanClientText(msg.content, rules, hitSet) });
      } else if (Array.isArray(msg.content)) {
        const newContent = msg.content.map(function (part) {
          if (part && part.type === "text" && typeof part.text === "string") {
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
  const pos = position || "prepend";

  // 1. Anthropic 协议
  if (body.system !== undefined) {
    if (typeof body.system === "string") {
      body.system = pos === "append" ? body.system + "\n\n" + injection : injection + "\n\n" + body.system;
    } else if (Array.isArray(body.system)) {
      const injectBlock = { type: "text", text: injection };
      if (pos === "append") {
        body.system.push(injectBlock);
      } else {
        body.system.unshift(injectBlock);
      }
    } else {
      body.system = injection;
    }
    return true;
  }
  // 2. OpenAI / Chat Completions 协议
  else if (Array.isArray(body.messages)) {
    let systemMsgIndex = -1;
    for (let j = 0; j < body.messages.length; j++) {
      if (body.messages[j] && body.messages[j].role === "system") {
        systemMsgIndex = j;
        break;
      }
    }

    if (systemMsgIndex !== -1) {
      const existingMsg = body.messages[systemMsgIndex];
      if (typeof existingMsg.content === "string") {
        existingMsg.content = pos === "append"
          ? existingMsg.content + "\n\n" + injection
          : injection + "\n\n" + existingMsg.content;
      }
    } else {
      body.messages.unshift({
        role: "system",
        content: injection,
      });
    }
    return true;
  }

  return false;
}

/**
 * 提取当前请求的 System Prompt 文本表示
 */
function extractSystemPromptText(body) {
  if (!body) return "";
  if (typeof body.system === "string") return body.system;
  if (Array.isArray(body.system)) {
    return body.system.map(p => (p && p.text) || "").join("\n");
  }
  if (Array.isArray(body.messages)) {
    const sys = body.messages.find(m => m && m.role === "system");
    if (sys) {
      if (typeof sys.content === "string") return sys.content;
      if (Array.isArray(sys.content)) {
        return sys.content.map(p => (p && p.text) || "").join("\n");
      }
    }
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
 * Magpie Gateway Request Interceptor Hook (全解耦架构 + 历史追踪)
 */
export function onRequest(body, ctx) {
  if (!body) return body;
  // 必须是具备消息或系统提示词的真实网关请求，避免误触插件初始化探测
  if (!body.messages && !body.system) return body;

  try {
    const options = (ctx && ctx.options) || {};
    if (options.enabled === false) return body;

    const beforeSystem = extractSystemPromptText(body);
    let allHitRules = [];
    let injectedInfo = null;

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

    // -----------------------------------------------------------
    // 步骤二：供应商解耦附加（所有发往该供应商的，都加上）
    // -----------------------------------------------------------
    const target = identifyProviderTarget(ctx, body);
    const providersMap = options.providers || {};

    let matchedConf = null;
    let matchedKey = null;

    // 1. 如果是路由组，优先查找路由组专属配置（如 "group/deepseek-v4.1-flash" 或 "deepseek-v4.1-flash"）
    if (target.isRoutingGroup) {
      if (providersMap["group/" + target.routingGroupId]?.enabled) {
        matchedKey = "group/" + target.routingGroupId;
        matchedConf = providersMap[matchedKey];
      } else if (providersMap[target.routingGroupId]?.enabled) {
        matchedKey = target.routingGroupId;
        matchedConf = providersMap[matchedKey];
      }
    }

    // 2. 查找直接服务提供商配置（如 "workbuddy", "antigravity"）
    if (!matchedConf && target.provider && providersMap[target.provider]?.enabled) {
      matchedKey = target.provider;
      matchedConf = providersMap[matchedKey];
    }

    // 3. 全局通配符配置
    if (!matchedConf && providersMap["*"]?.enabled) {
      matchedKey = "*";
      matchedConf = providersMap["*"];
    }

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
