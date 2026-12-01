// test.js - Unit tests for Camouflage plugin (全解耦架构)

// index.js 是 magpie 中间件：它和它导入的文件里不得出现任何裸模块导入
// （node: 内置也不行，magpie 的 jsmod 只允许相对导入插件目录内的文件），见测试 10。
const { onRequest } = await import('./index.js');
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

function readHistoryIds(pkg, path) {
  const out = fs.readFileSync(path.join(pkg, "page/history-data.js"), "utf8");
  const m = out.match(/window\.CAMOUFLAGE_HISTORY\s*=\s*(\[[\s\S]*\]);/);
  if (!m) throw new Error("syncOnce 未生成 history-data.js");
  return JSON.parse(m[1]).map((x) => x.id);
}

function baseEnv(home, extra) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    MAGPIE_LOG_PATH: "",
    MAGPIE_CONFIG_DIR: "",
    MAGPIE_CACHE_DIR: "",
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

console.log("\n🎉 全解耦架构单元测试全部通过！");
