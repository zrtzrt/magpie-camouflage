// daemon.mjs - 实时同步 Magpie 网关请求与历史记录
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { maskUser } from "./lib/redact.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PACKAGE_JSON_PATH = path.join(__dirname, "package.json");

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
    return pkg && pkg.version ? String(pkg.version) : "";
  } catch (_) {
    return "";
  }
}

// daemon 是 detached 常驻进程：插件升级后它仍在内存里跑旧代码（分片解析逻辑已经变了），
// 历史就会一直按旧规则写，用户看到的是「升级了还是读不出正文」（issue #2 后续）。
// 自检到磁盘版本变了就退出，让宿主按新的 daemon.mjs 重新拉起。
const LOADED_VERSION = readPackageVersion();

export function upgradeRestartNeeded() {
  const onDisk = readPackageVersion();
  return Boolean(LOADED_VERSION && onDisk && onDisk !== LOADED_VERSION);
}

/**
 * 解析用户主目录：HOME -> USERPROFILE -> os.homedir()，且必须是存在的绝对路径。
 * 容器里的 HOME 可能缺失或指向不存在的目录，不能直接拿 process.env.HOME 拼路径。
 */
export function resolveHomeDir() {
  for (const candidate of [process.env.HOME, process.env.USERPROFILE]) {
    if (candidate && path.isAbsolute(candidate)) {
      try {
        if (fs.statSync(candidate).isDirectory()) return candidate;
      } catch (e) {}
    }
  }
  try {
    const fallback = os.homedir();
    if (fallback && path.isAbsolute(fallback)) {
      try {
        if (fs.statSync(fallback).isDirectory()) return fallback;
      } catch (e) {}
    }
  } catch (e) {}
  return "";
}

/** 查找 Magpie CLI：MAGPIE_BIN -> PATH 中的 magpie -> 常见安装位置。 */
export function magpieBin() {
  if (process.env.MAGPIE_BIN) return process.env.MAGPIE_BIN;
  const names = process.platform === "win32"
    ? ["magpie.exe", "magpie.cmd", "magpie.bat", "magpie"]
    : ["magpie"];
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch (e) {}
    }
  }
  const fixed = [
    "/Applications/magpie.app/Contents/MacOS/magpie",
    "/usr/local/bin/magpie",
    "/opt/homebrew/bin/magpie"
  ];
  for (const candidate of fixed) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (e) {}
  }
  return "";
}

function runMagpieCommand(args, bin) {
  if (!bin) return "";
  try {
    return execFileSync(bin, args, {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    }) || "";
  } catch (e) {
    return "";
  }
}

function xdgDir(envName, fallbackName, home) {
  const named = process.env[envName];
  if (named && path.isAbsolute(named)) return path.join(named, "magpie");
  return home ? path.join(home, fallbackName, "magpie") : "";
}

function parsePrefixedDir(output, label) {
  const m = String(output || "").match(new RegExp("^\\s*" + label + ":\\s*(.+?)\\s*$", "m"));
  return m && path.isAbsolute(m[1]) ? m[1] : "";
}

/** 快速判断文件尾部是否含 [CAMOUFLAGE_RECORD]（最多读 4MB），用于避开用户手建的空 app.log。 */
function hasCamouflageRecords(filePath) {
  try {
    if (!filePath) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    const maxBytes = 4 * 1024 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    fs.closeSync(fd);
    return buffer.toString("utf8").includes("[CAMOUFLAGE_RECORD]:");
  } catch (e) {
    return false;
  }
}

