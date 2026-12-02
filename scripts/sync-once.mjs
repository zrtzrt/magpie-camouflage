// scripts/sync-once.mjs - 安装后生成一次本机数据（不常驻）。
//
// npm 包里 page/real-*.js 是空占位（真实数据不进包），
// 所以安装后必须在本机重新生成，否则页面是空的。
// 持续同步由 daemon.mjs 负责。
//
// 用动态 import 而不是顶层 import：daemon.mjs 加载失败（例如缺文件）
// 也必须被这里捕获，不能让 postinstall 把 npm install 弄失败。
try {
  const { syncOnce } = await import("../daemon.mjs");
  const info = syncOnce();
  console.log(
    "[magpie-camouflage] data: " + (info.dataDir || "(未解析到)") +
    " (history.json entries=" + (info.historyCount ?? 0) + ")"
  );
  const logs = Array.isArray(info.logs) && info.logs.length
    ? info.logs
    : [{ path: info.appLogPath, exists: info.exists, records: info.records }];
  for (const log of logs) {
    console.log(
      "[magpie-camouflage] log: " + (log.path || "(未解析到)") +
      " (exists=" + (log.exists ? "yes" : "no") + ", records=" + (log.records ?? 0) + ")"
    );
  }
  console.log("[magpie-camouflage] usage fallback: " + (info.usageFallbackCount ?? 0) + " entries");
  console.log("[magpie-camouflage] 已生成本机数据");
} catch (error) {
  // 安装环境可能没有 Magpie 数据源，不能因此让 npm install 失败。
  console.warn("[magpie-camouflage] 生成数据失败，可在 Magpie 中重新安装或手动运行 node daemon.mjs:", error && error.message);
}
