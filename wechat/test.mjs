// 运行：node --test wechat/test.mjs （Mac 或 Linux）
// 用假的微信服务器和假的 claude 命令，不会真的发微信，也不会用到 Claude 额度。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { messageText, splitText } from "./chat.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "chat.mjs");
const ME = "me@im.wechat";
const temps = [];
const cleanups = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") process.exit(0);
if (args[0] === "auth") { console.log('{"loggedIn": ' + !process.env.FAKE_LOGGED_OUT + '}'); process.exit(0); }
const prompt = fs.readFileSync(0, "utf8");
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, prompt, cwd: process.cwd(), apiKey: process.env.ANTHROPIC_API_KEY }) + "\\n");
const resume = args[args.indexOf("--resume") + 1];
if (args.includes("--resume") && resume === "gone") { console.error("No conversation found with session ID: gone"); process.exit(1); }
if (prompt.includes("坏掉")) { console.log(JSON.stringify({ is_error: true, result: "额度用完了" })); process.exit(1); }
setTimeout(() => console.log(JSON.stringify({ is_error: false, result: "回：" + prompt.split("\\n").slice(1).join("|"), session_id: "s1" })), prompt.includes("慢") ? 600 : 0);
`;

async function until(check, what, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function start({ statuses = [], state, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "miao-wechat-"));
  temps.push(dir);
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  for (const opener of ["open", "xdg-open"]) fs.writeFileSync(path.join(bin, opener), "#!/bin/sh\n", { mode: 0o755 });

  const wx = { sent: [], typing: [], calls: [], qrCount: 0, inbox: [], errcode: 0, sendErrors: 0 };
  let cursor = 0;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://x");
    const name = url.pathname.replace("/ilink/bot/", "");
    const data = body ? JSON.parse(body) : {};
    wx.calls.push({ name, headers: req.headers, data, query: url.searchParams });
    const send = (value) => res.end(JSON.stringify(value));
    if (name === "get_bot_qrcode") return send({ qrcode: `qr${++wx.qrCount}`, qrcode_img_content: "https://example.com/scan" });
    if (name === "get_qrcode_status") {
      const next = statuses.shift() ?? { status: "confirmed" };
      return send(next.status === "confirmed" ? { bot_token: `token${wx.qrCount}`, ilink_bot_id: "bot", ilink_user_id: ME, baseurl: wx.url, ...next } : next);
    }
    if (name === "getupdates") {
      if (wx.errcode) return send({ ret: wx.errcode, errcode: wx.errcode });
      const deadline = Date.now() + 300;
      while (!wx.inbox.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      return send({ ret: 0, msgs: wx.inbox.splice(0), get_updates_buf: `c${++cursor}` });
    }
    if (name === "getconfig") return send({ ret: 0, typing_ticket: "ticket" });
    if (name === "sendtyping") wx.typing.push(data.status);
    if (name === "sendmessage") {
      if (wx.sendErrors > 0) return wx.sendErrors--, send({ ret: -1, errmsg: "busy" });
      wx.sent.push(data.msg);
    }
    send({ ret: 0 });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  wx.url = `http://127.0.0.1:${server.address().port}`;
  if (state) fs.writeFileSync(path.join(home, "state.json"), JSON.stringify({ baseUrl: wx.url, ...state }));

  const claudeLog = path.join(dir, "claude.log");
  const child = spawn(process.execPath, [SCRIPT], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, MIAO_WECHAT_HOME: home, MIAO_WECHAT_SERVER: wx.url, FAKE_LOG: claudeLog, ...env },
  });
  cleanups.push(() => (child.kill("SIGKILL"), server.closeAllConnections(), server.close()));
  const app = { child, output: "" };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (d) => (app.output += d));

  return {
    wx,
    app,
    say: (text, extra = {}) =>
      wx.inbox.push({ from_user_id: ME, message_type: 1, context_token: `ctx-${text}`, item_list: [{ type: 1, text_item: { text } }], ...extra }),
    texts: () => wx.sent.map((m) => m.item_list[0].text_item.text),
    claudeCalls: () => (fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []),
    state: () => JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")),
    page: () => fs.readFileSync(path.join(home, "login.html"), "utf8"),
    home,
  };
}

const LOGGED_IN = { token: "old", userId: ME };

test("扫码、收消息、回消息，只理本人", async () => {
  const t = await start({ statuses: [{ status: "wait" }, { status: "scaned" }], env: { ANTHROPIC_API_KEY: "sk-test" } });
  await until(() => t.app.output.includes("已连上微信"), "登录");
  assert.match(t.page(), /连上了/);
  assert.equal(fs.statSync(path.join(t.home, "state.json")).mode & 0o777, 0o600);

  t.say("我是陌生人", { from_user_id: "someone@im.wechat" });
  t.say("群里说话", { group_id: "g1" });
  t.say("机器人自己", { message_type: 2 });
  t.say("你好");
  await until(() => t.wx.sent.length, "回复");

  assert.deepEqual(t.texts(), ["回：你好"]);
  const [msg] = t.wx.sent;
  assert.equal(msg.to_user_id, ME);
  assert.equal(msg.context_token, "ctx-你好");
  const sendCall = t.wx.calls.find((c) => c.name === "sendmessage");
  assert.equal(sendCall.headers.authorization, "Bearer token1");
  assert.equal(sendCall.headers["ilink-app-id"], "bot");
  assert.ok(sendCall.data.base_info.channel_version);
  await until(() => t.wx.typing.includes(1) && t.wx.typing.at(-1) === 2, "正在输入开始又停止");

  const [call] = t.claudeCalls();
  assert.equal(call.args[call.args.indexOf("--tools") + 1], "", "不能给 Claude 任何工具");
  assert.ok(call.args.includes("--strict-mcp-config"));
  assert.equal(call.apiKey, undefined, "不能用按量收费的 API 密钥");
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(path.join(t.home, "chat")));
});

