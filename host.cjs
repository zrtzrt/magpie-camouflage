// host.cjs - Magpie 页面插件宿主入口：随插件页面自动常驻历史同步守护进程
//
// 依据 magpie 源码 internal/plugin/page.go：package.json 没有 "main" 且没有
// "exports" 的页面插件是 only 模式，不会启动 host；本文件通过 package.json 的
// "main": "host.cjs" 让 camouflage 成为 hosted 页面插件，由 internal/gui/pluginpage.go
// 的 pageHost 在页面打开时调用。
//
// 这里必须是 CommonJS：package.json 是 "type": "module"，但 .cjs 不受影响；
// Magpie 的 host 加载器按 main 字段加载本文件。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const SERVICE_ID = "camouflage";
const STATE_KEY = Symbol.for("magpie-camouflage.host-state");
const RESTART_DELAY_MS = 5000;
const IS_BUN = Boolean(process.versions && process.versions.bun);

// globalThis[Symbol.for(...)] 防重复：Magpie 可能在同一进程里重复加载页面插件，
// 多次调用 server() 时只能有一个 state、一个子进程、一个重启定时器。
function serviceState() {
  let state = globalThis[STATE_KEY];
  if (!state) {
    state = {
      started: false,
      child: null,
      restartTimer: null,
    };
    globalThis[STATE_KEY] = state;
  }
  return state;
}

// 子进程仍存活：exitCode 与 signalCode 都为空才算活着（被信号杀掉时 exitCode 也是 null）。
function isChildAlive(child) {
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

function dataDir() {
  // 与 daemon 的 MAGPIE_CAMOUFLAGE_DATA_DIR 保持一致：锁跟着历史数据走，
  // 也方便测试用临时目录跑，不污染包内 page/data。
  const custom = process.env.MAGPIE_CAMOUFLAGE_DATA_DIR;
  if (custom && path.isAbsolute(custom)) return custom;
  return path.join(__dirname, "page", "data");
}

function lockPath() {
  return path.join(dataDir(), ".history.lock");
}

function logPath() {
  return path.join(dataDir(), ".history.log");
}

function daemonPath() {
  // 测试钩子：允许指向临时 fake daemon；正常安装时就是同目录的 daemon.mjs。
  return process.env.MAGPIE_CAMOUFLAGE_DAEMON_PATH || path.join(__dirname, "daemon.mjs");
}

function isDaemonDisabled() {
  return process.env.MAGPIE_CAMOUFLAGE_DAEMON_DISABLE === "1";
}

function packageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
    return pkg && pkg.version ? String(pkg.version) : "";
  } catch (_) {
    return "";
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

// 锁里连插件版本一起记：升级后旧 daemon 还活着，但它跑的是旧的分片解析逻辑，
// 只看 pid 会一直复用它，用户看到的就是「升级了还是读不出正文」（issue #2 后续）。
// 没有 version 字段的锁来自旧版本，同样按过期处理。
function readLock() {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath(), "utf8"));
    const pid = Number(parsed && parsed.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      pid,
      service: String((parsed && parsed.service) || ""),
      version: String((parsed && parsed.version) || ""),
      alive: isPidAlive(pid),
    };
  } catch (_) {
    return null;
  }
}

function isStaleLock(lock) {
  if (!lock || !lock.alive) return false;
  if (lock.service && lock.service !== SERVICE_ID) return false;
  const current = packageVersion();
  if (!current) return false;
  return !lock.version || lock.version !== current;
}

// daemon 是 detached 的，可能比插件宿主活得更久，因此「是否已有 daemon」不能只看
// 自己的子进程，必须看锁文件里的 pid 是否还活着；否则宿主每次重启都会再 spawn 一个。
// process.kill(pid, 0) 只探测存在性；EPERM 表示进程存在但无权发信号，同样算活。
function lockDaemonPid() {
  const lock = readLock();
  return lock && lock.alive ? lock.pid : null;
}

function writeLock(pid) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(
      lockPath(),
      JSON.stringify({ pid, service: SERVICE_ID, version: packageVersion(), startedAt: new Date().toISOString() }) + "\n",
      "utf8"
    );
  } catch (error) {
    console.error("[magpie-camouflage] cannot write history lock:", error && error.message);
  }
}

// 只清理属于自己的锁：子进程退出时若锁已被别的实例接管，不能误删别人的 pid。
function clearLock(pid) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath(), "utf8"));
    if (pid !== undefined && Number(parsed && parsed.pid) !== Number(pid)) return;
    fs.unlinkSync(lockPath());
  } catch (_) {
    /* 锁不存在或已损坏都无需处理 */
  }
}

