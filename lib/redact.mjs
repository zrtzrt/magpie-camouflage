// lib/redact.mjs - 隐私脱敏工具
//
// 背景: page/real-providers.js 等生成物会被提交到公开仓库并打进 npm 包。
// 任何账号信息在『写入文件之前』就必须脱敏 —— 页面层的显示遮罩只能防截图，
// 防不住任何人直接读 JS 源码。

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /^\+?[\d\s\-()]{7,}$/;

export function maskEmail(email) {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const head = local.length <= 1 ? local : local.slice(0, 2);
  return head + "***" + domain;
}

// 把任意账号标识脱敏为不可逆的展示值。
// - 邮箱: ab***@example.com
// - 手机: 138****8000
// - 其他(昵称/用户名): 首字符 + ***
// 已含 *** 的值原样返回，保证重复调用幂等。
export function maskUser(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text) return "";
  if (text.includes("***")) return text;
  EMAIL_RE.lastIndex = 0;
  if (EMAIL_RE.test(text)) {
    EMAIL_RE.lastIndex = 0;
    return text.replace(EMAIL_RE, (match) => maskEmail(match));
  }
  const digits = text.replace(/\D/g, "");
  if (PHONE_RE.test(text) && digits.length >= 7 && digits.length <= 15) {
    return digits.slice(0, 3) + "****" + digits.slice(-4);
  }
  return text.slice(0, 1) + "***";
}

// 扫描文本中的敏感信息，返回脱敏后的样本，用于打包前检查。
export function findSensitive(text) {
  const source = String(text || "");
  const emails = new Set();
  const phones = new Set();
  const keys = new Set();
  let match;
  EMAIL_RE.lastIndex = 0;
  while ((match = EMAIL_RE.exec(source))) emails.add(maskEmail(match[0]));
  const phoneRe = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
  while ((match = phoneRe.exec(source))) phones.add(maskUser(match[0]));
  // 只匹配真实形态的密钥（sk- 后连续 16 位以上字母数字），避免命中 sk-status-text 这类 CSS 类名
  const keyRe = /sk-[A-Za-z0-9]{16,}/g;
  while ((match = keyRe.exec(source))) keys.add(match[0].slice(0, 6) + "...");
  return {
    emails: [...emails],
    phones: [...phones],
    keys: [...keys],
    total: emails.size + phones.size + keys.size
  };
}
