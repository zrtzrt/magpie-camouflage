// scripts/pack-guard.mjs - npm 打包时把本机生成物替换为空白占位。
//
// 生成物里是本机真实账号/会话数据, 只应留在本机, 不应进入 npm 包。
// prepack 备份并清空, postpack 原样恢复。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKUP = path.join(ROOT, ".pack-backup");

export const GENERATED = [
  { file: "page/real-providers.js", placeholder: "window.REAL_PROVIDERS = [];\n" },
  { file: "page/real-clients.js", placeholder: "window.REAL_CLIENTS = [];\n" },
  { file: "page/real-sessions.js", placeholder: "window.REAL_SESSIONS = [];\n" },
  { file: "page/history-sessions.js", placeholder: "window.HISTORY_SESSIONS = [];\n" },
  { file: "page/history-data.js", placeholder: "window.CAMOUFLAGE_HISTORY = [];\n" }
];

function backupPath(file) {
  return path.join(BACKUP, file.replace(/[\\/]/g, "__"));
}

export function stripGenerated() {
  fs.mkdirSync(BACKUP, { recursive: true });
  for (const entry of GENERATED) {
    const full = path.join(ROOT, entry.file);
    const backup = backupPath(entry.file);
    if (fs.existsSync(full) && !fs.existsSync(backup)) {
      fs.copyFileSync(full, backup);
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, entry.placeholder, "utf8");
  }
}

export function restoreGenerated() {
  if (!fs.existsSync(BACKUP)) return;
  for (const entry of GENERATED) {
    const backup = backupPath(entry.file);
    if (fs.existsSync(backup)) {
      fs.copyFileSync(backup, path.join(ROOT, entry.file));
    }
  }
  fs.rmSync(BACKUP, { recursive: true, force: true });
}

const action = process.argv[2];
if (action === "strip") stripGenerated();
else if (action === "restore") restoreGenerated();
else {
  console.error("用法: node scripts/pack-guard.mjs strip|restore");
  process.exit(1);
}
