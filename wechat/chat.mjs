#!/usr/bin/env node
// 在微信里和 Claude 聊天。
// 微信这头用腾讯公开的 iLink Bot 接口（微信里叫 ClawBot），协议参照腾讯的 MIT 开源包
// @tencent-weixin/openclaw-weixin 2.4.10；Claude 这头调用本机装好的 claude 命令。
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.MIAO_WECHAT_HOME || path.join(os.homedir(), ".miao-wechat");
const LOGIN_SERVER = process.env.MIAO_WECHAT_SERVER || "https://ilinkai.weixin.qq.com";
const STATE_FILE = path.join(HOME, "state.json");
const QR_PAGE = path.join(HOME, "login.html");
const CHAT_DIR = path.join(HOME, "chat");

const PROTOCOL = "2.4.10"; // 参照的协议版本
const BASE_INFO = { channel_version: PROTOCOL, bot_agent: "MiaoWechat/0.1.0" };
const TOKEN_EXPIRED = -14;
const CLAUDE_TIMEOUT_MS = 180_000;
const MAX_MESSAGE_CHARS = 2000;
const NEW_TOPIC = new Set(["换个话题", "重新开始", "/new"]);

// 电脑上要是设过 API 密钥，claude 会改用它并按量收费。这里去掉，只用登录的账号。
delete process.env.ANTHROPIC_API_KEY;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (text) => console.log(`${new Date().toLocaleTimeString("zh-CN", { hour12: false })}  ${text}`);

class LoginExpired extends Error {}

// ---------- 存在本机的登录信息和聊天进度 ----------

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

// ---------- 微信接口 ----------

function appHeaders() {
  const [major, minor, patch] = PROTOCOL.split(".").map(Number);
  return {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String((major << 16) | (minor << 8) | patch),
  };
}

