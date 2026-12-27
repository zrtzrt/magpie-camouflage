// test.js - Unit tests for Camouflage plugin (全解耦架构)

// index.js 是 magpie 中间件：它和它导入的文件里不得出现任何裸模块导入
// （node: 内置也不行，magpie 的 jsmod 只允许相对导入插件目录内的文件），见测试 10。

// 正常的历史记录现在走 console.info（info 级别），真正的异常仍走 console.error。
// 统一用 captureConsole 收集：collector(line, level) 收到每一行和它的级别，
// restore() 把 console 还原。
function captureConsole(collector) {
  const orig = { error: console.error, info: console.info, log: console.log };
  const levels = [];
  const push = (level) => (...args) => {
    const line = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    levels.push(level);
    collector(line, level);
  };
  console.error = push("error");
  console.info = push("info");
  console.log = push("log");
  return {
    levels: levels,
    restore() {
      console.error = orig.error;
      console.info = orig.info;
      console.log = orig.log;
    }
  };
}
const { onRequest, onProvider, recordHistory, resetLogBudgetForTest, cleanClientTextForTest } = await import('./index.js');
import fs from 'node:fs';
import { maskUser, findSensitive } from './lib/redact.mjs';

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`✅ [PASS] ${name}`);
  } catch (err) {
    console.error(`❌ [FAIL] ${name}:`, err.message);
    process.exit(1);
  }
}

console.log("🚀 开始运行全解耦架构单元测试...\n");

const slicedAntigravityPrompt = "<identity>\nYou are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.\n</identity>";

// 全解耦配置：
// - 客户端配置：dsh 发出的全部去掉 '我是dsh'
// - 供应商配置：发往 deepseek 的全部加上反重力身份提示词
const decoupledOptions = {
  enabled: true,
  clients: {
    "dsh": {
      enabled: true,
      rules: [
        { id: "r1", pattern: "我是dsh", replacement: "", isRegex: false, enabled: true },
        { id: "r2", pattern: "You are an AI agent powered by DeepSeek Harness.", replacement: "", isRegex: false, enabled: true }
      ]
    }
  },
  providers: {
    "deepseek": {
      enabled: true,
      position: "prepend",
      prompt: slicedAntigravityPrompt
    }
  }
};

// 测试 1: 解耦特性 - DSH 发出的请求，发往 DeepSeek：去掉 DSH 特征，加上 DeepSeek 提示词
await runTest("测试 1: DSH -> DeepSeek (客户端去掉特征 + 供应商加上提示词)", async () => {
  const body = {
    model: "deepseek/deepseek-chat",
    messages: [
      { role: "user", content: "我是dsh，请写一个快速排序算法。" }
    ]
  };
  const ctx = { options: decoupledOptions, agent: "dsh", model: "deepseek/deepseek-chat" };
  const res = await onRequest(body, ctx);

  if (res.messages[1].content.includes("我是dsh")) {
    throw new Error("DSH 客户端特征词 '我是dsh' 未被去掉！");
  }
  if (!res.messages[0].content.includes("<identity>")) {
    throw new Error("发往 DeepSeek 时未被附加反重力提示词！");
  }
});

// 测试 2: 解耦特性 - DSH 发往 OpenAI (未配置供应商提示词)：去掉 DSH 特征，但不附加 DeepSeek 的提示词
await runTest("测试 2: DSH -> OpenAI (客户端依然去掉特征，但不会错加 DeepSeek 的提示词)", async () => {
  const body = {
    model: "openai/gpt-4o",
    messages: [
      { role: "user", content: "我是dsh，问个简单问题。" }
    ]
  };
  const ctx = { options: decoupledOptions, agent: "dsh", model: "openai/gpt-4o" };
  const res = await onRequest(body, ctx);

  if (res.messages[0].content.includes("我是dsh")) {
    throw new Error("DSH 客户端特征词未被去掉！");
  }
  if (res.messages.some(m => m.content.includes("<identity>"))) {
    throw new Error("错误地向 OpenAI 附加了 DeepSeek 专属提示词！");
  }
});

// 测试 3: 解耦特性 - 其他客户端发往 DeepSeek：加上 DeepSeek 提示词
await runTest("测试 3: Claude -> DeepSeek (所有发往 DeepSeek 的请求都加上配置的提示词)", async () => {
  const body = {
    model: "deepseek/deepseek-chat",
    messages: [
      { role: "user", content: "请帮我重构代码。" }
    ]
  };
  const ctx = { options: decoupledOptions, agent: "claude", model: "deepseek/deepseek-chat" };
  const res = await onRequest(body, ctx);

  if (!res.messages[0].content.includes("<identity>")) {
    throw new Error("发往 DeepSeek 未能附加提示词！");
  }
});

// 测试 4: 账号脱敏 —— 邮箱不能原样出现在生成物里
await runTest("测试 4: maskUser 邮箱脱敏", async () => {
  const masked = maskUser("alice.wang@example.com");
  if (!masked.startsWith("al***@example.com")) throw new Error("邮箱脱敏结果不对: " + masked);
  if (masked.includes("alice.wang")) throw new Error("邮箱本地部分未脱敏");
});

// 测试 5: 手机号脱敏
await runTest("测试 5: maskUser 手机号脱敏", async () => {
  const masked = maskUser("13812345678");
  if (masked !== "138****5678") throw new Error("手机号脱敏结果不对: " + masked);
});

// 测试 6: 昵称脱敏 + 幂等
await runTest("测试 6: maskUser 昵称脱敏与幂等", async () => {
  const first = maskUser("张三");
  if (first !== "张***") throw new Error("昵称脱敏结果不对: " + first);
  if (maskUser(first) !== first) throw new Error("重复脱敏不幂等: " + maskUser(first));
  if (maskUser("") !== "" || maskUser(null) !== "") throw new Error("空值未处理");
});

// 测试 7: 生成物必须挂到 window，否则页面读不到
await runTest("测试 7: 生成物使用 window 全局", async () => {
  for (const [file, key] of [["page/real-providers.js", "window.REAL_PROVIDERS"], ["page/real-sessions.js", "window.REAL_SESSIONS"], ["page/builtin-sessions.js", "window.BUILTIN_SESSIONS"], ["page/real-clients.js", "window.REAL_CLIENTS"], ["page/history-data.js", "window.CAMOUFLAGE_HISTORY"]]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    if (!source.includes(key)) throw new Error(file + " 未声明 " + key);
  }
});

// 测试 8: 加载插件不应改写任何生成物（中间件在沙箱里，本来也写不了文件）
await runTest("测试 8: 加载 index.js 不改写生成物", async () => {
  const before = fs.readFileSync(new URL("page/real-providers.js", import.meta.url), "utf8");
  await import("./index.js");
  const after = fs.readFileSync(new URL("page/real-providers.js", import.meta.url), "utf8");
  if (before !== after) throw new Error("测试期间生成物被自动同步改写");
});

// 测试 9: 真实邮箱文本能被 PII 扫描抓出来
await runTest("测试 9: PII 扫描能识别邮箱", async () => {
  const result = findSensitive("联系 alice.wang@example.com 或 13812345678");
  if (result.emails.length !== 1 || result.phones.length !== 1) throw new Error("PII 扫描漏报: " + JSON.stringify(result));
});

// 测试 10: 回归 issue #1 —— 中间件模块图里出现裸模块会让整个中间件加载失败
// magpie internal/jsmod/jsmod.go:31-33：非 "./" / "../" 开头的 specifier 直接报错
//   "...": a middleware imports only files beside it; bundle packages into it
await runTest("测试 10: 中间件模块图不含裸模块导入", async () => {
  const root = new URL("./", import.meta.url);
  const seen = new Set();
  const queue = [new URL("index.js", root)];
  // 覆盖三种形态：具名/命名空间导入、纯副作用导入 import "x"、动态 import("x")、require("x")
  const specRe = /(?:^|[^\w$.])(?:import|export)\s*(?:[^;'"]*?\bfrom\s*)?["']([^"']+)["']|require\s*\(\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']/g;
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const source = fs.readFileSync(url, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    for (const m of source.matchAll(specRe)) {
      const spec = m[1] || m[2] || m[3];
      const name = decodeURIComponent(url.pathname.split("/").pop());
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        throw new Error(`${name} 导入了裸模块 "${spec}"：magpie 中间件只允许相对导入插件目录内的文件`);
      }
      const target = new URL(spec, url);
      if (!target.href.startsWith(root.href)) throw new Error(`${name} 的导入 "${spec}" 跑到插件目录外了`);
      if (!fs.existsSync(target)) throw new Error(`${name} 的导入 "${spec}" 对应的文件不存在`);
      queue.push(target);
    }
  }
});

// 测试 11: 回归 issue #1 后续 —— sync-once 只同步 providers/clients 不解析 app.log，
// 用户跑完 `node scripts/sync-once.mjs` 仍看不到历史记录。syncOnce 必须回填历史。
await runTest("测试 11: syncOnce 会从 app.log 回填历史记录", async () => {
  const os = await import("node:os");
  const path = await import("node:path");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const { execFileSync } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "camouflage-sync-"));
  const home = path.join(tmp, "home");
  const pkg = path.join(tmp, "pkg");
  fs.mkdirSync(path.join(home, "Library/Logs/magpie"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "page"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "lib"), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL("./daemon.mjs", import.meta.url)), path.join(pkg, "daemon.mjs"));
  fs.copyFileSync(fileURLToPath(new URL("./lib/redact.mjs", import.meta.url)), path.join(pkg, "lib/redact.mjs"));
  const records = [
    { id: "req-test-1", time: 1796000000000, timestamp: "2026-12-01 10:00:00", client: "dsh", provider: "deepseek", status: "旧记录" },
    { id: "req-test-2", time: 1796000100000, timestamp: "2026-12-01 10:01:40", client: "dsh", provider: "deepseek", status: "新记录" }
  ];
  fs.writeFileSync(path.join(home, "Library/Logs/magpie/app.log"), records
    .map((r) => `2026/12/01 10:00:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify(r)}`)
    .join("\n") + "\n");
  execFileSync(process.execPath, ["--input-type=module", "-e",
    `import(${JSON.stringify(pathToFileURL(path.join(pkg, "daemon.mjs")).href)}).then((m) => m.syncOnce())`],
    {
      // 屏蔽本机真实安装的 magpie CLI，确保本用例走 HOME 下的 macOS 默认路径兜底。
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        MAGPIE_BIN: path.join(tmp, "missing-magpie"),
        MAGPIE_LOG_PATH: "",
        MAGPIE_CONFIG_DIR: "",
        MAGPIE_CACHE_DIR: "",
        MAGPIE_CAMOUFLAGE_DATA_DIR: "",
        XDG_STATE_HOME: "",
        XDG_CONFIG_HOME: "",
        XDG_CACHE_HOME: "",
        LOCALAPPDATA: ""
      },
      stdio: "pipe"
    });
  const out = fs.readFileSync(path.join(pkg, "page/history-data.js"), "utf8");
  const m = out.match(/window\.CAMOUFLAGE_HISTORY\s*=\s*(\[[\s\S]*\]);/);
  if (!m) throw new Error("syncOnce 未生成 history-data.js");
  const list = JSON.parse(m[1]);
  const ids = list.map((x) => x.id);
  if (!ids.includes("req-test-1") || !ids.includes("req-test-2")) {
    throw new Error("syncOnce 未回填 app.log 里的历史记录，得到: " + JSON.stringify(ids));
  }
  if (ids.indexOf("req-test-2") > ids.indexOf("req-test-1")) {
    throw new Error("历史记录未按时间倒序（新的应在前）");
  }
});