function computeMagpiePaths() {
  const home = resolveHomeDir();
  const bin = magpieBin();
  const sources = { config: "", cache: "", log: "" };

  let configDir = process.env.MAGPIE_CONFIG_DIR || "";
  let cacheDir = process.env.MAGPIE_CACHE_DIR || "";
  let appLogPath = process.env.MAGPIE_LOG_PATH || "";
  let cliLogPath = "";
  if (configDir) sources.config = "env";
  if (cacheDir) sources.cache = "env";
  if (appLogPath) sources.log = "env";

  // magpie data 输出两行：files: <配置目录> / cache: <缓存目录>
  if (bin && (!configDir || !cacheDir)) {
    const dataOut = runMagpieCommand(["data"], bin);
    if (!configDir) {
      const dir = parsePrefixedDir(dataOut, "files");
      if (dir) { configDir = dir; sources.config = "cli"; }
    }
    if (!cacheDir) {
      const dir = parsePrefixedDir(dataOut, "cache");
      if (dir) { cacheDir = dir; sources.cache = "cli"; }
    }
  }

  // magpie log --path 输出当前机器真实的 app.log 路径（首选，跨平台）。
  if (bin && !appLogPath) {
    const firstLine = String(runMagpieCommand(["log", "--path"], bin))
      .split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
    if (path.isAbsolute(firstLine)) { appLogPath = firstLine; cliLogPath = firstLine; sources.log = "cli"; }
  }

  // 兜底：Magpie internal/appdir 规则（XDG 仅认绝对路径）。
  if (!configDir) {
    configDir = xdgDir("XDG_CONFIG_HOME", ".config", home);
    if (configDir) sources.config = "xdg";
  }
  if (!cacheDir) {
    cacheDir = xdgDir("XDG_CACHE_HOME", ".cache", home);
    if (cacheDir) sources.cache = "xdg";
  }
  if (!appLogPath) {
    const xdgState = process.env.XDG_STATE_HOME;
    if (xdgState && path.isAbsolute(xdgState)) {
      appLogPath = path.join(xdgState, "magpie", "app.log");
      sources.log = "xdg-state";
    } else if (process.platform === "darwin") {
      appLogPath = home ? path.join(home, "Library", "Logs", "magpie", "app.log") : "";
      sources.log = "macos";
    } else if (process.platform === "win32") {
      const localAppData = process.env.LOCALAPPDATA;
      appLogPath = localAppData && path.isAbsolute(localAppData)
        ? path.join(localAppData, "magpie", "logs", "app.log")
        : (home ? path.join(home, "AppData", "Local", "magpie", "logs", "app.log") : "");
      sources.log = "windows";
    } else {
      appLogPath = home ? path.join(home, ".local", "state", "magpie", "app.log") : "";
      sources.log = "linux";
    }
  }

  const candidates = [];
  const pushCandidate = (candidatePath, source) => {
    if (candidatePath && !candidates.some((c) => c.path === candidatePath)) {
      candidates.push({ path: candidatePath, source });
    }
  };
  pushCandidate(process.env.MAGPIE_LOG_PATH, "MAGPIE_LOG_PATH");
  pushCandidate(cliLogPath, "magpie log --path");
  // Magpie 便携模式：日志在数据目录下的 logs/app.log（internal/appdir.Logs）。
  if (configDir) pushCandidate(path.join(configDir, "logs", "app.log"), "portable/logs");
  const xdgState = process.env.XDG_STATE_HOME;
  if (xdgState && path.isAbsolute(xdgState)) pushCandidate(path.join(xdgState, "magpie", "app.log"), "XDG_STATE_HOME");
  if (home) pushCandidate(path.join(home, "Library", "Logs", "magpie", "app.log"), "macOS Library/Logs");
  if (home) pushCandidate(path.join(home, ".local", "state", "magpie", "app.log"), "Linux ~/.local/state");
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData && path.isAbsolute(localAppData)) pushCandidate(path.join(localAppData, "magpie", "logs", "app.log"), "LOCALAPPDATA");
  pushCandidate(appLogPath, "resolved");

  // 未显式指定且 CLI 不可用时，不能仅凭 exists 就选空文件：
  // 优先选真正含 [CAMOUFLAGE_RECORD] 的候选，其次才是存在的候选。
  if (sources.log !== "env" && sources.log !== "cli") {
    const currentHasRecords = hasCamouflageRecords(appLogPath);
    if (!currentHasRecords) {
      const withRecords = candidates.find((c) => c.path !== appLogPath && hasCamouflageRecords(c.path));
      if (withRecords) {
        appLogPath = withRecords.path;
        sources.log = "records:" + withRecords.source;
      } else if (appLogPath && !fs.existsSync(appLogPath)) {
        const existing = candidates.find((c) => c.path !== appLogPath && fs.existsSync(c.path));
        if (existing) {
          appLogPath = existing.path;
          sources.log = "existing:" + existing.source;
        }
      }
    }
  }

  const envDataDir = (process.env.MAGPIE_CAMOUFLAGE_DATA_DIR || "").trim();
  const dataDir = envDataDir
    ? path.resolve(envDataDir)
    : (configDir ? path.join(configDir, "camouflage") : path.join(__dirname, "page", "data"));

  return {
    homeDir: home,
    configDir,
    cacheDir,
    dataDir,
    historyJsonPath: dataDir ? path.join(dataDir, "history.json") : "",
    appLogPath,
    usageJsonlPath: configDir ? path.join(configDir, "usage.jsonl") : "",
    pluginsConfigPath: configDir ? path.join(configDir, "plugins.json") : "",
    providersStatePath: cacheDir ? path.join(cacheDir, "providers-state.json") : "",
    providersConfigPath: configDir ? path.join(configDir, "providers.json") : "",
    agentsStatePath: cacheDir ? path.join(cacheDir, "agents-state.json") : "",
    magpieBin: bin,
    sources,
    candidates
  };
}

let magpiePathsCache = null;
let magpiePathsCacheKey = "";

function magpiePathsEnvKey() {
  return [
    process.platform,
    process.env.MAGPIE_BIN,
    process.env.MAGPIE_CONFIG_DIR,
    process.env.MAGPIE_CACHE_DIR,
    process.env.MAGPIE_LOG_PATH,
    process.env.MAGPIE_CAMOUFLAGE_DATA_DIR,
    process.env.HOME,
    process.env.USERPROFILE,
    process.env.XDG_CONFIG_HOME,
    process.env.XDG_CACHE_HOME,
    process.env.XDG_STATE_HOME,
    process.env.LOCALAPPDATA,
    process.env.PATH
  ].map((value) => value || "").join("\u0000");
}

/**
 * 解析 Magpie 的配置/缓存/日志路径。结果按环境签名缓存，
 * 避免 daemon 每 1.5 秒轮询时反复启动 magpie CLI。
 */
export function resolveMagpiePaths() {
  const key = magpiePathsEnvKey();
  if (!magpiePathsCache || key !== magpiePathsCacheKey) {
    magpiePathsCache = computeMagpiePaths();
    magpiePathsCacheKey = key;
  }
  return magpiePathsCache;
}

const MAGPIE_PATHS = resolveMagpiePaths();

const DATA_DIR = MAGPIE_PATHS.dataDir;
const HISTORY_JSON_PATH = MAGPIE_PATHS.historyJsonPath;
const APP_LOG_PATH = MAGPIE_PATHS.appLogPath;
const USAGE_JSONL_PATH = MAGPIE_PATHS.usageJsonlPath;
const PLUGINS_CONFIG_PATH = MAGPIE_PATHS.pluginsConfigPath;
const PROVIDERS_STATE_PATH = MAGPIE_PATHS.providersStatePath;
const PROVIDERS_CONFIG_PATH = MAGPIE_PATHS.providersConfigPath;
const AGENTS_STATE_PATH = MAGPIE_PATHS.agentsStatePath;

/**
 * 收集所有待扫描的日志文件路径：
 * 1) computeMagpiePaths().candidates 里的显式候选
 * 2) configDir/logs、XDG_STATE_HOME/magpie、~/Library/Logs/magpie、~/.local/state/magpie（及 LOCALAPPDATA）下的 *.log
 */