async function request(base, endpoint, { method = "POST", body, token, timeoutMs = 15_000 } = {}) {
  const headers = appHeaders();
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    headers.AuthorizationType = "ilink_bot_token";
    headers["X-WECHAT-UIN"] = Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0))).toString("base64");
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(new URL(endpoint, base.endsWith("/") ? base : `${base}/`), {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`微信服务器返回 ${res.status}：${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/** 登录之后的接口：带上凭证，并检查返回码。 */
async function call(state, endpoint, body, timeoutMs) {
  const res = await request(state.baseUrl, `ilink/bot/${endpoint}`, {
    body: { ...body, base_info: BASE_INFO },
    token: state.token,
    timeoutMs,
  });
  const code = res.errcode || res.ret || 0;
  if (code === TOKEN_EXPIRED) throw new LoginExpired("微信登录过期了");
  if (code) throw new Error(`微信接口 ${endpoint} 出错：${code} ${res.errmsg ?? ""}`);
  return res;
}

async function sendText(state, contextToken, text) {
  for (const part of splitText(text)) {
    const msg = {
      from_user_id: "",
      to_user_id: state.userId,
      client_id: `miao-wechat-${crypto.randomUUID()}`,
      message_type: 2, // 机器人发出
      message_state: 2, // 已写完
      item_list: [{ type: 1, text_item: { text: part } }],
      context_token: contextToken,
    };
    for (let attempt = 1; ; attempt++) {
      try {
        await call(state, "sendmessage", { msg });
        break;
      } catch (err) {
        if (err instanceof LoginExpired || attempt === 3) throw err;
        await sleep(1000 * attempt);
      }
    }
  }
}

/** 让微信显示“对方正在输入”，返回一个停止函数。这只是锦上添花，失败就算了。 */
function showTyping(state, contextToken) {
  let stopped = false;
  let ticket;
  const send = (status) =>
    call(state, "sendtyping", { ilink_user_id: state.userId, typing_ticket: ticket, status }).catch(() => {});
  (async () => {
    try {
      const config = await call(state, "getconfig", { ilink_user_id: state.userId, context_token: contextToken });
      ticket = config.typing_ticket;
    } catch {
      return;
    }
    while (ticket && !stopped) {
      await send(1);
      await sleep(5000);
    }
  })();
  return () => {
    stopped = true;
    if (ticket) void send(2);
  };
}

export function splitText(text, max = MAX_MESSAGE_CHARS) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--; // 不把一个表情切成两半
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function itemText(item) {
  if (item.type === 1) return item.text_item?.text ?? "";
  if (item.type === 2) return "[对方发来一张图片，你看不到内容]";
  if (item.type === 3) return item.voice_item?.text || "[对方发来一条语音，但没有转成文字，你听不到]";
  if (item.type === 4) return `[对方发来一个文件“${item.file_item?.file_name ?? "未命名"}”，你打不开]`;
  if (item.type === 5) return "[对方发来一段视频，你看不到内容]";
  return "";
}

export function messageText(msg) {
  return (msg.item_list ?? [])
    .map((item) => {
      const text = itemText(item);
      const ref = item.ref_msg;
      if (!ref) return text;
      const quoted = (ref.message_item && itemText(ref.message_item)) || ref.title || "之前的一条消息";
      return `[引用：${quoted}]\n${text}`;
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

// ---------- 扫码登录 ----------

function writeQrPage(link, note) {
  let picture = "";
  if (link) {
    const QRCode = createRequire(import.meta.url)("./qrcode.cjs");
    const qr = new QRCode(-1, 1);
    qr.addData(link);
    qr.make();
    const size = qr.getModuleCount();
    let cells = "";
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) if (qr.isDark(y, x)) cells += `M${x} ${y}h1v1h-1z`;
    }
    picture = `<svg viewBox="-4 -4 ${size + 8} ${size + 8}" shape-rendering="crispEdges"><path d="${cells}"/></svg>`;
  }
  // 页面自己每 3 秒重读一次，二维码换新、连接成功都会跟着变
  fs.writeFileSync(
    QR_PAGE,
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${link ? '<meta http-equiv="refresh" content="3">' : ""}
<meta name="viewport" content="width=device-width,initial-scale=1"><title>连接微信</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:center;gap:20px;background:#fff;color:#1c1c1e;font:18px/1.6 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;text-align:center}svg{width:min(320px,80vw)}p{margin:0;padding:0 20px}</style>
${picture}<p>${note}</p></html>`,
    { mode: 0o600 },
  );
}