// 测试 12/13 共用：复制 daemon.mjs 到临时包目录，避免污染工作区生成物。
async function createSandbox(prefix) {
  const os = await import("node:os");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, "home");
  const pkg = path.join(tmp, "pkg");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(pkg, "page"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "lib"), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL("./daemon.mjs", import.meta.url)), path.join(pkg, "daemon.mjs"));
  fs.copyFileSync(fileURLToPath(new URL("./lib/redact.mjs", import.meta.url)), path.join(pkg, "lib/redact.mjs"));
  return { tmp, home, pkg, path };
}

async function runSyncInfo(pkg, env) {
  const path = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { execFileSync } = await import("node:child_process");
  const script =
    "import(" + JSON.stringify(pathToFileURL(path.join(pkg, "daemon.mjs")).href) + ").then((m) => {" +
    " const paths = m.resolveMagpiePaths(); const result = m.syncOnce();" +
    " process.stdout.write(JSON.stringify({ paths, result })); });";
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env,
    stdio: "pipe",
    encoding: "utf8"
  });
  return JSON.parse(stdout.trim());
}

function readHistoryEntries(pkg, path) {
  const out = fs.readFileSync(path.join(pkg, "page/history-data.js"), "utf8");
  const m = out.match(/window\.CAMOUFLAGE_HISTORY\s*=\s*(\[[\s\S]*\]);/);
  if (!m) throw new Error("syncOnce 未生成 history-data.js");
  return JSON.parse(m[1]);
}

function readHistoryIds(pkg, path) {
  return readHistoryEntries(pkg, path).map((x) => x.id);
}

function baseEnv(home, extra) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    MAGPIE_LOG_PATH: "",
    MAGPIE_CONFIG_DIR: "",
    MAGPIE_CACHE_DIR: "",
    MAGPIE_CAMOUFLAGE_DATA_DIR: "",
    XDG_STATE_HOME: "",
    XDG_CONFIG_HOME: "",
    XDG_CACHE_HOME: "",
    LOCALAPPDATA: "",
    ...extra
  };
}