// 用文件描述符而不是 createWriteStream + pipe：fd 由内核直接写入，插件宿主不参与
// 搬运，避免插件重启时出现 "write after end" 之类的流错误。
function openLogFd() {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    return fs.openSync(logPath(), "a");
  } catch (error) {
    console.error("[magpie-camouflage] cannot open history log:", error && error.message);
    return "ignore";
  }
}

function scheduleRestart() {
  const state = serviceState();
  if (!state.started || state.restartTimer) return;
  const timer = setTimeout(() => {
    state.restartTimer = null;
    if (!state.started) return;
    startDaemon();
  }, RESTART_DELAY_MS);
  if (typeof timer.unref === "function") timer.unref();
  state.restartTimer = timer;
}

function startDaemon() {
  const state = serviceState();
  if (isDaemonDisabled()) return { ok: true, spawned: false, disabled: true };

  // 同一进程内已有存活的子进程：直接复用。
  if (isChildAlive(state.child)) {
    return { ok: true, spawned: false, pid: state.child.pid, reused: true };
  }

  // 其他宿主实例留下的 detached daemon 还活着：同版本复用；跨版本先停掉旧的再拉起新的。
  const lock = readLock();
  if (lock && lock.alive) {
    if (!isStaleLock(lock)) {
      return { ok: true, spawned: false, pid: lock.pid, reused: true };
    }
    try {
      process.kill(lock.pid, "SIGTERM");
    } catch (_) {
      /* 已经退出或无权发送：继续按过期处理 */
    }
    clearLock(lock.pid);
  }

  const daemon = daemonPath();
  const args = IS_BUN ? ["run", daemon] : [daemon];
  const fd = openLogFd();
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: __dirname,
      env: { ...process.env, MAGPIE_CAMOUFLAGE_SERVICE: "1" },
      detached: true,
      stdio: ["ignore", fd, fd],
    });
  } catch (error) {
    if (fd !== "ignore") { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
    console.error("[magpie-camouflage] cannot spawn history daemon:", error && error.message);
    return { ok: false, spawned: false, error: String((error && error.message) || error) };
  }
  if (fd !== "ignore") { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }

  state.child = child;
  state.started = true;
  if (Number.isInteger(child.pid)) writeLock(child.pid);

  child.on("exit", (code, signal) => {
    if (state.child === child) state.child = null;
    if (Number.isInteger(child.pid)) clearLock(child.pid);
    // exit code 0 视为「已有另一个实例在跑」，不能再重启，否则会无限打架。
    if (code === 0) return;
    console.error("[magpie-camouflage] history daemon exited:", code, signal || "");
    scheduleRestart();
  });
  child.on("error", (error) => {
    if (state.child === child) state.child = null;
    if (Number.isInteger(child.pid)) clearLock(child.pid);
    console.error("[magpie-camouflage] history daemon error:", error && error.message);
    scheduleRestart();
  });

  child.unref();
  return { ok: true, spawned: true, pid: child.pid };
}

function stopDaemon() {
  const state = serviceState();
  state.started = false;
  if (state.restartTimer) {
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
  }
  const child = state.child;
  state.child = null;
  if (!isChildAlive(child)) return { ok: true, stopped: false };
  if (Number.isInteger(child.pid)) clearLock(child.pid);
  try {
    child.kill("SIGTERM");
  } catch (error) {
    console.error("[magpie-camouflage] cannot stop history daemon:", error && error.message);
  }
  return { ok: true, stopped: true, pid: child.pid };
}

function status() {
  const state = serviceState();
  const ownPid = isChildAlive(state.child) ? state.child.pid : null;
  const lockPid = lockDaemonPid();
  return {
    ok: true,
    service: SERVICE_ID,
    running: ownPid !== null || lockPid !== null,
    pid: ownPid !== null ? ownPid : lockPid,
    childPid: ownPid,
    lockPid,
    disabled: isDaemonDisabled(),
  };
}

function MagpieCamouflageHost(_input, _options) {
  const result = startDaemon();
  return { ...result, config() { return {}; } };
}

module.exports = MagpieCamouflageHost;
module.exports.default = { id: "camouflage", server: MagpieCamouflageHost };
module.exports.server = MagpieCamouflageHost;
module.exports.MagpieCamouflageHost = MagpieCamouflageHost;
module.exports.__host = {
  startDaemon,
  stopDaemon,
  status,
  lockPid: lockDaemonPid,
  paths: { lockPath, logPath, daemonPath },
  resetState: () => {
    const state = serviceState();
    if (state.restartTimer) clearTimeout(state.restartTimer);
    delete globalThis[STATE_KEY];
  },
};