function openInBrowser(file) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [file]]
    : process.platform === "win32" ? ["explorer.exe", [file]]
    : ["xdg-open", [file]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function newQrCode() {
  const qr = await request(LOGIN_SERVER, "ilink/bot/get_bot_qrcode?bot_type=3", { body: { local_token_list: [] } });
  if (!qr.qrcode || !qr.qrcode_img_content) throw new Error("微信没有给出二维码，请稍后再试");
  writeQrPage(qr.qrcode_img_content, "用手机微信扫一扫，然后在手机上确认");
  console.log(`\n二维码在浏览器里打开了。没有弹出来的话，手动打开这个文件：\n${QR_PAGE}\n`);
  return qr.qrcode;
}

async function login() {
  let qrcode = await newQrCode();
  openInBrowser(QR_PAGE);
  let server = LOGIN_SERVER;
  let code = "";
  let scanned = false;
  let refreshes = 0;

  for (;;) {
    let query = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (code) query += `&verify_code=${encodeURIComponent(code)}`;
    let res;
    try {
      res = await request(server, query, { method: "GET", timeoutMs: 40_000 });
    } catch {
      res = { status: "wait" }; // 超时或断网，接着等
    }

    switch (res.status) {
      case "scaned":
        code = "";
        if (!scanned) log("扫到了，请在手机上点确认");
        scanned = true;
        break;
      case "scaned_but_redirect":
        if (res.redirect_host) server = `https://${res.redirect_host}`;
        break;
      case "need_verifycode":
        writeQrPage("", "请回到黑色窗口，输入手机上显示的数字");
        code = await ask(code ? "数字不对，请再输一次：" : "请输入手机微信上显示的数字，然后按回车：");
        continue;
      case "expired":
      case "verify_code_blocked":
        if (++refreshes > 5) throw new Error("二维码过期太多次了，请重新运行一次");
        log("二维码过期了，换一张新的");
        qrcode = await newQrCode();
        if (res.status === "verify_code_blocked") openInBrowser(QR_PAGE);
        server = LOGIN_SERVER;
        code = "";
        scanned = false;
        break;
      case "binded_redirect":
        throw new Error("微信说已经连过了。请在手机微信的 ClawBot 里断开旧的连接，再重新运行");
      case "confirmed":
        // 没有扫码人的编号就没法只认本人，宁可不连
        if (!res.bot_token || !res.ilink_user_id) throw new Error("微信返回的登录信息不完整，请重试");
        writeQrPage("", "连上了！可以关掉这个页面，去微信里聊天吧。");
        return { token: res.bot_token, baseUrl: res.baseurl || LOGIN_SERVER, userId: res.ilink_user_id };
    }
    await sleep(1000);
  }
}

// ---------- Claude ----------

/** 找到 claude 命令。返回一个函数：给参数，得到 spawn 需要的内容。 */
function findClaude() {
  const local = path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  let candidates = ["claude", local];
  if (process.platform === "win32") {
    const found = (spawnSync("where", ["claude"], { encoding: "utf8" }).stdout || "").split(/\r?\n/);
    candidates = [...found.filter((f) => /\.exe$/i.test(f)), local, ...found.filter((f) => /\.cmd$/i.test(f))];
  }
  for (const file of candidates) {
    // .cmd 只能经过 cmd.exe 运行，参数要自己加引号
    const toSpawn = /\.cmd$/i.test(file)
      ? (args) => [[file, ...args].map((a) => `"${a}"`).join(" "), [], { shell: true }]
      : (args) => [file, args, {}];
    const [cmd, args, opts] = toSpawn(["--version"]);
    if (spawnSync(cmd, args, { ...opts, stdio: "ignore" }).status === 0) return toSpawn;
  }
  return null;
}

function runClaude(claude, prompt, sessionId) {
  const [cmd, args, opts] = claude([
    "-p",
    "--output-format", "json",
    "--system-prompt-file", path.join(HERE, "persona.txt"),
    // 只聊天：不给任何工具，不连外部服务，不读本机的 Claude 设置
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--disable-slash-commands",
    ...(sessionId ? ["--resume", sessionId] : []),
  ]);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, cwd: CHAT_DIR, timeout: CLAUDE_TIMEOUT_MS, windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.on("close", (status, signal) => {
      let res;
      try {
        res = JSON.parse(out);
      } catch {
        res = null;
      }
      if (res && !res.is_error && res.result?.trim()) resolve({ text: res.result, sessionId: res.session_id });
      else if (signal) reject(new Error("Claude 想太久了，没有回"));
      else reject(new Error(res?.result || res?.errors?.join("；") || err.trim() || out.trim() || `claude 退出码 ${status}`));
    });
    child.stdin.end(prompt);
  });
}

async function askClaude(claude, state, prompt) {
  let reply;
  try {
    reply = await runClaude(claude, prompt, state.sessionId);
  } catch (err) {
    if (!state.sessionId || !/No conversation found/i.test(err.message)) throw err;
    reply = await runClaude(claude, prompt); // 旧的聊天记录不在了，开个新的
  }
  state.sessionId = reply.sessionId;
  saveState(state);
  return reply.text;
}

// ---------- 收消息、回消息 ----------