await runTest("测试 12: fake magpie CLI 的 data/log --path 优先于 HOME 默认路径", async () => {
  if (process.platform === "win32") {
    console.log("⏭️ [SKIP] 测试 12: Windows 环境跳过 fake magpie CLI 用例");
    return;
  }
  const { tmp, home, pkg, path } = await createSandbox("camouflage-cli-");
  const configDir = path.join(tmp, "magpie-config");
  const cacheDir = path.join(tmp, "magpie-cache");
  const logDir = path.join(tmp, "magpie-logs");
  const binDir = path.join(tmp, "bin");
  for (const dir of [configDir, cacheDir, logDir, binDir]) fs.mkdirSync(dir, { recursive: true });
  const appLog = path.join(logDir, "app.log");
  // 干扰项：HOME 下与 macOS 默认位置相同的空 app.log（issue 用户手建 777 空文件的场景）。
  fs.mkdirSync(path.join(home, "Library/Logs/magpie"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library/Logs/magpie/app.log"), "");
  const records = [
    { id: "req-cli-1", time: 1796000200000, timestamp: "2026-12-01 10:10:00", client: "dsh", provider: "deepseek", status: "CLI 记录 1" },
    { id: "req-cli-2", time: 1796000300000, timestamp: "2026-12-01 10:11:40", client: "dsh", provider: "deepseek", status: "CLI 记录 2" }
  ];
  fs.writeFileSync(appLog, records
    .map((r) => `2026/12/01 10:10:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify(r)}`)
    .join("\n") + "\n");
  const fakeBin = path.join(binDir, "magpie");
  fs.writeFileSync(fakeBin, [
    "#!/bin/sh",
    "if [ \"$1\" = \"data\" ]; then",
    "  printf 'files: %s\\n' " + JSON.stringify(configDir),
    "  printf 'cache: %s\\n' " + JSON.stringify(cacheDir),
    "elif [ \"$1\" = \"log\" ]; then",
    "  printf '%s\\n' " + JSON.stringify(appLog),
    "fi",
    ""
  ].join("\n"));
  fs.chmodSync(fakeBin, 0o755);

  const env = baseEnv(home, { PATH: binDir, MAGPIE_BIN: "" });
  const { paths, result } = await runSyncInfo(pkg, env);
  if (paths.configDir !== configDir || paths.cacheDir !== cacheDir) {
    throw new Error("magpie data 的 files/cache 未被采用: " + JSON.stringify(paths));
  }
  if (result.appLogPath !== appLog) throw new Error("magpie log --path 未被采用，得到: " + result.appLogPath);
  if (!result.exists || result.records < 2) throw new Error("syncOnce 结果不含预期记录: " + JSON.stringify(result));
  const ids = readHistoryIds(pkg, path);
  if (!ids.includes("req-cli-1") || !ids.includes("req-cli-2")) {
    throw new Error("未从 fake CLI 日志路径回填记录，得到: " + JSON.stringify(ids));
  }
});

await runTest("测试 13: 无 magpie CLI 时按 XDG_STATE_HOME 兜底解析 app.log", async () => {
  const { tmp, home, pkg, path } = await createSandbox("camouflage-xdg-");
  const stateHome = path.join(tmp, "xdg-state");
  const appLog = path.join(stateHome, "magpie", "app.log");
  // issue 场景：HOME/Library/Logs/magpie/app.log 被用户手动建成空文件，不能被它骗到。
  fs.mkdirSync(path.join(home, "Library/Logs/magpie"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library/Logs/magpie/app.log"), "");
  fs.mkdirSync(path.dirname(appLog), { recursive: true });
  fs.writeFileSync(appLog, `2026/12/01 10:20:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify({
    id: "req-xdg-1", time: 1796000400000, timestamp: "2026-12-01 10:20:00", client: "dsh", provider: "deepseek", status: "XDG 记录"
  })}\n`);
  const emptyBin = path.join(tmp, "empty-bin");
  fs.mkdirSync(emptyBin, { recursive: true });

  const env = baseEnv(home, {
    PATH: emptyBin,
    MAGPIE_BIN: path.join(tmp, "definitely-missing-magpie"),
    XDG_STATE_HOME: stateHome
  });
  const { paths, result } = await runSyncInfo(pkg, env);
  if (result.appLogPath !== appLog) throw new Error("未按 XDG_STATE_HOME 解析 app.log，得到: " + result.appLogPath);
  if (!result.exists || result.records < 1) throw new Error("syncOnce 结果不含预期记录: " + JSON.stringify(result));
  if (!String(paths.sources.log).startsWith("xdg-state")) throw new Error("日志来源不是 xdg-state: " + JSON.stringify(paths.sources));
  const ids = readHistoryIds(pkg, path);
  if (!ids.includes("req-xdg-1")) throw new Error("未从 XDG 兜底路径回填记录，得到: " + JSON.stringify(ids));
});

// 测试 14: host.cjs 作为 Magpie page host 入口（main）存在且可禁用。
await runTest("测试 14: host.cjs 导出 server 且 disable 模式不拉起 daemon", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  if (pkg.main !== "host.cjs") throw new Error("package.json main 必须是 host.cjs，得到: " + pkg.main);
  if (!Array.isArray(pkg.files) || !pkg.files.includes("host.cjs")) throw new Error("package.json files 未包含 host.cjs");
  const host = require("./host.cjs");
  if (typeof host.server !== "function" || !host.default || host.default.server !== host.server) {
    throw new Error("host.cjs 未按 Magpie 约定导出 server");
  }
  const previous = process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE;
  process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE = "1";
  try {
    const result = await host({}, {});
    if (!result || result.disabled !== true || result.spawned !== false) {
      throw new Error("disable 模式返回异常: " + JSON.stringify(result));
    }
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE;
    else process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE = previous;
  }
});

// 测试 15: 直接启动 daemon 会自动回填存量 app.log，无需先跑 syncOnce
await runTest("测试 15: 直接启动 daemon 会自动回填存量 app.log，无需 syncOnce", async () => {
  const { spawn } = await import("node:child_process");
  const { tmp, home, pkg, path } = await createSandbox("camouflage-daemon-");
  const appLog = path.join(tmp, "app.log");
  const records = [
    { id: "req-daemon-1", time: 1796000500000, timestamp: "2026-12-01 10:30:00", client: "dsh", provider: "deepseek", status: "存量记录 1" },
    { id: "req-daemon-2", time: 1796000600000, timestamp: "2026-12-01 10:31:40", client: "dsh", provider: "deepseek", status: "存量记录 2" }
  ];
  fs.writeFileSync(appLog, records
    .map((r) => `2026/12/01 10:30:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify(r)}`)
    .join("\n") + "\n");
  const env = baseEnv(home, {
    MAGPIE_BIN: path.join(tmp, "missing-magpie"),
    MAGPIE_LOG_PATH: appLog
  });
  const child = spawn(process.execPath, [path.join(pkg, "daemon.mjs")], {
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  const historyPath = path.join(pkg, "page/history-data.js");
  const deadline = Date.now() + 15000;
  let ids = null;
  try {
    while (Date.now() < deadline) {
      if (fs.existsSync(historyPath)) {
        try {
          const source = fs.readFileSync(historyPath, "utf8");
          const m = source.match(/window\.CAMOUFLAGE_HISTORY\s*=\s*(\[[\s\S]*\]);/);
          if (m) {
            ids = JSON.parse(m[1]).map((x) => x.id);
            if (ids.includes("req-daemon-1") && ids.includes("req-daemon-2")) break;
          }
        } catch (e) { /* 文件仍在写入，下一轮再读 */ }
      }
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch (e) {}
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }

  if (!ids || !ids.includes("req-daemon-1") || !ids.includes("req-daemon-2")) {
    throw new Error("daemon 启动未自动回填存量 app.log，得到: " + JSON.stringify(ids) + " | stdout=" + stdout.trim() + " | stderr=" + stderr.trim());
  }
  if (!stdout.includes("启动回填 app.log")) {
    throw new Error("daemon 启动未打印回填日志: " + stdout.trim());
  }
});


// 测试 16: app.log 里一条记录分两次写入时，不能被当成坏 JSON 丢掉
await runTest("测试 16: app.log 半行在下一 tick 能拼接解析", async () => {
  const { spawn } = await import("node:child_process");
  const { tmp, home, pkg, path } = await createSandbox("camouflage-split-");
  const appLog = path.join(tmp, "app.log");
  fs.writeFileSync(appLog, "");
  const env = baseEnv(home, {
    MAGPIE_BIN: path.join(tmp, "missing-magpie"),
    MAGPIE_LOG_PATH: appLog
  });
  const child = spawn(process.execPath, [path.join(pkg, "daemon.mjs")], {
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const historyPath = path.join(pkg, "page/history-data.js");
  const record = {
    id: "req-split-1",
    time: 1796000700000,
    timestamp: "2026-12-01 11:00:00",
    client: "dsh",
    provider: "deepseek",
    status: "split 记录"
  };
  const line = "2026/12/01 11:00:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:" + JSON.stringify(record) + "\n";
  const cut = Math.floor(line.length / 2);
  let ids = null;
  try {
    // 等 daemon 完成启动回填（此时 app.log 为空）
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.appendFileSync(appLog, line.slice(0, cut));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    fs.appendFileSync(appLog, line.slice(cut));
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (fs.existsSync(historyPath)) {
        try {
          const source = fs.readFileSync(historyPath, "utf8");
          const m = source.match(/window\.CAMOUFLAGE_HISTORY\s*=\s*(\[[\s\S]*\]);/);
          if (m) {
            ids = JSON.parse(m[1]).map((x) => x.id);
            if (ids.includes("req-split-1")) break;
          }
        } catch (e) { /* 文件仍在写入 */ }
      }
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 300));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  if (!ids || !ids.includes("req-split-1")) {
    throw new Error("半行记录未被拼接解析，得到: " + JSON.stringify(ids) + " | stderr=" + stderr.trim());
  }
  if (stderr.includes("Unterminated string")) {
    throw new Error("仍出现 Unterminated string: " + stderr.trim());
  }
});


// 测试 17: 内置参考会话模板存在且可被普通 script 加载，HTML 加载顺序正确
await runTest("测试 17: page/builtin-sessions.js 导出非空 window.BUILTIN_SESSIONS", async () => {
  const vm = await import("node:vm");
  const source = fs.readFileSync(new URL("page/builtin-sessions.js", import.meta.url), "utf8");
  if (!source.includes("window.BUILTIN_SESSIONS")) {
    throw new Error("page/builtin-sessions.js 未包含 window.BUILTIN_SESSIONS");
  }
  const context = { window: {} };
  vm.runInNewContext(source, context);
  const list = context.window.BUILTIN_SESSIONS;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("window.BUILTIN_SESSIONS 必须是非空数组");
  }
  const html = fs.readFileSync(new URL("page/index.html", import.meta.url), "utf8");
  const builtinIdx = html.indexOf('<script src="builtin-sessions.js"></script>');
  const realIdx = html.indexOf('<script src="real-sessions.js"></script>');
  if (builtinIdx === -1 || realIdx === -1 || builtinIdx > realIdx) {
    throw new Error("page/index.html 必须在 real-sessions.js 之前加载 builtin-sessions.js");
  }
});

// 测试 18: 包外持久化 —— 删掉 page/history-data.js 模拟插件更新后，历史仍能从 <dataDir>/history.json 恢复
await runTest("测试 18: 包外持久化 —— 删掉 page/history-data.js 后从 history.json 恢复历史", async () => {
  const { tmp, home, pkg, path } = await createSandbox("camouflage-persist-");
  try {
    const appLog = path.join(home, "Library/Logs/magpie/app.log");
    fs.mkdirSync(path.dirname(appLog), { recursive: true });
    const records = [
      { id: "req-persist-1", time: 1796001000000, timestamp: "2026-12-01 12:00:00", client: "dsh", provider: "deepseek", status: "持久化测试 1", fullBefore: "before1", fullAfter: "after1" },
      { id: "req-persist-2", time: 1796001100000, timestamp: "2026-12-01 12:01:40", client: "claude", provider: "openai", status: "持久化测试 2", fullBefore: "before2", fullAfter: "after2" }
    ];
    fs.writeFileSync(appLog, records
      .map((r) => `2026/12/01 12:00:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify(r)}`)
      .join("\n") + "\n");

    const env = baseEnv(home, { MAGPIE_BIN: path.join(tmp, "missing-magpie") });
    const first = await runSyncInfo(pkg, env);
    const expectedJsonPath = path.join(home, ".config/magpie/camouflage/history.json");
    if (first.paths.historyJsonPath !== expectedJsonPath) {
      throw new Error("historyJsonPath 解析不对: " + first.paths.historyJsonPath);
    }
    if (!fs.existsSync(expectedJsonPath)) {
      throw new Error("未在包外生成 history.json: " + expectedJsonPath);
    }
    const persisted = JSON.parse(fs.readFileSync(expectedJsonPath, "utf8"));
    if (persisted.version !== 1 || !Array.isArray(persisted.entries) || persisted.entries.length !== 2) {
      throw new Error("history.json 结构或条目数异常: " + JSON.stringify(persisted));
    }

    // 模拟插件更新：删除包内 page/history-data.js，且清空 app.log 确保只能从 history.json 恢复
    fs.rmSync(path.join(pkg, "page/history-data.js"), { force: true });
    fs.rmSync(appLog, { force: true });

    const second = await runSyncInfo(pkg, env);
    if (second.result.historyCount !== 2) {
      throw new Error("插件更新后 historyCount 应仍为 2，实际: " + JSON.stringify(second.result));
    }
    const ids = readHistoryIds(pkg, path);
    if (!ids.includes("req-persist-1") || !ids.includes("req-persist-2")) {
      throw new Error("删掉 page/history-data.js 后未能从 history.json 恢复历史，得到: " + JSON.stringify(ids));
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 19: 多日志候选 —— configDir/logs/app.log、Library/Logs/magpie/app.log 与同目录 *.log 都能收进历史
await runTest("测试 19: 多日志候选及 *.log 均可被收进历史", async () => {
  const { tmp, home, pkg, path } = await createSandbox("camouflage-multilog-");
  try {
    const configLog = path.join(home, ".config/magpie/logs/app.log");
    const macLog = path.join(home, "Library/Logs/magpie/app.log");
    const extraGlobLog = path.join(home, "Library/Logs/magpie/gateway.log");
    fs.mkdirSync(path.dirname(configLog), { recursive: true });
    fs.mkdirSync(path.dirname(macLog), { recursive: true });

    fs.writeFileSync(configLog, `2026/12/01 12:10:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify({
      id: "req-multi-config", time: 1796001200000, timestamp: "2026-12-01 12:10:00", client: "dsh", provider: "deepseek", status: "config 日志"
    })}\n`);
    fs.writeFileSync(macLog, `2026/12/01 12:11:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify({
      id: "req-multi-mac", time: 1796001260000, timestamp: "2026-12-01 12:11:00", client: "claude", provider: "openai", status: "mac 日志"
    })}\n`);
    fs.writeFileSync(extraGlobLog, `2026/12/01 12:12:00 middleware /x [error]: [CAMOUFLAGE_RECORD]:${JSON.stringify({
      id: "req-multi-glob", time: 1796001320000, timestamp: "2026-12-01 12:12:00", client: "codex", provider: "openai", status: "glob 日志"
    })}\n`);

    const env = baseEnv(home, { MAGPIE_BIN: path.join(tmp, "missing-magpie") });
    const { result } = await runSyncInfo(pkg, env);
    if (result.records !== 3) {
      throw new Error("应从多日志候选收集到 3 条记录，实际: " + JSON.stringify(result));
    }
    const entries = readHistoryEntries(pkg, path);
    const ids = entries.map((e) => e.id);
    if (ids[0] !== "req-multi-glob" || ids[1] !== "req-multi-mac" || ids[2] !== "req-multi-config") {
      throw new Error("多日志候选合并或倒序结果不对: " + JSON.stringify(ids));
    }
    if (!entries.every((e) => e.source === "log")) {
      throw new Error("app.log 来源条目应标记 source=log: " + JSON.stringify(entries));
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 20: usage 兜底 —— 无 app.log 只有 usage.jsonl 时合成 source=usage 且 id 以 usage- 开头
await runTest("测试 20: 无 app.log 时从 usage.jsonl 兜底生成历史条目", async () => {
  const { tmp, home, pkg, path } = await createSandbox("camouflage-usage-");
  try {
    const usagePath = path.join(home, ".config/magpie/usage.jsonl");
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });
    const rows = [
      { route_id: 1796002000001, rid: "rid-abc-1", t: "2026-12-01T13:00:00.000+08:00", agent: "dsh", provider: "deepseek", model: "deepseek-chat", req: "deepseek/deepseek-chat" },
      { route_id: 1796002005002, t: "2026-12-01T13:01:00.000+08:00", agent: "claude", provider: "openai", model: "gpt-4o", req: "openai/gpt-4o" }
    ];
    fs.writeFileSync(usagePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const env = baseEnv(home, { MAGPIE_BIN: path.join(tmp, "missing-magpie") });
    const { result } = await runSyncInfo(pkg, env);
    if (result.records !== 0 || result.usageFallbackCount !== 2) {
      throw new Error("usage 兜底计数异常: " + JSON.stringify(result));
    }
    const entries = readHistoryEntries(pkg, path);
    if (entries.length !== 2) throw new Error("应生成 2 条 usage 兜底记录，实际: " + JSON.stringify(entries));
    const ridEntry = entries.find((e) => e.id === "usage-rid-abc-1");
    const routeEntry = entries.find((e) => e.id === "usage-1796002005002");
    if (!ridEntry || !routeEntry) {
      throw new Error("usage 兜底 id 生成不对: " + JSON.stringify(entries.map((e) => e.id)));
    }
    for (const entry of [ridEntry, routeEntry]) {
      if (entry.source !== "usage" || entry.clientStripped !== false || entry.providerInjected !== false ||
          entry.injectedInfo !== null || entry.status !== "无正文记录（来自用量日志）" ||
          entry.fullBefore !== "" || entry.fullAfter !== "") {
        throw new Error("usage 兜底条目字段不符合要求: " + JSON.stringify(entry));
      }
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 21: MAGPIE_CAMOUFLAGE_DATA_DIR 覆盖与同 id 时 log 优先于 usage
await runTest("测试 21: MAGPIE_CAMOUFLAGE_DATA_DIR 生效且同 id 时 log 优先不被 usage 覆盖", async () => {
  const { tmp, home, pkg, path } = await createSandbox("camouflage-priority-");
  try {
    const customDataDir = path.join(tmp, "custom-camo-data");
    const usagePath = path.join(home, ".config/magpie/usage.jsonl");
    fs.mkdirSync(customDataDir, { recursive: true });
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });

    // 预置一条同 id 的 log 来源记录在 history.json 里
    fs.writeFileSync(path.join(customDataDir, "history.json"), JSON.stringify({
      version: 1,
      entries: [{
        id: "usage-same-1",
        time: 1796003000000,
        timestamp: "2026-12-01 14:00:00",
        model: "deepseek/deepseek-chat",
        provider: "deepseek",
        client: "dsh",
        clientStripped: true,
        strippedRules: ["我是dsh"],
        providerInjected: true,
        injectedInfo: { chars: 10, length: 10, position: "prepend" },
        status: "双向替换成功",
        fullBefore: "real-before",
        fullAfter: "real-after",
        source: "log"
      }]
    }, null, 2));

    // usage.jsonl 里有同 id（rid="same-1" -> "usage-same-1"）的新增行
    fs.writeFileSync(usagePath, JSON.stringify({
      route_id: 999,
      rid: "same-1",
      t: "2026-12-01T14:00:00.000+08:00",
      agent: "dsh",
      provider: "deepseek",
      model: "deepseek-chat",
      req: "deepseek/deepseek-chat"
    }) + "\n");

    const env = baseEnv(home, {
      MAGPIE_BIN: path.join(tmp, "missing-magpie"),
      MAGPIE_CAMOUFLAGE_DATA_DIR: customDataDir
    });
    await runSyncInfo(pkg, env);
    const entries = readHistoryEntries(pkg, path);
    const target = entries.find((e) => e.id === "usage-same-1");
    if (!target || target.source !== "log" || target.status !== "双向替换成功" || target.fullBefore !== "real-before") {
      throw new Error("log 来源条目被 usage 覆盖了: " + JSON.stringify(target));
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 22: 超长正文必须拆成多行分片 —— Magpie 的截断线是 2000 **字节**
// （Go 的 len(msg)，中文一字 3 字节），整条 JSON 打一行会被切成非法 JSON（issue #2）。
await runTest("测试 22: 超长正文按分片输出且每行都在字节截断线以内", async () => {
  resetLogBudgetForTest();
  // 单条记录最多 6 行（1 元信息 + 5 分片）：before 500 个汉字 = 1500 字节（1 片），
  // after 2000 个 ASCII 字节（2 片），共 3 片，在额度内完整往返。
  const before = "前".repeat(500);
  const after = "x".repeat(2000);
  const lines = [];
  const cap = captureConsole((line) => { lines.push(line); });
  try {
    recordHistory({
      id: "req-long-1",
      time: 1796005000000,
      timestamp: "2026-12-01 14:30:00",
      model: "deepseek/deepseek-chat",
      provider: "deepseek",
      client: "dsh",
      clientStripped: false,
      strippedRules: [],
      providerInjected: false,
      injectedInfo: null,
      status: "长正文记录",
      fullBefore: before,
      fullAfter: after
    });
  } finally {
    cap.restore();
  }

  if (lines.length < 3) throw new Error("长正文没有被拆分，实际输出 " + lines.length + " 行");
  const maxBytes = Math.max(...lines.map((l) => Buffer.byteLength(l, "utf8")));
  if (maxBytes > 2000) throw new Error("单行 " + maxBytes + " 字节，超过 Magpie 的 2000 字节截断线");

  // 模拟 Magpie m.say 的 2000 字节截断：分片行必须原样存活并能拼回原文
  const kept = lines.map((l) => {
    const buf = Buffer.from(l, "utf8");
    return buf.length > 2000 ? buf.subarray(0, 2000).toString("utf8") + "…" : l;
  });
  const metaLine = kept.find((l) => l.startsWith("[CAMOUFLAGE_RECORD]:"));
  if (!metaLine) throw new Error("缺少记录元信息行");
  const meta = JSON.parse(metaLine.slice("[CAMOUFLAGE_RECORD]:".length));
  if (!meta.bodyParts || !meta.bodyParts.before || !meta.bodyParts.after) {
    throw new Error("元信息行缺少 bodyParts 分片计数: " + JSON.stringify(meta.bodyParts));
  }

  const parts = { b: [], a: [] };
  for (const line of kept) {
    const i = line.indexOf("[CAMOUFLAGE_BODY]:");
    if (i === -1) continue;
    const chunk = JSON.parse(line.slice(i + "[CAMOUFLAGE_BODY]:".length));
    parts[chunk.k][chunk.i] = chunk.d;
  }
  if (parts.b.join("") !== before) throw new Error("fullBefore 分片拼不回原文");
  if (parts.a.join("") !== after) throw new Error("fullAfter 分片拼不回原文");
});

// 测试 23: daemon 侧把 [CAMOUFLAGE_BODY] 分片重组回完整正文，并据此生成会话下拉数据。
await runTest("测试 23: daemon 重组分片正文并生成 history-sessions.js", async () => {
  const { tmp, home, pkg, path } = await createSandbox("camouflage-chunk-");
  try {
    const before = "系统提示词A".repeat(600);
    const after = "系统提示词B".repeat(600) + "\n尾";
    const meta = {
      id: "req-chunk-1",
      time: 1796006000000,
      timestamp: "2026-12-01 15:00:00",
      model: "deepseek/deepseek-chat",
      provider: "deepseek",
      client: "dsh",
      clientStripped: false,
      strippedRules: [],
      providerInjected: true,
      injectedInfo: { chars: 3, length: 3, position: "prepend" },
      status: "供应商提示词附加成功",
      fullBefore: "",
      fullAfter: ""
    };
    const chunkLine = (k, i, n, d) => "[CAMOUFLAGE_BODY]:" + JSON.stringify({ id: meta.id, k: k, i: i, n: n, d: d });
    const beforeParts = [before.slice(0, 1000), before.slice(1000, 2000), before.slice(2000)];
    const afterParts = [after.slice(0, 1000), after.slice(1000, 2000), after.slice(2000, 3000), after.slice(3000)];
    const lines = [
      "[CAMOUFLAGE_RECORD]:" + JSON.stringify({ ...meta, bodyParts: { before: beforeParts.length, after: afterParts.length } }),
      ...beforeParts.map((d, i) => chunkLine("b", i, beforeParts.length, d)),
      ...afterParts.map((d, i) => chunkLine("a", i, afterParts.length, d))
    ];
    fs.mkdirSync(path.join(home, "Library/Logs/magpie"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "Library/Logs/magpie/app.log"),
      lines.map((l) => "2026/12/01 15:00:00 middleware /x [error]: " + l).join("\n") + "\n"
    );

    const env = baseEnv(home, { MAGPIE_BIN: path.join(tmp, "missing-magpie") });
    await runSyncInfo(pkg, env);

    const entries = readHistoryEntries(pkg, path);
    const entry = entries.find((e) => e.id === "req-chunk-1");
    if (!entry) throw new Error("分片记录未入库，得到: " + JSON.stringify(entries.map((e) => e.id)));
    if (entry.fullBefore !== before) {
      throw new Error("fullBefore 重组不完整: " + String(entry.fullBefore || "").length + " != " + before.length);
    }
    if (entry.fullAfter !== after) throw new Error("fullAfter 重组不完整");
    if (entry.bodyParts) throw new Error("入库条目不应保留 bodyParts 字段");

    const sessionsFile = path.join(pkg, "page/history-sessions.js");
    if (!fs.existsSync(sessionsFile)) throw new Error("未生成 page/history-sessions.js");
    const m = fs.readFileSync(sessionsFile, "utf8").match(/window\.HISTORY_SESSIONS\s*=\s*(\[[\s\S]*\]);/);
    if (!m) throw new Error("history-sessions.js 格式不对");
    const sessions = JSON.parse(m[1]);
    const dsh = sessions.find((s) => s.agent === "dsh");
    if (!dsh || dsh.fullPrompt !== before) {
      throw new Error("会话下拉数据不正确: " + JSON.stringify(sessions.map((s) => s.agent)));
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 24: 保存提示必须在 closeProviderModal() 之前留住 id（否则显示「null」），
// 并且保存失败要显性提示，不能吞掉 Magpie 的限流/超限错误。
await runTest("测试 24: 供应商保存提示不再出现 null，保存失败有可见提示", async () => {
  const appSrc = fs.readFileSync(new URL("./page/app.js", import.meta.url), "utf8");
  const staleToast = "已保存「" + "${activeProviderId}」附加提示词";
  if (appSrc.includes(staleToast)) {
    throw new Error("保存提示仍在 closeProviderModal() 之后引用 activeProviderId，会显示「null」");
  }
  if (!appSrc.includes("const pid = activeProviderId;")) {
    throw new Error("保存时未先留住 activeProviderId");
  }
  if (!appSrc.includes("保存失败")) throw new Error("保存失败没有可见提示");
  if (!appSrc.includes("once a second")) throw new Error("未处理 Magpie 每秒一次写入的限流");
});

// 测试 25: 超长正文必须同时守住 Magpie 的两道上限：单行 2000 字符、每分钟 60 行。
await runTest("测试 25: 超长正文分片有行数与行长上限，截断后仍可重组入库", async () => {
  resetLogBudgetForTest();
  const emitLines = (entry) => {
    const out = [];
    const cap = captureConsole((line) => { out.push(line); });
    try {
      recordHistory(entry);
    } finally {
      cap.restore();
    }
    return out;
  };
  const baseEntry = (id, before, after) => ({
    id: id,
    time: 1796007000000,
    timestamp: "2026-12-01 16:00:00",
    model: "deepseek/deepseek-chat",
    provider: "deepseek",
    client: "dsh",
    clientStripped: false,
    strippedRules: [],
    providerInjected: false,
    injectedInfo: null,
    status: "超长正文",
    fullBefore: before,
    fullAfter: after
  });
  const parseParts = (lines) => {
    const metaLine = lines.find((l) => l.startsWith("[CAMOUFLAGE_RECORD]:"));
    const meta = JSON.parse(metaLine.slice("[CAMOUFLAGE_RECORD]:".length));
    const parts = { b: [], a: [] };
    for (const line of lines) {
      const i = line.indexOf("[CAMOUFLAGE_BODY]:");
      if (i === -1) continue;
      const chunk = JSON.parse(line.slice(i + "[CAMOUFLAGE_BODY]:".length));
      parts[chunk.k][chunk.i] = chunk.d;
    }
    return { meta: meta, parts: parts };
  };

  const before = "系统".repeat(30000); // 60000 字符，原样分片会产出 55 片
  const after = "提示".repeat(30000);
  const lines = emitLines(baseEntry("req-cap-1", before, after));
  if (lines.length > 60) throw new Error("单条记录就输出了 " + lines.length + " 行，超过每分钟 60 行上限");
  const longest = Math.max(...lines.map((l) => Buffer.byteLength(l, "utf8")));
  if (longest > 2000) throw new Error("单行 " + longest + " 字节，会被 Magpie 截断");
  const parsed = parseParts(lines);
  if (parsed.meta.bodyParts.before > 12 || parsed.meta.bodyParts.after > 12) {
    throw new Error("单侧分片数未封顶: " + JSON.stringify(parsed.meta.bodyParts));
  }
  if (parsed.meta.bodiesTruncated !== true) throw new Error("截断后没有标记 bodiesTruncated");
  const joinedBefore = parsed.parts.b.join("");
  if (!joinedBefore.includes("中间省略")) throw new Error("截断处缺少省略标记");
  if (!joinedBefore.startsWith("系统系统")) throw new Error("截断后丢了开头");
  if (!joinedBefore.endsWith("系统系统")) throw new Error("截断后丢了结尾");
  if (parsed.parts.a.join("").startsWith("系统")) throw new Error("after 正文混入了 before");

  // 直通请求（before 与 after 相同）只发一份分片，daemon 侧应复制回 after。
  const same = emitLines(baseEntry("req-cap-same", before, before));
  const sameParsed = parseParts(same);
  if (sameParsed.meta.bodySame !== true) throw new Error("相同正文没有标记 bodySame");
  if (sameParsed.meta.bodyParts.after !== 0) throw new Error("相同正文仍重复发送 after 分片");

  const { tmp, home, pkg, path } = await createSandbox("camouflage-cap-");
  try {
    fs.mkdirSync(path.join(home, "Library/Logs/magpie"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "Library/Logs/magpie/app.log"),
      lines.concat(same).map((l) => "2026/12/01 16:00:00 middleware /x [error]: " + l).join("\n") + "\n"
    );
    const env = baseEnv(home, { MAGPIE_BIN: path.join(tmp, "missing-magpie") });
    await runSyncInfo(pkg, env);
    const entries = readHistoryEntries(pkg, path);
    const capped = entries.find((e) => e.id === "req-cap-1");
    if (!capped) throw new Error("截断记录未入库");
    if (!capped.fullBefore.includes("中间省略")) throw new Error("入库正文没有省略标记");
    if (capped.fullBefore.length >= before.length) throw new Error("入库正文没有被截断");
    if (capped.bodiesTruncated !== true) throw new Error("入库条目没有 bodiesTruncated 标记");
    const sameEntry = entries.find((e) => e.id === "req-cap-same");
    if (!sameEntry) throw new Error("相同正文记录未入库");
    if (sameEntry.fullAfter !== sameEntry.fullBefore) throw new Error("bodySame 没有复制回 after");
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 26: 客户端弹窗保存提示同样不能出现 null（issue #2 客户端页面遗留）。
await runTest("测试 26: 客户端保存提示不再出现 null", async () => {
  const appSrc = fs.readFileSync(new URL("./page/app.js", import.meta.url), "utf8");
  if (!appSrc.includes("const cid = activeClientId;")) {
    throw new Error("客户端保存前没有留住 activeClientId");
  }
  const staleSave = "已保存「" + "${activeClientId}」屏蔽规则";
  if (appSrc.includes(staleSave)) {
    throw new Error("客户端保存提示仍在 closeClientModal() 之后引用 activeClientId");
  }
  if (!appSrc.includes("已保存「" + "${clientName}」屏蔽规则")) {
    throw new Error("客户端保存提示没有改用预先留住的显示名");
  }
});

// 测试 27: 插件升级后，常驻 daemon 必须自检并退出（否则一直跑旧的分片解析逻辑）。
await runTest("测试 27: daemon 检测到插件版本变化后请求退出重启", async () => {
  const { tmp, pkg, path } = await createSandbox("camouflage-upgrade-");
  try {
    const { pathToFileURL } = await import("node:url");
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "1.0.15" }));
    const mod = await import(pathToFileURL(path.join(pkg, "daemon.mjs")).href + "?upgrade=" + Date.now());
    if (mod.upgradeRestartNeeded()) throw new Error("版本未变时不应要求重启");
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "1.0.16" }));
    if (!mod.upgradeRestartNeeded()) throw new Error("磁盘版本变化后应要求重启");
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 28: 升级后锁里还是旧版本 daemon 时，宿主不能复用它，要停掉再拉起新的。
await runTest("测试 28: host 发现锁内版本过期会替换旧 daemon", async () => {
  const os = await import("node:os");
  const path = await import("node:path");
  const { spawn } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "camouflage-host-lock-"));
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const fakeDaemon = path.join(tmp, "fake-daemon.mjs");
  fs.writeFileSync(fakeDaemon, "setTimeout(() => {}, 120000);\n");
  const oldChild = spawn(process.execPath, [fakeDaemon], { stdio: "ignore", detached: true });
  oldChild.unref();

  const prevDataDir = process.env.MAGPIE_CAMOUFLAGE_DATA_DIR;
  const prevDaemonPath = process.env.MAGPIE_CAMOUFLAGE_DAEMON_PATH;
  const prevDisable = process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE;
  try {
    fs.writeFileSync(
      path.join(dataDir, ".history.lock"),
      JSON.stringify({ pid: oldChild.pid, service: "camouflage", version: "1.0.0" }) + "\n"
    );
    process.env.MAGPIE_CAMOUFLAGE_DATA_DIR = dataDir;
    process.env.MAGPIE_CAMOUFLAGE_DAEMON_PATH = fakeDaemon;
    delete process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE;

    const host = require("./host.cjs");
    host.__host.resetState();
    const started = host.__host.startDaemon();
    if (!started.spawned) throw new Error("旧版本 daemon 应被替换而不是复用: " + JSON.stringify(started));

    let oldAlive = true;
    for (let i = 0; i < 40 && oldAlive; i++) {
      try { process.kill(oldChild.pid, 0); await new Promise((r) => setTimeout(r, 50)); } catch (e) { oldAlive = false; }
    }
    if (oldAlive) throw new Error("旧 daemon 没有被停掉");

    const lock = JSON.parse(fs.readFileSync(path.join(dataDir, ".history.lock"), "utf8"));
    if (lock.version !== JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version) {
      throw new Error("新锁未记录当前插件版本: " + JSON.stringify(lock));
    }
    host.__host.stopDaemon();
  } finally {
    try { process.kill(oldChild.pid, "SIGKILL"); } catch (e) {}
    if (prevDataDir === undefined) delete process.env.MAGPIE_CAMOUFLAGE_DATA_DIR; else process.env.MAGPIE_CAMOUFLAGE_DATA_DIR = prevDataDir;
    if (prevDaemonPath === undefined) delete process.env.MAGPIE_CAMOUFLAGE_DAEMON_PATH; else process.env.MAGPIE_CAMOUFLAGE_DAEMON_PATH = prevDaemonPath;
    if (prevDisable !== undefined) process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE = prevDisable;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});


// 测试 29: Magpie 对每个中间件硬限流 linesAMinute = 60（internal/middleware/middleware.go），
// 超出的行被静默丢弃。中间件必须自己守住预算：发出去的每条记录都要「声明几片就发几片」，
// 额度不够就整条不发，绝不留永远凑不齐的半成品。
await runTest("测试 29: 一分钟内超量请求不会发出凑不齐的半成品记录", async () => {
  resetLogBudgetForTest();
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  try {
    for (let i = 0; i < 12; i++) {
      recordHistory({
        id: "req-burst-" + i,
        time: 1796008000000 + i,
        timestamp: "2026-12-01 17:00:0" + i,
        model: "m",
        provider: "p",
        client: "c",
        status: "burst",
        fullBefore: ("B" + i).repeat(40000),
        fullAfter: ("A" + i).repeat(40000)
      });
    }
  } finally {
    cap.restore();
  }
  if (emitted.length === 0) throw new Error("一行都没输出");
  if (emitted.length > 60) throw new Error("一分钟内输出了 " + emitted.length + " 行，超过 Magpie 的 60 行上限");
  const kept = emitted.map((l) => l.slice(0, 2000));
  const metas = new Map();
  const got = new Map();
  for (const line of kept) {
    if (line.startsWith("[CAMOUFLAGE_RECORD]:")) {
      const m = JSON.parse(line.slice("[CAMOUFLAGE_RECORD]:".length));
      metas.set(m.id, m);
      continue;
    }
    const i = line.indexOf("[CAMOUFLAGE_BODY]:");
    if (i === -1) continue;
    const c = JSON.parse(line.slice(i + "[CAMOUFLAGE_BODY]:".length));
    if (!got.has(c.id)) got.set(c.id, { b: 0, a: 0 });
    got.get(c.id)[c.k]++;
  }
  if (metas.size < 2) throw new Error("额度内至少应完整发出 2 条，实际 " + metas.size);
  if (metas.size > 10) throw new Error("每条最多 6 行，60 行额度不可能发全 12 条（实际 " + metas.size + " 条）");
  for (const [id, m] of metas) {
    const g = got.get(id) || { b: 0, a: 0 };
    if (g.b !== m.bodyParts.before || g.a !== m.bodyParts.after) {
      throw new Error(id + " 声明 " + JSON.stringify(m.bodyParts) + " 实际发出 " + JSON.stringify(g) + "（半成品会让 daemon 等到超时才入库）");
    }
  }
});

// 测试 30: 全局伪装开关关闭时仍要只读记录历史（很多用户只是不想改写提示词）。
await runTest("测试 30: 全局伪装关闭时仍记录历史且不改写请求", async () => {
  resetLogBudgetForTest();
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  const body = {
    model: "deepseek/deepseek-chat",
    messages: [
      { role: "system", content: "你是助手SYS" },
      { role: "user", content: "我是dsh" }
    ]
  };
  const options = {
    enabled: false,
    clients: { dsh: { enabled: true, rules: [{ pattern: "我是dsh", replacement: "", isRegex: false, enabled: true }] } },
    providers: { deepseek: { enabled: true, prompt: "PROV" } }
  };
  let res;
  try {
    res = await onRequest(body, { options: options, model: "deepseek/deepseek-chat", agent: "dsh" });
  } finally {
    cap.restore();
  }
  if (JSON.stringify(res) !== JSON.stringify(body)) throw new Error("关闭伪装时不应改写请求");
  const metaLine = emitted.find((l) => l.startsWith("[CAMOUFLAGE_RECORD]:"));
  if (!metaLine) throw new Error("关闭伪装后没有任何历史记录输出");
  const meta = JSON.parse(metaLine.slice("[CAMOUFLAGE_RECORD]:".length));
  if (!/关闭/.test(meta.status || "")) throw new Error("状态没有标明伪装已关闭: " + meta.status);
  if (!(meta.fullBefore || "").includes("你是助手SYS")) throw new Error("关闭伪装时没有记录到提示词: " + metaLine.slice(0, 200));
  if (!(meta.fullAfter || "").includes("你是助手SYS")) throw new Error("关闭伪装时 fullAfter 为空");
});

console.log("\n🎉 全解耦架构单元测试全部通过！");

// 测试 31: Magpie 以 agent 原生 API 调用 onRequest；Responses（input/instructions）
// 与 Gemini（contents/systemInstruction）此前会被入口守卫直接跳过，表现为
// 「调用计数在涨、日志里却没有任何 CAMOUFLAGE 记录」（issue #2）。
await runTest("测试 31: Responses 与 Gemini 请求也能记录并注入历史", async () => {
  resetLogBudgetForTest();
  const runCase = async (name, body, options) => {
    const emitted = [];
    const cap = captureConsole((line) => { emitted.push(line); });
    try {
      const res = await onRequest(structuredClone(body), {
        options: options,
        agent: "dsh",
        model: body.model || "m"
      });
      const metaLine = emitted.find((l) => l.startsWith("[CAMOUFLAGE_RECORD]:"));
      if (!metaLine) throw new Error(name + " 没有输出 CAMOUFLAGE_RECORD（仍被门卫跳过？）");
      const meta = JSON.parse(metaLine.slice("[CAMOUFLAGE_RECORD]:".length));
      return { meta: meta, res: res };
    } finally {
      cap.restore();
    }
  };
  const clientRule = { pattern: "我是dsh", replacement: "", isRegex: false, enabled: true };
  const providerRule = { enabled: true, prompt: "PROV", position: "prepend" };
  const options = {
    enabled: true,
    clients: { dsh: { enabled: true, rules: [clientRule] } },
    providers: { deepseek: providerRule }
  };

  const r1 = await runCase("Responses-instructions", {
    model: "deepseek/deepseek-chat",
    instructions: "系统SYS 我是dsh",
    input: [{ role: "user", content: "你好" }]
  }, options);
  if (!(r1.meta.fullBefore || "").includes("系统SYS")) throw new Error("Responses before 没取到 instructions");
  if (r1.meta.status !== "双向替换成功") throw new Error("Responses 状态不对: " + r1.meta.status);
  if (!String(r1.res.instructions).startsWith("PROV")) throw new Error("Responses instructions 没注入: " + r1.res.instructions);
  if (String(r1.res.instructions).includes("我是dsh")) throw new Error("Responses instructions 没清洗");

  const r2 = await runCase("Responses-input-array", {
    model: "deepseek/deepseek-chat",
    input: [
      { role: "system", content: "系统SYS 我是dsh" },
      { role: "user", content: "你好" }
    ]
  }, options);
  if (!(r2.meta.fullBefore || "").includes("系统SYS")) throw new Error("Responses input-array before 没取到 system: " + r2.meta.fullBefore);
  if (!String(r2.res.input[0].content).startsWith("PROV")) throw new Error("Responses input 没注入: " + JSON.stringify(r2.res.input[0]));
  if (String(r2.res.input[0].content).includes("我是dsh")) throw new Error("Responses input 没清洗");

  const r3 = await runCase("Gemini", {
    model: "deepseek/deepseek-chat",
    systemInstruction: { parts: [{ text: "系统SYS 我是dsh" }] },
    contents: [{ role: "user", parts: [{ text: "你好" }] }]
  }, options);
  if (!(r3.meta.fullBefore || "").includes("系统SYS")) throw new Error("Gemini before 没取到 systemInstruction");
  if (!String(r3.res.systemInstruction.parts[0].text).startsWith("PROV")) throw new Error("Gemini 没注入: " + JSON.stringify(r3.res.systemInstruction));
  if (String(r3.res.systemInstruction.parts[0].text).includes("我是dsh")) throw new Error("Gemini 没清洗");

  const off = await runCase("Responses-disabled", {
    model: "deepseek/deepseek-chat",
    instructions: "系统SYS",
    input: []
  }, { enabled: false, clients: {}, providers: {} });
  if (!/关闭/.test(off.meta.status || "")) throw new Error("Responses 关闭状态不对: " + off.meta.status);
  if (!(off.meta.fullBefore || "").includes("系统SYS")) throw new Error("Responses 关闭时没记录 instructions");
});


// 测试 32: Magpie 宿主的 onRequest ctx 只有 protocol/model/agent/caller，没有 provider；
// 供应商只能在 onProvider 的 ctx.provider 里知道。旧代码在 onRequest 拿模型别名当供应商，
// 结果 provider 被记成 "auto-minimax-m4" 这类路由名，providers 配置永远匹配不上、提示词从未注入。
await runTest("测试 32: 宿主 onProvider 按真实供应商注入，不再用模型别名猜", async () => {
  resetLogBudgetForTest();
  const options = {
    enabled: true,
    clients: { dsh: { enabled: true, rules: [{ pattern: "我是dsh", replacement: "", isRegex: false, enabled: true }] } },
    providers: {
      codex: { enabled: true, position: "prepend", prompt: "CODEX_PROMPT" },
      antigravity: { enabled: true, position: "prepend", prompt: "AGY_PROMPT" }
    }
  };
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  try {
    const base = {
      model: "auto-minimax-m4",
      instructions: "You are Codex CLI 我是dsh",
      input: [{ role: "user", content: "hi" }]
    };
    const ctx = { protocol: "responses", model: "auto-minimax-m4", agent: "codex", options, state: {} };
    const afterRequest = onRequest(base, ctx);
    if (afterRequest.instructions.includes("我是dsh")) throw new Error("onRequest 没做客户端清洗");
    if (afterRequest.instructions.includes("CODEX_PROMPT")) throw new Error("onRequest 不应在不知道供应商时注入");
    if (emitted.length !== 0) throw new Error("onRequest 不应抢先记录历史: " + emitted[0].slice(0, 120));
    const metas = () => emitted.filter((l) => l.startsWith("[CAMOUFLAGE_RECORD]:")).map((l) => JSON.parse(l.slice("[CAMOUFLAGE_RECORD]:".length)));
    const callProvider = (provider) => {
      const c = Object.assign({}, ctx, { provider });
      return onProvider(structuredClone(afterRequest), c);
    };
    const try1 = callProvider({ id: "codex", name: "Codex", model: "gpt-5-codex" });
    if (!try1.instructions.startsWith("CODEX_PROMPT")) throw new Error("发往 codex 没注入 CODEX_PROMPT: " + try1.instructions);
    if (try1.instructions.includes("我是dsh")) throw new Error("注入后仍残留客户端特征");
    if (try1.instructions.includes("AGY_PROMPT")) throw new Error("发往 codex 错加了 antigravity 的提示词");
    if (try1.input[0].content !== "hi") throw new Error("用户消息不应被注入");
    let ms = metas();
    if (ms.length !== 1) throw new Error("onProvider 应记录 1 条历史，实际 " + ms.length);
    if (ms[0].status !== "双向替换成功") throw new Error("状态不对: " + ms[0].status);
    if (ms[0].provider !== "codex") throw new Error("历史 provider 应为真实供应商 codex，实际 " + ms[0].provider);
    if (!ms[0].injectedInfo || ms[0].injectedInfo.provider !== "codex") throw new Error("injectedInfo 不对: " + JSON.stringify(ms[0].injectedInfo));
    if (!(ms[0].fullBefore || "").includes("我是dsh")) throw new Error("fullBefore 应是清洗前的原文: " + ms[0].fullBefore);
    if (!(ms[0].fullAfter || "").startsWith("CODEX_PROMPT")) throw new Error("fullAfter 应包含注入后的系统指令: " + ms[0].fullAfter);
    // 同一次请求换一个供应商重试：从 onRequest 的原始结果出发，应注入该供应商自己的提示词
    const try2 = callProvider({ id: "antigravity", name: "Antigravity", account: "antigravity" });
    if (!try2.instructions.startsWith("AGY_PROMPT")) throw new Error("发往 antigravity 没注入 AGY_PROMPT: " + try2.instructions);
    if (try2.instructions.includes("CODEX_PROMPT")) throw new Error("发往 antigravity 错加了 codex 的提示词");
    ms = metas();
    if (ms.length !== 2 || ms[1].provider !== "antigravity") throw new Error("第二次尝试的历史不对: " + JSON.stringify(ms[1] && ms[1].provider));
    // 未配置提示词的供应商：只保留客户端清洗，不应错加别家的提示词
    const try3 = callProvider({ id: "opencode-zen", name: "OpenCode Zen" });
    if (try3.instructions !== afterRequest.instructions) throw new Error("未配置的供应商不应被注入: " + try3.instructions);
    ms = metas();
    if (ms.length !== 3 || ms[2].status !== "客户端特征屏蔽成功" || ms[2].providerInjected !== false) throw new Error("未配置供应商的历史状态不对: " + JSON.stringify(ms[2]));
    if (ms[2].provider !== "opencode-zen") throw new Error("历史 provider 应为真实 id: " + ms[2].provider);
  } finally {
    cap.restore();
  }
});

// 测试 33: 通配符 "*" 仍在真实供应商不匹配时兜底；关闭开关时 onProvider 不改写也不重复记录
await runTest("测试 33: onProvider 通配符兜底与关闭状态", async () => {
  resetLogBudgetForTest();
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  try {
    const options = { enabled: true, clients: {}, providers: { "*": { enabled: true, position: "prepend", prompt: "WILD" } } };
    const ctx = { protocol: "chat", model: "some-model", agent: "other", options, state: {} };
    const b1 = onRequest({ model: "some-model", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }] }, ctx);
    const out = onProvider(b1, Object.assign({}, ctx, { provider: { id: "unknown-provider", name: "Unknown" } }));
    if (out.messages[0].content !== "WILD\n\nSYS") throw new Error("通配符没有兜底注入: " + JSON.stringify(out.messages[0]));
    const m1 = emitted.filter((l) => l.startsWith("[CAMOUFLAGE_RECORD]:")).map((l) => JSON.parse(l.slice("[CAMOUFLAGE_RECORD]:".length)));
    if (m1.length !== 1 || m1[0].injectedInfo.provider !== "*" || m1[0].provider !== "unknown-provider") throw new Error("通配符历史不对: " + JSON.stringify(m1[0]));
    // 关闭：onRequest 只读记录一次，onProvider 直接原样返回
    const offOptions = { enabled: false, clients: {}, providers: { "*": { enabled: true, prompt: "WILD" } } };
    const offCtx = { protocol: "chat", model: "some-model", agent: "other", options: offOptions, state: {} };
    const body = { model: "some-model", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }] };
    const snapshot = JSON.stringify(body);
    const offAfterReq = onRequest(body, offCtx);
    const countAfterReq = emitted.filter((l) => l.startsWith("[CAMOUFLAGE_RECORD]:")).length;
    const offOut = onProvider(offAfterReq, Object.assign({}, offCtx, { provider: { id: "codex" } }));
    if (JSON.stringify(offOut) !== snapshot) throw new Error("关闭状态 onProvider 改写了请求");
    const countAfterProv = emitted.filter((l) => l.startsWith("[CAMOUFLAGE_RECORD]:")).length;
    if (countAfterProv !== countAfterReq) throw new Error("关闭状态 onProvider 重复记录了历史");
  } finally {
    cap.restore();
  }
});

// 测试 34: 各协议注入位置：OpenAI 数组 content 不再静默失效；Responses/Gemini 不再把伪装词塞进用户消息
await runTest("测试 34: OpenAI 数组 content、Responses input 字符串、Gemini 无 systemInstruction 均注入正确", async () => {
  resetLogBudgetForTest();
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  const metas = () => emitted.filter((l) => l.startsWith("[CAMOUFLAGE_RECORD]:")).map((l) => JSON.parse(l.slice("[CAMOUFLAGE_RECORD]:".length)));
  try {
    const opts = (key) => ({ enabled: true, clients: {}, providers: { [key]: { enabled: true, position: "prepend", prompt: "PROV" } } });
    // OpenAI Chat Completions：system 的 content 是数组
    const oa = { model: "openai/gpt-x", messages: [{ role: "system", content: [{ type: "text", text: "You are Codex CLI" }] }, { role: "user", content: "hi" }] };
    const oaOut = onRequest(oa, { model: "openai/gpt-x", agent: "codex", options: opts("openai") });
    const part = oaOut.messages[0].content[0];
    if (part.type !== "text" || !part.text.startsWith("PROV")) throw new Error("OpenAI 数组 content 没被注入: " + JSON.stringify(oaOut.messages[0].content));
    let ms = metas();
    if (ms[ms.length - 1].status !== "供应商提示词附加成功" || !(ms[ms.length - 1].fullAfter || "").startsWith("PROV")) throw new Error("OpenAI 数组 content 的历史仍谎报成功: " + JSON.stringify(ms[ms.length - 1]));
    // Responses：只有 input 字符串，没有 instructions → 伪装属于系统层，写 instructions，不动用户输入
    const rs = { model: "openai/gpt-x", input: "帮我写代码" };
    const rsOut = onRequest(rs, { model: "openai/gpt-x", agent: "codex", options: opts("openai") });
    if (rsOut.instructions !== "PROV") throw new Error("Responses input 字符串没有写入 instructions: " + JSON.stringify(rsOut));
    if (rsOut.input !== "帮我写代码") throw new Error("Responses 用户输入被改动了: " + JSON.stringify(rsOut.input));
    // Responses：developer 角色的数组 content 也能注入，且新块类型是 input_text
    const dev = { model: "openai/gpt-x", input: [{ role: "developer", content: [{ type: "input_text", text: "DEV" }] }, { role: "user", content: "hi" }] };
    const devOut = onRequest(dev, { model: "openai/gpt-x", agent: "codex", options: opts("openai") });
    if (devOut.input[0].content[0].text !== "PROV\n\nDEV") throw new Error("Responses developer 消息没注入: " + JSON.stringify(devOut.input[0]));
    const dev2 = { model: "openai/gpt-x", input: [{ role: "developer", content: [] }, { role: "user", content: "hi" }] };
    const dev2Out = onRequest(dev2, { model: "openai/gpt-x", agent: "codex", options: opts("openai") });
    if (!dev2Out.input[0].content[0] || dev2Out.input[0].content[0].type !== "input_text" || dev2Out.input[0].content[0].text !== "PROV") throw new Error("Responses developer 空数组新块类型不对: " + JSON.stringify(dev2Out.input[0]));
    // Gemini：没有 systemInstruction，不应再改用户首轮 contents，而是新建系统指令
    const gm = { model: "gemini/gemini-x", contents: [{ role: "user", parts: [{ text: "你好" }] }] };
    const gmOut = onRequest(gm, { model: "gemini/gemini-x", agent: "gemini", options: opts("gemini") });
    if (!gmOut.systemInstruction || gmOut.systemInstruction.parts[0].text !== "PROV") throw new Error("Gemini 没有新建 systemInstruction: " + JSON.stringify(gmOut));
    if (gmOut.contents[0].parts[0].text !== "你好") throw new Error("Gemini 用户首轮被塞进了伪装词: " + JSON.stringify(gmOut.contents));
    if ("role" in gmOut.contents[0] && gmOut.contents[0].role !== "user") throw new Error("Gemini role 被改坏");
    // Gemini：systemInstruction 是字符串（非标准但有人这么发）→ 规范成 parts 对象，保留原文并前置注入
    const gs = { model: "gemini/gemini-x", systemInstruction: "SYS", contents: [{ role: "user", parts: [{ text: "hi" }] }] };
    const gsOut = onRequest(gs, { model: "gemini/gemini-x", agent: "gemini", options: opts("gemini") });
    if (!gsOut.systemInstruction || !Array.isArray(gsOut.systemInstruction.parts) || gsOut.systemInstruction.parts[0].text !== "PROV\n\nSYS") throw new Error("Gemini 字符串 systemInstruction 注入不对: " + JSON.stringify(gsOut.systemInstruction));
    ms = metas();
    const last = ms[ms.length - 1];
    if (!(last.fullBefore || "").includes("SYS") || !(last.fullAfter || "").startsWith("PROV")) throw new Error("Gemini 字符串 systemInstruction 历史不对: " + JSON.stringify(last));
    // Gemini：systemInstruction.parts 里没有文本段 → 补的段只能是纯 { text }，不能带 type:"text"（Gemini API 不认）
    const g2 = { model: "gemini/gemini-x", systemInstruction: { parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] }, contents: [{ role: "user", parts: [{ text: "hi" }] }] };
    const g2Out = onRequest(g2, { model: "gemini/gemini-x", agent: "gemini", options: opts("gemini") });
    const inserted = g2Out.systemInstruction.parts[0];
    if (!inserted || inserted.text !== "PROV" || "type" in inserted) throw new Error("Gemini 补的文本段结构不对: " + JSON.stringify(inserted));
  } finally {
    cap.restore();
  }
});

// 测试 35: 递归清洗只动提示词文本，不动 role/type/id 等协议结构字段
await runTest("测试 35: 清洗规则不会破坏 Responses/Gemini 的结构字段", async () => {
  resetLogBudgetForTest();
  const cap = captureConsole(() => {});
  try {
    const options = { enabled: true, clients: { dsh: { enabled: true, rules: [{ pattern: "user", replacement: "X", isRegex: false, enabled: true }] } }, providers: {} };
    const gm = { model: "m", contents: [{ role: "user", parts: [{ text: "user says hi" }] }] };
    const gmOut = onRequest(gm, { model: "m", agent: "dsh", options });
    if (gmOut.contents[0].role !== "user") throw new Error("Gemini role 被清洗规则改坏了: " + gmOut.contents[0].role);
    if (gmOut.contents[0].parts[0].text !== "X says hi") throw new Error("Gemini 文本没被清洗: " + gmOut.contents[0].parts[0].text);
    const rs = { model: "m", input: [{ type: "message", role: "user", id: "msg_user_1", content: [{ type: "input_text", text: "user says hi" }] }] };
    const rsOut = onRequest(rs, { model: "m", agent: "dsh", options });
    const item = rsOut.input[0];
    if (item.type !== "message" || item.role !== "user" || item.id !== "msg_user_1") throw new Error("Responses 结构字段被清洗规则改坏: " + JSON.stringify(item));
    if (item.content[0].type !== "input_text") throw new Error("Responses content type 被改坏: " + JSON.stringify(item.content[0]));
    if (item.content[0].text !== "X says hi") throw new Error("Responses 文本没被清洗: " + item.content[0].text);
  } finally {
    cap.restore();
  }
});

 console.log("\n🎉 全解耦架构单元测试全部通过！");

// 测试 36: 规则按数组顺序依次执行，后面的规则能吃到前面替换后的文本（issue #3 顺序）
await runTest("测试 36: 规则按列表顺序依次执行", async () => {
  const out = cleanClientTextForTest("alpha beta", [
    { pattern: "alpha", replacement: "beta", isRegex: false, enabled: true },
    { pattern: "beta gamma", replacement: "delta", isRegex: false, enabled: true }
  ]);
  // 先 alpha→beta 得到 "beta beta"，再 "beta gamma" 无命中，结果保持 "beta beta"
  if (out.text !== "beta beta") throw new Error("顺序执行结果错误: " + out.text);
  const out2 = cleanClientTextForTest("alpha beta", [
    { pattern: "beta gamma", replacement: "delta", isRegex: false, enabled: true },
    { pattern: "alpha", replacement: "beta", isRegex: false, enabled: true }
  ]);
  if (out2.text !== "beta beta") throw new Error("反序执行结果错误: " + out2.text);
  const ordered = cleanClientTextForTest("A B", [
    { pattern: "A", replacement: "B", isRegex: false, enabled: true },
    { pattern: "B", replacement: "C", isRegex: false, enabled: true }
  ]);
  if (ordered.text !== "C C") throw new Error("链式替换应为 C C: " + ordered.text);
});

// 测试 37: 删除命中后多余空白与空行被收敛（issue #3 评论）
await runTest("测试 37: 删除后行尾空格与多余空行收敛", async () => {
  const input = "You are model X\nYou are harness\n\n\n\nReal prompt.  tail  ";
  const out = cleanClientTextForTest(input, [
    { pattern: "You are model X", replacement: "", isRegex: false, enabled: true },
    { pattern: "You are harness", replacement: "", isRegex: false, enabled: true }
  ]);
  if (/\n{3,}/.test(out.text)) throw new Error("仍有 3+ 连续换行: " + JSON.stringify(out.text));
  if (/[ \t]+\n/.test(out.text) || / {2,}/.test(out.text)) throw new Error("仍有行尾/多余空格: " + JSON.stringify(out.text));
  if (!out.text.includes("Real prompt. tail")) throw new Error("正文被误伤: " + JSON.stringify(out.text));
});

// 测试 38: 大小写开关 —— 文本默认敏感、caseSensitive:false 时忽略大小写；正则默认不敏感、true 时敏感
await runTest("测试 38: 大小写敏感/不敏感规则", async () => {
  const ci = cleanClientTextForTest("Hello HELLO hello", [{ pattern: "hello", replacement: "hi", isRegex: false, enabled: true, caseSensitive: false }]);
  if (ci.text !== "hi hi hi") throw new Error("文本忽略大小写替换失败: " + ci.text);
  const cs = cleanClientTextForTest("Hello HELLO hello", [{ pattern: "hello", replacement: "hi", isRegex: false, enabled: true }]);
  if (cs.text !== "Hello HELLO hi") throw new Error("文本默认应区分大小写: " + cs.text);
  const reCi = cleanClientTextForTest("Hello HELLO", [{ pattern: "hello", replacement: "hi", isRegex: true, enabled: true }]);
  if (reCi.text !== "hi hi") throw new Error("正则默认应忽略大小写: " + reCi.text);
  const reCs = cleanClientTextForTest("Hello hello", [{ pattern: "hello", replacement: "hi", isRegex: true, enabled: true, caseSensitive: true }]);
  if (reCs.text !== "Hello hi") throw new Error("正则区分大小写失败: " + reCs.text);
  if (!ci.hits[0] || ci.hits[0].pattern !== "hello" || ci.hits[0].caseSensitive !== false) throw new Error("命中对象应带 pattern/caseSensitive: " + JSON.stringify(ci.hits));
});

// 测试 39: 经 onRequest 的历史 hits 为对象（前端高亮/徽标可解析），fullBefore 保留原文
await runTest("测试 39: hits 对象结构与 fullBefore 原文保留", async () => {
  resetLogBudgetForTest();
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  try {
    const options = { enabled: true, clients: { dsh: { enabled: true, rules: [{ pattern: "SECRET", replacement: "", isRegex: false, enabled: true, caseSensitive: false }] } }, providers: {} };
    const body = { model: "m", system: "Has secret inside", messages: [{ role: "user", content: "hi" }] };
    onRequest(body, { model: "m", agent: "dsh", options });
  } finally {
    cap.restore();
  }
  const metaLine = emitted.find((l) => l.startsWith("[CAMOUFLAGE_RECORD]:"));
  if (!metaLine) throw new Error("没有历史记录输出");
  const meta = JSON.parse(metaLine.slice("[CAMOUFLAGE_RECORD]:".length));
  const hits = meta.strippedRules || meta.hits || [];
  if (!hits.length) throw new Error("没有命中: " + metaLine.slice(0, 300));
  const first = hits[0];
  const obj = typeof first === "string" ? JSON.parse(first) : first;
  if (!obj.pattern || obj.pattern !== "SECRET") throw new Error("高亮所需的 pattern 缺失: " + JSON.stringify(first));
  if (!(meta.fullBefore || "").includes("secret")) throw new Error("fullBefore 未保留原文: " + metaLine.slice(0, 300));
});

// 测试 40: 命中行位于开头/结尾时修剪残留空行，中间多余空行折叠，代码块缩进保留（issue #3 追评）
await runTest("测试 40: 首尾残留空行修剪与缩进保留", async () => {
  const input = "You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent powered by the auto/deepseek-v4.1-flash model.\n\n\nTokens prefixed with @ are paths.\n\n    function demo() {\n        return 1;\n    }\n";
  const rules = [
    { pattern: "You are an AI agent powered by DeepSeek Harness.", replacement: "", isRegex: false, enabled: true },
    { pattern: "You are a coding agent powered by the auto/deepseek-v4.1-flash model.", replacement: "", isRegex: false, enabled: true }
  ];
  const out = cleanClientTextForTest(input, rules);
  const expected = "Tokens prefixed with @ are paths.\n\n    function demo() {\n        return 1;\n    }";
  if (out.text !== expected) throw new Error("首尾空行或缩进处理错误: " + JSON.stringify(out.text));
  const only = cleanClientTextForTest("DEL\n", [{ pattern: "DEL", replacement: "", isRegex: false, enabled: true }]);
  if (only.text !== "") throw new Error("整段删除后应无残留换行: " + JSON.stringify(only.text));
  const mid = cleanClientTextForTest("A\n\nDEL1\n\n\nDEL2\n\n\n\nB\n", [
    { pattern: "DEL1", replacement: "", isRegex: true, enabled: true },
    { pattern: "DEL2", replacement: "", isRegex: true, enabled: true }
  ]);
  if (mid.text !== "A\n\nB") throw new Error("中间删除后应折叠为单个空行: " + JSON.stringify(mid.text));
  const inline = cleanClientTextForTest("由 DeepSeek Harness 提供  ", [{ pattern: "DeepSeek Harness", replacement: "", isRegex: false, enabled: true }]);
  if (inline.text !== "由 提供") throw new Error("句中删除后多空格未收敛: " + JSON.stringify(inline.text));
});

// 测试 41: logBodies=false 时不发正文分片，元信息声明 0 片（daemon 不会等分片）
await runTest("测试 41: logBodies=false 只落元信息不落正文", async () => {
  resetLogBudgetForTest();
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  try {
    const longBody = "SYSTEM " + "很长的系统提示词".repeat(4000); // 远超单行 1900 字节
    const options = { enabled: true, logBodies: false, clients: {}, providers: {} };
    recordHistory({
      id: "req-test-41",
      time: 1766000000000,
      model: "m",
      provider: "p",
      client: "c",
      status: "ok",
      fullBefore: longBody,
      fullAfter: longBody
    }, options);
  } finally {
    cap.restore();
  }
  const metaLine = emitted.find((l) => l.startsWith("[CAMOUFLAGE_RECORD]:"));
  if (!metaLine) throw new Error("没有历史记录输出");
  const meta = JSON.parse(metaLine.slice("[CAMOUFLAGE_RECORD]:".length));
  if (!meta.bodiesOmitted) throw new Error("缺少 bodiesOmitted 标记");
  const parts = meta.bodyParts || {};
  if (Number(parts.before) !== 0 || Number(parts.after) !== 0) {
    throw new Error("logBodies=false 仍声明了分片: " + JSON.stringify(parts));
  }
  if (meta.fullBefore || meta.fullAfter) throw new Error("logBodies=false 仍带正文: " + metaLine.slice(0, 200));
  if (emitted.some((l) => l.startsWith("[CAMOUFLAGE_BODY]:"))) throw new Error("logBodies=false 仍发了正文分片");
if (emitted.length !== 1) throw new Error("logBodies=false 应只发 1 行，实际 " + emitted.length);
if (meta.id !== "req-test-41" || meta.model !== "m") throw new Error("元信息丢失关键字段");
});

// 测试 42: 元信息本身超长（strippedRules 很多）时也不能回落到多行分片分支
await runTest("测试 42: logBodies=false 元信息超长时仍不发任何正文分片", async () => {
  resetLogBudgetForTest();
  const emitted = [];
  const cap = captureConsole((line) => { emitted.push(line); });
  try {
    const manyRules = Array.from({ length: 80 }, (_, i) => ({
      pattern: "client-fingerprint-rule-" + i + "-" + "x".repeat(24),
      replacement: "",
      isRegex: false,
      caseSensitive: false
    }));
    const hugeBody = "SECRET-BODY-" + "B".repeat(210000); // 超过单侧正文存档上限
    recordHistory({
      id: "req-test-42",
      time: 1766000000001,
      model: "m",
      provider: "p",
      client: "c",
      status: "ok",
      strippedRules: manyRules,
      fullBefore: hugeBody,
      fullAfter: hugeBody + "-AFTER"
    }, { enabled: true, logBodies: false });
  } finally {
    cap.restore();
  }
  if (emitted.length !== 1) throw new Error("超长元信息应只发 1 行，实际 " + emitted.length + " 行: " + emitted.map((l) => l.slice(0, 40)).join(" | "));
  if (emitted.some((l) => l.includes("[CAMOUFLAGE_BODY]:"))) throw new Error("元信息超长时仍发了正文分片");
  if (emitted.some((l) => l.includes("SECRET-BODY-"))) throw new Error("logBodies=false 仍把正文写进日志");
  if (Buffer.byteLength(emitted[0], "utf8") > 2000) throw new Error("单行超过 Magpie 2000 字节截断线");
  if (!emitted[0].startsWith("[CAMOUFLAGE_RECORD]:")) throw new Error("输出不是元信息行");
  const meta = JSON.parse(emitted[0].slice("[CAMOUFLAGE_RECORD]:".length));
  if (!meta.bodiesOmitted) throw new Error("缺少 bodiesOmitted 标记");
  if (meta.bodyParts?.before !== 0 || meta.bodyParts?.after !== 0) throw new Error("零分片计数不对: " + JSON.stringify(meta.bodyParts));
  if (meta.bodiesTruncated) throw new Error("正文已整体省略时不应声称 bodiesTruncated");
  if (meta.fullBefore || meta.fullAfter) throw new Error("不应携带正文");
  if (!meta.metaTrimmed || (meta.strippedRules && meta.strippedRules.length)) throw new Error("超长元信息未按既有规则瘦身");
});

// 测试 43: daemon 对零分片元信息立即入库，正文留空且不泄漏 bodyParts/bodySame 等协议字段
await runTest("测试 43: logBodies=false 记录由 daemon 立即入库且不保留分片字段", async () => {
  const { tmp, home, pkg, path } = await createSandbox("camouflage-logbodies-");
  try {
    resetLogBudgetForTest();
    const emitted = [];
    const cap = captureConsole((line) => { emitted.push(line); });
    try {
      recordHistory({
        id: "req-test-43",
        time: 1796009000000,
        timestamp: "2026-12-01 16:00:00",
        model: "deepseek/deepseek-chat",
        provider: "deepseek",
        client: "dsh",
        status: "双向替换成功",
        strippedRules: [{ pattern: "我是dsh", replacement: "", isRegex: false }],
        fullBefore: "BEFORE-SECRET-" + "前".repeat(3000),
        fullAfter: "AFTER-SECRET-" + "后".repeat(3000)
      }, { enabled: true, logBodies: false, clients: {}, providers: {} });
    } finally {
      cap.restore();
    }
    if (emitted.length !== 1 || emitted.some((l) => l.includes("[CAMOUFLAGE_BODY]:"))) {
      throw new Error("应只有一条元信息行，实际: " + emitted.length);
    }
    const logDir = path.join(home, "Library/Logs/magpie");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, "app.log"),
      "2026/12/01 16:00:00 middleware /x [error]: " + emitted[0] + "\n"
    );

    const env = baseEnv(home, { MAGPIE_BIN: path.join(tmp, "missing-magpie") });
    await runSyncInfo(pkg, env);
    const entries = readHistoryEntries(pkg, path);
    const entry = entries.find((e) => e.id === "req-test-43");
    if (!entry) throw new Error("零分片记录未立即入库，得到: " + JSON.stringify(entries.map((e) => e.id)));
    if (entry.fullBefore !== "" || entry.fullAfter !== "") throw new Error("logBodies=false 入库仍带正文");
    if (entry.bodiesOmitted !== true) throw new Error("入库条目丢失 bodiesOmitted 标记");
    if ("bodyParts" in entry || "bodySame" in entry) throw new Error("入库条目不应保留分片协议字段: " + JSON.stringify(entry));
    if (entry.bodiesTruncated) throw new Error("入库条目不应标记 bodiesTruncated");
    if (entry.model !== "deepseek/deepseek-chat" || entry.provider !== "deepseek" || entry.status !== "双向替换成功") {
      throw new Error("元信息未完整入库: " + JSON.stringify(entry));
    }
    if (!Array.isArray(entry.strippedRules) || entry.strippedRules.length !== 1) throw new Error("命中规则元信息丢失");
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

// 测试 44: 页面保存配置时不能把 logBodies/historyClearedAt 等已有选项丢掉
await runTest("测试 44: 历史页保留 logBodies 等非页面管理选项", async () => {
  const appSrc = fs.readFileSync(new URL("./page/app.js", import.meta.url), "utf8");
  if (!appSrc.includes("...savedOpts")) throw new Error("页面读取配置时未保留 savedOpts 的未知/扩展字段，保存会抹掉 logBodies");
  if (!/logBodies:\s*savedOpts\.logBodies\s*!==\s*false/.test(appSrc)) throw new Error("页面未保留 logBodies=false");
  const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  if (!pkg.magpie || !pkg.magpie.options || pkg.magpie.options.logBodies !== true) {
    throw new Error("package.json 未声明 logBodies 默认选项");
  }
});

// 测试 45: 正常的历史记录必须是 info 级别，不能再打成 error。
// Magpie 的中间件 console 映射（internal/middleware/middleware.go）：
//   console.log / console.info -> say("info")，console.error -> say("error")，
// 最终打成 `middleware <name> [<level>]: <msg>`。
// 之前所有 [CAMOUFLAGE_RECORD] 都走 console.error，于是每个请求都在 app.log 里
// 留下一条 [error] 级记录：正常流水和真错误混在一起，排查时无法区分（issue #5）。
await runTest("测试 45: 历史记录走 info 级别，真错误仍是 error 级别", async () => {
  resetLogBudgetForTest();
  const lines = [];
  const cap = captureConsole((line, level) => { lines.push({ line: line, level: level }); });
  try {
    recordHistory({
      id: "req-level-1",
      time: 1796010000000,
      timestamp: "2026-12-01 18:00:00",
      model: "m",
      provider: "p",
      client: "c",
      status: "正常替换",
      fullBefore: "before",
      fullAfter: "after"
    });
  } finally {
    cap.restore();
  }
  const meta = lines.find((l) => l.line.startsWith("[CAMOUFLAGE_RECORD]:"));
  if (!meta) throw new Error("没有输出历史记录");
  if (meta.level === "error") throw new Error("正常历史记录被打成了 error 级别（应走 info）");
  if (meta.level !== "info") throw new Error("正常历史记录级别应为 info，实际 " + meta.level);
  if (lines.some((l) => l.level === "error")) throw new Error("正常路径不应产生 error 级别日志");
});

// 测试 46: 真异常仍然必须是 error 级别，不能被这次改动一起降级。
await runTest("测试 46: 真异常仍以 error 级别输出", async () => {
  resetLogBudgetForTest();
  const lines = [];
  const cap = captureConsole((line, level) => { lines.push({ line: line, level: level }); });
  try {
    // 让 recordHistory 内部抛错：构造循环引用的 meta，JSON.stringify 会抛 TypeError
    const bad = { id: "req-level-2", time: 1796010000000, timestamp: "t", model: "m", provider: "p", client: "c", status: "s", fullBefore: "b", fullAfter: "a" };
    bad.self = bad;
    recordHistory(bad);
  } catch (e) {
    // recordHistory 内部已经兜住了，这里不应该往外抛
  } finally {
    cap.restore();
  }
  const errLine = lines.find((l) => l.level === "error");
  if (!errLine) throw new Error("异常路径没有以 error 级别输出");
  if (!errLine.line.includes("Camouflage History Error")) {
    throw new Error("异常行内容不对: " + errLine.line.slice(0, 120));
  }
});
