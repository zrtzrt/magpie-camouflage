// scripts/scan-pii.mjs - 扫描目录中的敏感信息, 用于打包后检查。
// 用法: node scripts/scan-pii.mjs [目录, 默认 .]
import fs from "node:fs";
import path from "node:path";
import { findSensitive } from "../lib/redact.mjs";

const target = path.resolve(process.argv[2] || ".");
const SKIP = new Set([".git", "node_modules", ".pack-backup", "page/data"]);
const TEXT_EXT = /\.(mjs|cjs|js|json|md|yml|yaml|html|css|txt)$/i;
// package.json 的 author 是作者公开联系方式；test.js 内是故意构造的样例数据。
// 按文件名匹配：扫描 tarball 时路径是 package/package.json。
const ALLOW_FILES = new Set(["package.json", "test.js"]);

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && TEXT_EXT.test(entry.name)) out.push(full);
  }
}

const files = [];
walk(target, files);
const findings = [];
for (const file of files) {
  const rel = path.relative(target, file);
  if (ALLOW_FILES.has(path.basename(rel))) continue;
  const result = findSensitive(fs.readFileSync(file, "utf8"));
  if (result.total > 0) findings.push({ file: rel, ...result });
}

if (findings.length === 0) {
  console.log("✅ 未发现邮箱 / 手机号 / 密钥");
  process.exit(0);
}
console.error("❌ 发现敏感信息:");
for (const item of findings) {
  console.error("  " + item.file + ": 邮箱=" + item.emails.join(",") + " 手机=" + item.phones.join(",") + " 密钥=" + item.keys.join(","));
}
process.exit(1);