test("手机要求输数字时，把数字带上；输错可以重输", async () => {
  const t = await start({ statuses: [{ status: "need_verifycode" }, { status: "need_verifycode" }, { status: "scaned" }] });
  await until(() => t.app.output.includes("请输入手机微信上显示的数字"), "第一次提示");
  t.app.child.stdin.write("11\n");
  await until(() => t.app.output.includes("数字不对"), "第二次提示");
  t.app.child.stdin.write("42\n");
  await until(() => t.app.output.includes("已连上微信"), "登录");
  const codes = t.wx.calls.filter((c) => c.name === "get_qrcode_status").map((c) => c.query.get("verify_code"));
  assert.deepEqual(codes, [null, "11", "42", null]);
});

test("二维码过期会换新的", async () => {
  const t = await start({ statuses: [{ status: "expired" }] });
  await until(() => t.app.output.includes("已连上微信"), "登录");
  assert.equal(t.wx.qrCount, 2);
});

test("不用重新扫码，接着上次聊；连发几条合并回", async () => {
  const t = await start({ state: { ...LOGGED_IN, sessionId: "s0", cursor: "c-old" } });
  t.say("慢慢说");
  await until(() => t.claudeCalls().length === 1, "第一次调用");
  t.say("第二条");
  t.say("第三条");
  await until(() => t.wx.sent.length === 2, "两次回复");
  assert.deepEqual(t.texts(), ["回：慢慢说", "回：第二条|第三条"]);
  assert.equal(t.wx.qrCount, 0);
  assert.equal(t.wx.calls.find((c) => c.name === "getupdates").data.get_updates_buf, "c-old");
  assert.deepEqual(t.claudeCalls().map((c) => c.args.at(-1)), ["s0", "s1"]);
});

test("说“换个话题”就从头聊", async () => {
  const t = await start({ state: { ...LOGGED_IN, sessionId: "s0" } });
  t.say("换个话题");
  await until(() => t.wx.sent.length === 1, "确认");
  assert.equal(t.state().sessionId, undefined);
  t.say("新的");
  await until(() => t.wx.sent.length === 2, "回复");
  assert.ok(!t.claudeCalls()[0].args.includes("--resume"));
});

test("旧聊天记录丢了，自动开新的", async () => {
  const t = await start({ state: { ...LOGGED_IN, sessionId: "gone" } });
  t.say("还在吗");
  await until(() => t.wx.sent.length, "回复");
  assert.deepEqual(t.texts(), ["回：还在吗"]);
  assert.equal(t.state().sessionId, "s1");
});

test("Claude 出错会告诉对方，之后照常", async () => {
  const t = await start({ state: LOGGED_IN });
  t.say("坏掉");
  await until(() => t.wx.sent.length === 1, "出错提示");
  assert.match(t.texts()[0], /没回成/);
  assert.match(t.app.output, /额度用完了/);
  t.say("好了吗");
  await until(() => t.wx.sent.length === 2, "回复");
  assert.equal(t.texts()[1], "回：好了吗");
});

test("发送失败会重试，不重复发", async () => {
  const t = await start({ state: LOGGED_IN });
  t.wx.sendErrors = 1;
  t.say("你好");
  await until(() => t.wx.sent.length, "回复");
  const ids = t.wx.calls.filter((c) => c.name === "sendmessage").map((c) => c.data.msg.client_id);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test("登录过期后重新扫码，聊天接得上", async () => {
  const t = await start({ state: { ...LOGGED_IN, sessionId: "s0" }, statuses: [{ status: "wait" }] });
  await until(() => t.app.output.includes("已连上微信"), "启动");
  t.wx.errcode = -14;
  await until(() => t.wx.qrCount === 1, "新的二维码");
  t.wx.errcode = 0;
  await until(() => t.state().token === "token1", "重新登录");
  t.say("我回来了");
  await until(() => t.wx.sent.length, "回复");
  assert.equal(t.claudeCalls()[0].args.at(-1), "s0");
});

test("Claude 没登录时说清楚", async () => {
  const t = await start({ env: { FAKE_LOGGED_OUT: "1" } });
  await until(() => t.app.child.exitCode !== null, "退出");
  assert.equal(t.app.child.exitCode, 1);
  assert.match(t.app.output, /还没登录/);
  assert.equal(t.wx.calls.length, 0);
});

test("长消息拆开，表情不切坏", () => {
  assert.deepEqual(splitText("  你好  "), ["你好"]);
  assert.deepEqual(splitText("一二三四五六七\n八九十", 10), ["一二三四五六七", "八九十"]);
  const parts = splitText("😀".repeat(20), 7);
  assert.equal(parts.join(""), "😀".repeat(20));
  assert.ok(parts.every((p) => p.isWellFormed() && p.length <= 7));
});

test("语音取转好的文字，图片和引用有说明", () => {
  assert.equal(messageText({ item_list: [{ type: 3, voice_item: { text: "语音内容" } }] }), "语音内容");
  assert.match(messageText({ item_list: [{ type: 2 }] }), /图片/);
  assert.equal(
    messageText({ item_list: [{ type: 1, text_item: { text: "这句" }, ref_msg: { message_item: { type: 1, text_item: { text: "原话" } } } }] }),
    "[引用：原话]\n这句",
  );
  assert.equal(messageText({}), "");
});
