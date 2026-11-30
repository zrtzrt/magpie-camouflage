// test.js - Unit tests for Camouflage plugin (全解耦架构)

// 测试环境禁止 index.js 在 import 时拉起本机同步子进程：
// 否则每次跑测试都会改写 page/real-providers.js，并留下后台进程。
process.env.CAMOUFLAGE_NO_AUTOSYNC = '1';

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
  for (const [file, key] of [["page/real-providers.js", "window.REAL_PROVIDERS"], ["page/real-sessions.js", "window.REAL_SESSIONS"], ["page/real-clients.js", "window.REAL_CLIENTS"], ["page/history-data.js", "window.CAMOUFLAGE_HISTORY"]]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    if (!source.includes(key)) throw new Error(file + " 未声明 " + key);
  }
});

// 测试 8: 加载插件不应触发自动同步（测试环境已禁用）
await runTest("测试 8: CAMOUFLAGE_NO_AUTOSYNC 生效", async () => {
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

console.log("\n🎉 全解耦架构单元测试全部通过！");