function collectLogPaths() {
  const result = [];
  const seenResolved = new Set();
  const seenReal = new Set();

  const pushLogPath = (filePath, source) => {
    if (!filePath) return;
    const resolved = path.resolve(filePath);
    if (seenResolved.has(resolved)) return;
    let real = "";
    try {
      if (fs.existsSync(resolved)) {
        real = fs.realpathSync(resolved);
        if (seenReal.has(real)) return;
      }
    } catch (_) {}
    seenResolved.add(resolved);
    if (real) seenReal.add(real);
    result.push({ path: resolved, source });
  };

  for (const c of MAGPIE_PATHS.candidates || []) {
    pushLogPath(c.path, c.source);
  }

  const globDirs = [];
  if (MAGPIE_PATHS.configDir) globDirs.push({ dir: path.join(MAGPIE_PATHS.configDir, "logs"), source: "glob:config/logs" });
  const xdgState = process.env.XDG_STATE_HOME;
  if (xdgState && path.isAbsolute(xdgState)) globDirs.push({ dir: path.join(xdgState, "magpie"), source: "glob:XDG_STATE_HOME" });
  if (MAGPIE_PATHS.homeDir) {
    globDirs.push({ dir: path.join(MAGPIE_PATHS.homeDir, "Library", "Logs", "magpie"), source: "glob:Library/Logs" });
    globDirs.push({ dir: path.join(MAGPIE_PATHS.homeDir, ".local", "state", "magpie"), source: "glob:.local/state" });
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData && path.isAbsolute(localAppData)) {
    globDirs.push({ dir: path.join(localAppData, "magpie", "logs"), source: "glob:LOCALAPPDATA" });
  }

  for (const { dir, source } of globDirs) {
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".log"))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        pushLogPath(path.join(dir, entry.name), source);
      }
    } catch (_) {}
  }

  return result;
}

// app.log 缺失时只提示一次（路径变化才再提示），避免 1.5 秒轮询刷屏。
let lastAppLogNoticeKey = "";
function reportAppLogStatus() {
  const logPaths = collectLogPaths();
  const existing = logPaths.filter((l) => fs.existsSync(l.path)).map((l) => l.path);
  const key = existing.join("|") + "::" + String(APP_LOG_PATH);
  if (key === lastAppLogNoticeKey) return;
  lastAppLogNoticeKey = key;
  if (existing.length > 0) {
    console.log("[Daemon] log candidates active (" + existing.length + "): " + existing.join(", "));
    return;
  }
  console.warn("[Daemon] app.log: " + (APP_LOG_PATH || "(未解析到)") + " (exists=no)");
  const candidates = (MAGPIE_PATHS.candidates || [])
    .map((c) => c.source + "=" + c.path)
    .join(" | ");
  console.warn("[Daemon] 候选路径: " + (candidates || "(无)"));
  console.warn("[Daemon] 请确认可执行 magpie log --path，或用 MAGPIE_LOG_PATH 指定 app.log 路径。");
}

const HISTORY_JS_PATH = path.join(__dirname, "page/history-data.js");
const REAL_PROVIDERS_JS_PATH = path.join(__dirname, "page/real-providers.js");
const REAL_CLIENTS_JS_PATH = path.join(__dirname, "page/real-clients.js");
const HISTORY_SESSIONS_JS_PATH = path.join(__dirname, "page/history-sessions.js");

const MAX_HISTORY = 50;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
// 页面「从真实会话历史获取提示词」的下拉：每个客户端留几条最近的真实提示词
const MAX_SESSIONS_PER_CLIENT = 3;
const MAX_SESSION_PROMPT_CHARS = 60000;

function createTailState(filePath) {
  let offset = 0;
  let ino = 0;
  try {
    if (filePath && fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      offset = stat.size;
      ino = stat.ino || 0;
    }
  } catch (e) {}
  return { offset, ino, tailRest: "", decoder: new StringDecoder("utf8") };
}

function resetTailState(state, offset = 0, ino = 0) {
  state.offset = offset;
  state.ino = ino;
  state.tailRest = "";
  state.decoder = new StringDecoder("utf8");
}

/**
 * 增量读取追加日志，保留未以换行结尾的半行到下一次 tick，单次最多读取 8MB。
 * 文件被截断、轮转或移除时自动重置偏移与半行缓存。
 */