async function chat(claude, state) {
  const inbox = [];
  let busy = false;

  async function reply() {
    if (busy) return;
    busy = true;
    while (inbox.length) {
      const batch = inbox.splice(0); // Claude 说话时你又发了几条，就合在一起回
      const contextToken = batch.at(-1).contextToken;
      const stopTyping = showTyping(state, contextToken);
      try {
        const fresh = batch.findLastIndex((m) => NEW_TOPIC.has(m.text));
        if (fresh >= 0) {
          delete state.sessionId;
          saveState(state);
        }
        const texts = batch.slice(fresh + 1).map((m) => m.text);
        const now = new Date().toLocaleString("zh-CN", { dateStyle: "full", timeStyle: "short" });
        const answer = texts.length
          ? await askClaude(claude, state, `[${now}]\n${texts.join("\n")}`)
          : "好，前面的先放下，我们重新聊。";
        await sendText(state, contextToken, answer);
        log("回了一条");
      } catch (err) {
        log(`没回成：${err.message}`);
        if (!(err instanceof LoginExpired)) {
          await sendText(state, contextToken, "我这边出了点问题，这条没回成。电脑上的窗口里写了原因，稍后再发一次试试。").catch(() => {});
        }
      } finally {
        stopTyping();
      }
    }
    busy = false;
  }

  await call(state, "msg/notifystart", {}).catch((err) => {
    if (err instanceof LoginExpired) throw err;
  });
  log("已连上微信。去微信里的 ClawBot 发消息就行。这个窗口要一直开着，按 Ctrl+C 停止。");

  let waitMs = 35_000;
  let failures = 0;
  for (;;) {
    let res;
    try {
      res = await call(state, "getupdates", { get_updates_buf: state.cursor ?? "" }, waitMs + 10_000);
      if (failures >= 3) log("网络恢复了");
      failures = 0;
    } catch (err) {
      if (err instanceof LoginExpired) throw err;
      if (err.name === "TimeoutError") continue; // 没有新消息，正常
      if (++failures === 3) log(`连不上微信，会一直重试：${err.cause?.message ?? err.message}`);
      await sleep(failures < 3 ? 2000 : 30_000);
      continue;
    }
    if (res.longpolling_timeout_ms > 0) waitMs = res.longpolling_timeout_ms;
    if (res.get_updates_buf) {
      state.cursor = res.get_updates_buf;
      saveState(state);
    }
    for (const msg of res.msgs ?? []) {
      // 只理扫码的本人，不理别人、群和机器人自己
      if (msg.from_user_id !== state.userId || msg.group_id || msg.message_type === 2) continue;
      const text = messageText(msg);
      if (!text) continue;
      log("收到一条");
      inbox.push({ text, contextToken: msg.context_token });
    }
    void reply();
  }
}

async function main() {
  fs.mkdirSync(CHAT_DIR, { recursive: true, mode: 0o700 });
  const claude = findClaude();
  if (!claude) {
    console.error("没找到 Claude Code。请先安装并登录：https://code.claude.com/docs/zh-CN/setup");
    process.exit(1);
  }
  const [cmd, args, opts] = claude(["auth", "status"]);
  if (/"loggedIn":\s*false/.test(spawnSync(cmd, args, { ...opts, encoding: "utf8" }).stdout)) {
    console.error("Claude Code 还没登录。先运行一次 claude，按提示登录好，再回来运行这个。");
    process.exit(1);
  }

  let state = loadState();
  process.on("SIGINT", async () => {
    if (state.token) await call(state, "msg/notifystop", {}, 3000).catch(() => {});
    console.log("\n已停止。");
    process.exit(0);
  });

  for (;;) {
    if (!state.token) {
      const account = await login();
      // 同一个人重新扫码就接着原来的聊；换了人从头开始
      state = { ...account, sessionId: account.userId === state.userId ? state.sessionId : undefined };
      saveState(state);
    }
    try {
      await chat(claude, state);
    } catch (err) {
      if (!(err instanceof LoginExpired)) throw err;
      log("微信登录过期了，需要重新扫一次码");
      state = { userId: state.userId, sessionId: state.sessionId };
      saveState(state);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`出错了：${err.message}${err.cause ? `（${err.cause.message}）` : ""}`);
    process.exit(1);
  });
}