function readIncrementalLines(filePath, state) {
  if (!filePath || !fs.existsSync(filePath)) {
    resetTailState(state, 0, 0);
    return "";
  }
  const stat = fs.statSync(filePath);
  const currentIno = stat.ino || 0;
  const rotated = Boolean(state.ino && currentIno && currentIno !== state.ino);
  if (stat.size < state.offset || rotated) {
    resetTailState(state, 0, currentIno);
  } else {
    state.ino = currentIno;
  }
  if (stat.size <= state.offset) return "";

  const diffSize = Math.min(stat.size - state.offset, MAX_DIFF_BYTES);
  const buffer = Buffer.alloc(diffSize);
  let got = 0;
  const fd = fs.openSync(filePath, "r");
  try {
    while (got < diffSize) {
      const n = fs.readSync(fd, buffer, got, diffSize - got, state.offset + got);
      if (n <= 0) break;
      got += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (got <= 0) return "";
  state.offset += got;

  const chunk = state.tailRest + state.decoder.write(buffer.subarray(0, got));
  const cut = chunk.lastIndexOf("\n");
  if (cut < 0) {
    state.tailRest = chunk;
    return "";
  }
  state.tailRest = chunk.slice(cut + 1);
  return chunk.slice(0, cut + 1);
}

/** 一次性读取文件尾部最多 maxBytes 字节，若从中间开始则丢弃被截断的首行。 */
function readTailWindow(filePath, maxBytes = MAX_SCAN_BYTES) {
  const stat = fs.statSync(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const buffer = Buffer.alloc(stat.size - start);
  let got = 0;
  const fd = fs.openSync(filePath, "r");
  try {
    while (got < buffer.length) {
      const n = fs.readSync(fd, buffer, got, buffer.length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  let text = buffer.subarray(0, got).toString("utf8");
  if (start > 0 && text.includes("\n")) {
    text = text.slice(text.indexOf("\n") + 1);
  }
  return { text, endOffset: start + got, ino: stat.ino || 0 };
}

// 生成物每 30 秒重写一次；内容没变就不落盘，避免工作区永远处于脏状态。
function writeIfChanged(filePath, content) {
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === content) return false;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    return true;
  } catch (e) {
    console.error("[Daemon] Error writing " + filePath + ":", e.message);
    return false;
  }
}

/** 原子写入 JSON 文件（tmp + rename），失败仅 warn 不崩溃。 */
function writeJsonAtomic(filePath, data) {
  if (!filePath) return false;
  let tmpPath = "";
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const content = JSON.stringify(data, null, 2) + "\n";
    if (fs.existsSync(filePath)) {
      try {
        if (fs.readFileSync(filePath, "utf8") === content) return false;
      } catch (_) {}
    }
    tmpPath = path.join(
      dir,
      `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch (e) {
    if (tmpPath) {
      try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
    }
    console.warn("[Daemon] Warning writing " + filePath + ":", e.message);
    return false;
  }
}

function readRoutingGroups() {
  try {
    if (fs.existsSync(PROVIDERS_CONFIG_PATH)) {
      const raw = fs.readFileSync(PROVIDERS_CONFIG_PATH, "utf8");
      const d = JSON.parse(raw);
      return d.groups || [];
    }
  } catch (e) {}
  return [];
}

function providerIdFromMember(member) {
  if (typeof member !== "string") return "";
  return member.split("/")[0].trim().toLowerCase();
}

function getRoutingGroupInfo(groupId) {
  if (!groupId) return null;
  const normalized = String(groupId).replace(/^group\//, "");
  const groups = readRoutingGroups();
  const g = groups.find((x) => x.id === normalized || x.id === groupId || x.name === groupId);
  if (g) {
    const members = (g.members || []).map(providerIdFromMember).filter(Boolean);
    return { id: g.id, name: g.name || g.id, members };
  }
  if (normalized.toLowerCase().includes("deepseek")) return { id: normalized, name: "DeepSeek-V4.1-Flash", members: [] };
  if (normalized.toLowerCase().includes("stuck")) return { id: normalized, name: "永不卡住", members: [] };
  return { id: normalized, name: normalized, members: [] };
}

function readPluginOptions() {
  try {
    if (!fs.existsSync(PLUGINS_CONFIG_PATH)) return {};
    const raw = fs.readFileSync(PLUGINS_CONFIG_PATH, "utf8");
    const json = JSON.parse(raw);
    const candidates = (json.plugins || []).filter((p) => p.spec && p.spec.toLowerCase().includes("camouflage"));
    // 可能同时装有本地源码与 npm 版本；以前取第一条会命中已 off 的实例。
    const entry = candidates.find((p) => p.off !== true && p.options && p.options.enabled !== false)
      || candidates.find((p) => p.off !== true && p.options)
      || candidates.find((p) => p.options)
      || candidates[0];
    return entry?.options || {};
  } catch (e) {
    return {};
  }
}

function normalizeHistoryList(list, clearedAt = 0) {
  const byId = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== "object") continue;
    if (clearedAt && raw.time && raw.time <= clearedAt) continue;
    const id = raw.id ? String(raw.id) : "";
    if (!id) continue;
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, raw);
    } else if (prev.source === "usage" && raw.source !== "usage") {
      // 同 id 存在时 log 优先，不让 usage 覆盖 log
      byId.set(id, raw);
    } else if (prev.source !== "usage" && raw.source === "usage") {
      // 保留 log 来源条目
    } else {
      byId.set(id, Number(raw.time || 0) >= Number(prev.time || 0) ? raw : prev);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => Number(b.time || 0) - Number(a.time || 0))
    .slice(0, MAX_HISTORY);
}

// 包外历史真相文件（<dataDir>/history.json）：更新或重装插件不丢失；rm -rf <dataDir> 即可清空。
function loadHistoryList() {
  try {
    if (!HISTORY_JSON_PATH || !fs.existsSync(HISTORY_JSON_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(HISTORY_JSON_PATH, "utf8"));
    if (Array.isArray(parsed)) return parsed;
    return Array.isArray(parsed && parsed.entries) ? parsed.entries : [];
  } catch (e) {
    console.warn("[Daemon] Warning loading history.json:", e.message);
    return [];
  }
}

/**
 * 从历史正文里提炼「真实会话提示词」，供页面「从真实会话历史获取提示词」下拉使用。
 * 没有正文的条目（usage 兜底）跳过，因此修好分片解析后这个下拉才有内容。
 */
function syncHistorySessions(list) {
  try {
    const byClient = new Map();
    for (const h of list) {
      const client = String((h && h.client) || "").toLowerCase();
      if (!client || client === "default" || client === "unknown") continue;
      const prompt = typeof h.fullBefore === "string" ? h.fullBefore : "";
      if (!prompt.trim()) continue;
      const arr = byClient.get(client) || [];
      if (arr.length >= MAX_SESSIONS_PER_CLIENT) continue;
      if (arr.some((s) => s.fullPrompt === prompt)) continue;
      arr.push({
        id: "history-" + client + "-" + (arr.length + 1),
        name: client + " 真实会话 " + (arr.length + 1),
        agent: client,
        model: h.model || "",
        source: "历史记录 " + (h.timestamp || ""),
        time: h.time || 0,
        fullPrompt: prompt.slice(0, MAX_SESSION_PROMPT_CHARS)
      });
      byClient.set(client, arr);
    }

    const sessions = [];
    for (const arr of byClient.values()) sessions.push(...arr);
    const content = `// history-sessions.js - 从本机真实历史记录提取的提示词（打包时置空）\nwindow.HISTORY_SESSIONS = ${JSON.stringify(sessions, null, 2)};\n`;
    writeIfChanged(HISTORY_SESSIONS_JS_PATH, content);
  } catch (e) {
    console.error("[Daemon] Error syncing history sessions:", e.message);
  }
}

function saveHistoryList(list) {
  const opts = readPluginOptions();
  const clearedAt = opts.historyClearedAt || 0;
  const normalized = normalizeHistoryList(list, clearedAt);

  // 1) 原子写入包外真相文件，失败仅 warn 不崩溃。
  writeJsonAtomic(HISTORY_JSON_PATH, { version: 1, entries: normalized });

  // 2) 渲染页面读取的生成物（包内可随时由 history.json 重建）。
  const content = `// 自动生成的伪装历史记录 (最新 ${normalized.length} 条)\nwindow.CAMOUFLAGE_HISTORY = ${JSON.stringify(normalized, null, 2)};\n`;
  writeIfChanged(HISTORY_JS_PATH, content);

  // 3) 页面「从真实会话历史获取提示词」下拉的数据源。
  syncHistorySessions(normalized);

  return normalized;
}

function resolveProviderIcon(p) {
  const iconStr = p.icon || "";
  if (iconStr.startsWith("file:")) {
    return iconStr.slice(5);
  }
  if (p.id === "antigravity" || iconStr.includes("antigravity")) return "antigravity.svg";
  if (p.id === "workbuddy" || p.id === "workbuddy-ai" || iconStr.includes("workbuddy")) return "workbuddy.svg";
  if (p.id === "ai-studio" || p.id === "gemini-web") return "ai-studio.svg";
  if (p.id === "trae-cn" || p.id === "trae-global" || iconStr.includes("trae")) return "trae.svg";
  if (p.id === "gemini" || iconStr.includes("gemini")) return "gemini.svg";
  if (p.id === "codex" || iconStr.includes("codex")) return "codex.svg";
  if (p.id === "qwenwork") return "qwenwork.png";
  if (p.id === "opencode-zen-free") return "opencode-zen-free.ico";
  if (iconStr.endsWith(".svg") || iconStr.endsWith(".png") || iconStr.endsWith(".ico") || iconStr.endsWith(".webp")) {
    return iconStr;
  }
  return (iconStr || "generic") + ".svg";
}

function syncRealProviders() {
  try {
    if (!fs.existsSync(PROVIDERS_STATE_PATH)) return;
    const raw = fs.readFileSync(PROVIDERS_STATE_PATH, "utf8");
    const state = JSON.parse(raw);
    const list = state.providers?.providers || [];
    const sanitized = list.map((p) => {
      let plan = p.account?.plan;
      if (!plan) {
        if (p.ready) {
          plan = p.account?.user ? "已登录" : "已接入";
        } else {
          plan = "未配置";
        }
      }
      return {
        id: p.id,
        name: p.name || p.id,
        icon: resolveProviderIcon(p),
        // 账号必须在这里脱敏：该文件会被提交到公开仓库并打进 npm 包。
        user: maskUser(p.account?.user || ""),
        plan: plan,
        modelsCount: Array.isArray(p.models) ? p.models.filter((m) => m.on).length : (typeof p.models === "number" ? p.models : 0),
        off: !!p.off,
        isGroup: false
      };
    });

    // 必须是 window.REAL_PROVIDERS：页面以普通 <script> 加载，顶层 const 不会挂到 window 上。
    const fileContent = `// real-providers.js - 自动从本机 Magpie 真实配置读取（账号已脱敏）\nwindow.REAL_PROVIDERS = ${JSON.stringify(sanitized, null, 2)};\n`;
    writeIfChanged(REAL_PROVIDERS_JS_PATH, fileContent);
  } catch (e) {
    console.error("[Daemon] Error syncing real providers:", e.message);
  }
}

// 检查 usage.jsonl 增量更新
const usageTailState = createTailState(USAGE_JSONL_PATH);

function formatLocalTimestamp(ts) {
  const dt = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

/**
 * 将 usage.jsonl 的若干行合成为兜底历史条目并合并进 list。
 * 同 id 或同客户端 3.5s 内已有 log 来源条目时不覆盖（log 优先）。
 */
function ingestUsageLines(lines, list) {
  let count = 0;

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    try {
      const row = JSON.parse(line.trim());
      const ts = Date.parse(row.t);
      if (!Number.isFinite(ts)) continue;

      const rawId = (row.rid !== undefined && row.rid !== null && row.rid !== "") ? row.rid : row.route_id;
      const itemId = "usage-" + (rawId !== undefined && rawId !== null && rawId !== "" ? rawId : ts);

      const agent = row.agent || "default";
      const provider = row.provider || "";
      const reqModel = row.req || row.model || "";
      const isRoutingGroup = reqModel.startsWith("group/");
      const routingGroupId = isRoutingGroup ? reqModel.slice(6) : null;
      const groupInfo = isRoutingGroup ? getRoutingGroupInfo(routingGroupId) : null;
      const resolvedProvider = (provider && provider !== "group")
        ? provider
        : (groupInfo?.members?.[0] || provider || "");

      const record = {
        id: itemId,
        time: ts,
        timestamp: formatLocalTimestamp(ts),
        model: reqModel || row.model || "unknown",
        provider: resolvedProvider,
        client: agent,
        clientStripped: false,
        strippedRules: [],
        providerInjected: false,
        injectedInfo: null,
        status: "无正文记录（来自用量日志）",
        fullBefore: "",
        fullAfter: "",
        source: "usage"
      };

      const byIdIdx = list.findIndex((h) => h.id === itemId);
      if (byIdIdx !== -1) {
        if (list[byIdIdx].source !== "usage") {
          continue;
        }
        list[byIdIdx] = { ...list[byIdIdx], ...record };
        count++;
        continue;
      }

      const hasNearbyLog = list.some(
        (h) => h.source !== "usage" && Math.abs(Number(h.time || 0) - ts) < 3500 && h.client === agent
      );
      if (hasNearbyLog) continue;

      list.unshift(record);
      count++;
    } catch (_) {}
  }

  return count;
}

function checkUsageUpdates() {
  try {
    const complete = readIncrementalLines(USAGE_JSONL_PATH, usageTailState);
    if (!complete) return 0;

    const lines = complete.split("\n").filter(Boolean);
    if (!lines.length) return 0;

    const list = loadHistoryList();
    const count = ingestUsageLines(lines, list);
    if (count > 0) {
      saveHistoryList(list);
    }
    return count;
  } catch (e) {
    console.error("[Daemon] checkUsageUpdates error:", e.message);
    return 0;
  }
}

// 检查 app.log 中的 [CAMOUFLAGE_RECORD]。日志可能出现在多个位置（桌面 app、容器
// 便携目录、XDG_STATE_HOME），每个文件独立维护 tail offset（Map<path, state>）。
const logTailStates = new Map();

function getOrCreateLogTailState(filePath, startAtEnd = false) {
  let state = logTailStates.get(filePath);
  if (!state) {
    state = startAtEnd
      ? createTailState(filePath)
      : { offset: 0, ino: 0, tailRest: "", decoder: new StringDecoder("utf8") };
    logTailStates.set(filePath, state);
  }
  return state;
}

// Magpie 把单条日志消息截断到约 2000 字符（app.log 实测最长行 2061，含前缀，尾部补
// "…"）。中间件于是把长正文拆成 [CAMOUFLAGE_BODY] 分片输出，这里按 id 收齐再拼回正文
// —— 否则整条 JSON 被切断，历史记录只剩 usage 兜底，页面上读不到提示词（issue #2）。
const RECORD_TAG = "[CAMOUFLAGE_RECORD]:";
const BODY_TAG = "[CAMOUFLAGE_BODY]:";
// 分片由中间件在同一次请求里同步发出，几秒内没收齐就永远不会到了；
// 15 秒足够跨过一次日志写入延迟，又不会让「部分正文」在页面上空等两分钟。
const PENDING_TTL_MS = 15000;
const MAX_BODY_CHARS = 200000;

const pendingBodies = new Map();
let parseFailCount = 0;
let lastParseFailLogAt = 0;

/** 解析失败不再每行刷屏：同一类错误 30 秒最多报一次，并带上累计次数。 */
function noteParseFailure(err) {
  parseFailCount++;
  const now = Date.now();
  if (now - lastParseFailLogAt < 30000) return;
  lastParseFailLogAt = now;
  console.error(
    "[Daemon] Failed to parse CAMOUFLAGE_RECORD:",
    (err && err.message) || String(err),
    "(近 30 秒 " + parseFailCount + " 次)"
  );
  parseFailCount = 0;
}

function pendingEntry(id) {
  let entry = pendingBodies.get(id);
  if (!entry) {
    entry = { meta: null, got: { b: new Map(), a: new Map() }, need: { b: 0, a: 0 }, at: Date.now() };
    pendingBodies.set(id, entry);
  }
  entry.at = Date.now();
  return entry;
}

function pendingComplete(entry) {
  if (!entry.meta) return false;
  return entry.got.b.size >= entry.need.b && entry.got.a.size >= entry.need.a;
}

function joinParts(map) {
  return Array.from(map.entries())
    .sort((x, y) => x[0] - y[0])
    .map((x) => x[1])
    .join("");
}

/** 收齐（或超时）后拼回正文，返回可入库的记录 */
function finishPending(id, entry) {
  pendingBodies.delete(id);
  if (!entry.meta) return null;
  const item = { ...entry.meta };
  delete item.bodyParts;
  item.fullBefore = joinParts(entry.got.b).slice(0, MAX_BODY_CHARS);
  // 中间件对「直通」请求只发一份分片（bodySame），这里复制回 after，省一半日志量。
  item.fullAfter = entry.meta.bodySame
    ? item.fullBefore
    : joinParts(entry.got.a).slice(0, MAX_BODY_CHARS);
  delete item.bodySame;
  return item;
}

/** 规范化并合并一条记录进历史列表；返回是否入库。 */
function applyRecord(item, list) {
  if (!item || typeof item !== "object") return false;
  if (!item.id) item.id = "log-" + (item.time || Date.now());

  // bodyParts / bodySame 只是分片传输协议字段，不属于历史数据；
  // logBodies=false 的零分片记录直接入库时也不能把它们漏进 history.json。
  delete item.bodyParts;
  delete item.bodySame;

  // 规范化 strippedRules 为纯字符串数组
  if (Array.isArray(item.strippedRules)) {
    item.strippedRules = item.strippedRules
      .map((r) => (typeof r === "string" ? r : r.pattern || r.rule || JSON.stringify(r)))
      .filter(Boolean);
  }

  // 规范化 injectedInfo
  if (item.providerInjected && item.injectedInfo) {
    const c = item.injectedInfo.chars || item.injectedInfo.length || 0;
    item.injectedInfo.chars = c;
    item.injectedInfo.length = c;
  } else {
    item.injectedInfo = null;
    item.providerInjected = false;
  }

  // 解析路由组 -> 转换为真实供应商，彻底不显示路由组
  const model = item.model || "";
  let gInfo = null;
  if (model.startsWith("group/") || item.provider === "group") {
    const gId = model.startsWith("group/") ? model.slice(6) : "deepseek-v4.1-flash";
    gInfo = getRoutingGroupInfo(gId);
    if (item.provider === "group" || !item.provider) {
      item.provider = gInfo?.members?.[0] || item.provider || "";
    }
  }
  delete item.routingGroup;
  item.source = "log";

  const existingIdx = list.findIndex(
    (h) => h.id === item.id ||
      (h.source === "usage" && Math.abs(Number(h.time || 0) - Number(item.time || 0)) < 3500 && h.client === item.client)
  );

  if (existingIdx !== -1) {
    const resolvedProvider = (item.provider && item.provider !== "group")
      ? item.provider
      : (list[existingIdx].provider !== "group" ? list[existingIdx].provider : (gInfo?.members?.[0] || ""));
    list[existingIdx] = {
      ...list[existingIdx],
      ...item,
      provider: resolvedProvider
    };
    // 旧版 daemon 会把分片元信息一起入库，升级后重写同一条时顺手清掉。
    delete list[existingIdx].routingGroup;
  } else {
    list.unshift(item);
  }
  return true;
}

/** 把一段 app.log 文本里的 [CAMOUFLAGE_RECORD] / [CAMOUFLAGE_BODY] 解析进历史列表；返回入库的记录条数。 */
function ingestLogText(text, list) {
  let updatedCount = 0;

  for (const line of text.split("\n")) {
    const bodyIdx = line.indexOf(BODY_TAG);
    if (bodyIdx !== -1) {
      try {
        const chunk = JSON.parse(line.slice(bodyIdx + BODY_TAG.length).trim());
        if (!chunk || !chunk.id) continue;
        const id = String(chunk.id);
        const entry = pendingEntry(id);
        const kind = chunk.k === "a" ? "a" : "b";
        if (Number.isFinite(Number(chunk.n))) entry.need[kind] = Number(chunk.n);
        entry.got[kind].set(Number(chunk.i) || 0, typeof chunk.d === "string" ? chunk.d : "");
        if (pendingComplete(entry)) {
          const item = finishPending(id, entry);
          if (applyRecord(item, list)) updatedCount++;
        }
      } catch (e) {
        noteParseFailure(e);
      }
      continue;
    }

    const idx = line.indexOf(RECORD_TAG);
    if (idx === -1) continue;

    let item;
    try {
      item = JSON.parse(line.slice(idx + RECORD_TAG.length).trim());
    } catch (e) {
      // 旧版单行记录被截断时仍会走到这里（升级前的日志残片）
      noteParseFailure(e);
      continue;
    }
    if (!item || typeof item !== "object") continue;

    const parts = item.bodyParts;
    if (parts && (Number(parts.before) > 0 || Number(parts.after) > 0)) {
      const id = String(item.id || "log-" + (item.time || Date.now()));
      item.id = id;
      const entry = pendingEntry(id);
      entry.meta = item;
      entry.need.b = Number(parts.before) || 0;
      entry.need.a = Number(parts.after) || 0;
      if (pendingComplete(entry)) {
        const done = finishPending(id, entry);
        if (applyRecord(done, list)) updatedCount++;
      }
      continue;
    }

    if (applyRecord(item, list)) updatedCount++;
  }

  // 日志轮转可能让某些分片永远凑不齐：超时后把已收到的部分落库，不留下悬空记录。
  const now = Date.now();
  for (const [id, entry] of Array.from(pendingBodies.entries())) {
    if (now - entry.at < PENDING_TTL_MS) continue;
    // 分片丢失（Magpie 日志有单次输出上限）会表现为 n 与实际片数不一致，
    // 以前这里静默降级成「无正文」，issue #2 很难定位；留一条诊断日志。
    if (entry.meta && !pendingComplete(entry)) {
      console.error(
        "[Daemon] 分片未收齐，按已收到部分入库:",
        id,
        "before=" + entry.got.b.size + "/" + entry.need.b,
        "after=" + entry.got.a.size + "/" + entry.need.a
      );
    }
    const item = finishPending(id, entry);
    if (applyRecord(item, list)) updatedCount++;
  }

  return updatedCount;
}

function checkAppLogUpdates() {
  try {
    reportAppLogStatus();
    const logPaths = collectLogPaths();
    const chunks = [];
    for (const { path: logPath } of logPaths) {
      const state = getOrCreateLogTailState(logPath, false);
      const complete = readIncrementalLines(logPath, state);
      if (complete) chunks.push(complete);
    }
    if (!chunks.length) return 0;

    const list = loadHistoryList();
    let totalIngested = 0;
    for (const chunk of chunks) {
      totalIngested += ingestLogText(chunk, list);
    }
    if (totalIngested > 0) {
      saveHistoryList(list);
    }
    return totalIngested;
  } catch (e) {
    console.error("[Daemon] checkAppLogUpdates error:", e.message);
    return 0;
  }
}

/** 一次性回填：扫描所有候选及 *.log（每文件最多 32MB 尾部），无记录时用 usage.jsonl 兜底，并持久化到 history.json + page/history-data.js。 */
export function syncHistoryOnce() {
  try {
    let list = loadHistoryList();
    const logPaths = collectLogPaths();
    const logs = [];
    let totalLogRecords = 0;

    for (const { path: logPath } of logPaths) {
      const state = getOrCreateLogTailState(logPath, false);
      let exists = false;
      try {
        exists = !!logPath && fs.existsSync(logPath) && fs.statSync(logPath).isFile();
      } catch (_) {
        exists = false;
      }
      if (!exists) {
        resetTailState(state, 0, 0);
        logs.push({ path: logPath, exists: false, records: 0 });
        continue;
      }
      try {
        const { text, endOffset, ino } = readTailWindow(logPath, MAX_SCAN_BYTES);
        resetTailState(state, endOffset, ino);
        const records = ingestLogText(text, list);
        totalLogRecords += records;
        logs.push({ path: logPath, exists: true, records });
      } catch (err) {
        console.warn("[Daemon] Warning reading log " + logPath + ":", err.message);
        logs.push({ path: logPath, exists: true, records: 0 });
      }
    }

    let usageRecords = 0;
    if (totalLogRecords === 0 && USAGE_JSONL_PATH && fs.existsSync(USAGE_JSONL_PATH)) {
      try {
        const { text, endOffset, ino } = readTailWindow(USAGE_JSONL_PATH, MAX_SCAN_BYTES);
        resetTailState(usageTailState, endOffset, ino);
        const lines = text.split("\n").filter(Boolean);
        usageRecords = ingestUsageLines(lines, list);
      } catch (err) {
        console.warn("[Daemon] Warning reading usage.jsonl:", err.message);
      }
    }

    const opts = readPluginOptions();
    const clearedAt = opts.historyClearedAt || 0;
    if (totalLogRecords > 0 || usageRecords > 0 || list.length > 0 || !fs.existsSync(HISTORY_JS_PATH)) {
      list = saveHistoryList(list);
    } else {
      list = normalizeHistoryList(list, clearedAt);
    }

    return {
      updated: totalLogRecords > 0 || usageRecords > 0,
      records: totalLogRecords,
      usageRecords,
      historyCount: list.length,
      logs
    };
  } catch (e) {
    console.error("[Daemon] syncHistoryOnce error:", e.message);
    return { updated: false, records: 0, usageRecords: 0, historyCount: 0, logs: [] };
  }
}

/**
 * 启动回填：把所有候选日志里的存量 [CAMOUFLAGE_RECORD] 一次性导入历史，并输出可诊断日志。
 * syncHistoryOnce 会把各文件的 tail offset 推到 EOF，之后 checkAppLogUpdates 只消费新增内容。
 */
export function syncStartup() {
  const result = syncHistoryOnce();
  const activeLogs = (result.logs || []).filter((l) => l.exists);
  if (activeLogs.length === 0) {
    console.warn(
      "[Daemon] 启动回填 app.log：未找到日志文件 " +
      (APP_LOG_PATH || "(路径未解析到)") +
      (result.usageRecords ? `，usage.jsonl 兜底 ${result.usageRecords} 条` : "，跳过历史回填")
    );
  } else if (!result.records) {
    console.log(
      "[Daemon] 启动回填 app.log：0 条记录 (" +
      activeLogs.map((l) => l.path).join(", ") +
      ")" +
      (result.usageRecords ? `，usage.jsonl 兜底 ${result.usageRecords} 条` : "")
    );
  } else {
    console.log(
      "[Daemon] 启动回填 app.log：" + result.records + " 条记录 (" +
      activeLogs.map((l) => `${l.path}:${l.records}`).join(", ") + ")"
    );
  }
  return result;
}

function syncRealClients() {
  try {
    if (!fs.existsSync(AGENTS_STATE_PATH)) return;
    const raw = fs.readFileSync(AGENTS_STATE_PATH, "utf8");
    const json = JSON.parse(raw);
    const agents = json?.state?.agents || [];
    if (!agents.length) return;

    const clients = agents.map((a) => {
      let desc = a.path ? `本地路径: ${a.path}` : "本机已检测到的 Agent";
      if (a.id === "dsh") desc = "DeepSeek 官方客户端与命令行助手 (dsh)";
      else if (a.id === "antigravity") desc = "Google DeepMind 反重力客户端 (IDE)";
      else if (a.id === "agy") desc = "Google DeepMind 反重力命令行工具 (agy)";
      else if (a.id === "codex") desc = "OpenAI Codex 客户端";
      else if (a.id === "workbuddy-ai" || a.id === "workbuddy") desc = "腾讯 WorkBuddy AI 桌面助手";

      return {
        id: a.id,
        name: a.name || a.id,
        desc: desc,
        icon: a.icon || (a.id + "-color"),
        path: a.path || "",
        wired: !!a.wired
      };
    });

    const content = `// real-clients.js - 本机真实检测到的 Agent 客户端 (由 Magpie agents-state 动态同步)\nwindow.REAL_CLIENTS = ${JSON.stringify(clients, null, 2)};\n`;
    writeIfChanged(REAL_CLIENTS_JS_PATH, content);
  } catch (e) {
    console.error("[Daemon] Error syncing real clients:", e.message);
  }
}

// 导出一次性同步入口：postinstall / 手动 sync 复用同一份生成逻辑，
// 避免出现「打包一份、运行另一份」的双实现。
export function syncOnce() {
  const history = syncHistoryOnce();
  syncRealProviders();
  syncRealClients();
  return {
    appLogPath: APP_LOG_PATH,
    exists: !!APP_LOG_PATH && fs.existsSync(APP_LOG_PATH),
    records: history.records,
    dataDir: DATA_DIR,
    historyJsonPath: HISTORY_JSON_PATH,
    historyCount: history.historyCount,
    logs: history.logs,
    usageFallbackCount: history.usageRecords
  };
}

function startDaemon() {
  console.log("[Daemon] Magpie Camouflage History Sync Daemon Started");
  reportAppLogStatus();
  // 先回填存量历史（同时把各日志文件 offset 推到 EOF），后续 1.5s 轮询只读新增，避免重复消费。
  syncStartup();
  syncRealProviders();
  syncRealClients();

  setInterval(() => {
    const newLogRecords = checkAppLogUpdates();
    if (newLogRecords === 0) {
      checkUsageUpdates();
    }
  }, 1500);

  // 每 30 秒同步一次真实供应商与本机 Agent 客户端；顺带检查插件是否已被升级。
  setInterval(() => {
    if (upgradeRestartNeeded()) {
      const onDisk = readPackageVersion();
      console.log("[Daemon] 插件已从 " + LOADED_VERSION + " 升级到 " + onDisk + "，退出以便宿主拉起新 daemon");
      // 退出码 0 会被宿主当成「已有实例在跑」，所以用一个明确的非 0 值触发重启。
      process.exit(75);
    }
    syncRealProviders();
    syncRealClients();
  }, 30_000);
}

// 被 import 时只导出函数，不启动定时器；否则任何引入都会留下常驻进程。
const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    const entry = fileURLToPath(import.meta.url);
    const argvPath = path.resolve(process.argv[1]);
    if (argvPath === entry) return true;
    // macOS 的 /tmp、/var 等是符号链接：按真实路径再比较一次，避免直接启动被误判成 import。
    return fs.realpathSync(argvPath) === fs.realpathSync(entry);
  } catch (_) {
    return false;
  }
})();

if (invokedDirectly) startDaemon();
