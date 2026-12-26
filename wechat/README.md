# 在微信里和 Claude 聊天

扫码连上以后，在微信的 ClawBot 里发消息，Claude 就在微信里回你。

这个文件夹和“喵懂”网站没有关系，网站用不到它。

## 要准备什么

- 一台能一直开着的电脑（Mac 或 Windows）。电脑关机或睡着了，微信里就没人回。
- [Node.js](https://nodejs.org/zh-cn)，下载 LTS 版本安装。
- [Claude Code](https://code.claude.com/docs/zh-CN/setup)，装好后运行一次 `claude`，登录自己的账号。
- 手机微信里有 ClawBot（“我 → 设置 → 插件”）。没有的话先把微信更新到最新版，这个功能可能还没对所有人开放。

## 怎么用

1. 在终端里进入这个文件夹，运行：

   ```
   node chat.mjs
   ```

2. 浏览器会弹出二维码，用微信扫，在手机上确认。
3. 去微信里的 ClawBot 发消息。

终端窗口要一直开着，按 Ctrl+C 停止。下次再运行不用重新扫码。

发“换个话题”，Claude 会放下前面的内容，从头聊。

想改 Claude 说话的方式，改 `persona.txt`，发一次“换个话题”后生效。

## 能做什么，不能做什么

- 能看懂文字，也能看懂微信转成文字的语音。图片、视频和文件还看不了。
- 只聊天。Claude 在这里没有任何工具，碰不到电脑里的文件，也不能上网。
- 只回扫码的本人，别人和群里的消息一律不理。

## 会不会收费

小工具本身不收费。Claude 的回复算在你自己 Claude 套餐的额度里，和平时用 Claude 是同一份额度。

额度用完后会不会多花钱，看你有没有开“Usage credits”（用量额度）。在 [claude.ai/settings/usage](https://claude.ai/settings/usage) 里确认它是关着的：关着就只是暂时不回，等额度恢复；开着会按量收费。

## 隐私

聊天内容会经过腾讯和 Anthropic 的服务器。**不要发来访者的姓名、病历、听力报告这类资料。**

登录信息和聊天进度存在电脑的 `.miao-wechat` 文件夹（在用户主目录里），聊天记录由 Claude Code 存在 `.claude` 文件夹。不要把它们发给别人。想彻底断开，在手机微信的 ClawBot 里解除连接，再删掉 `.miao-wechat`。

## 来源

微信协议参照腾讯的开源包 [@tencent-weixin/openclaw-weixin](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin)（MIT）。二维码用的是 Kazuhiko Arase 的 QRCode for JavaScript（MIT）。这是自己做的小工具，不是腾讯或 Anthropic 的官方产品。

测试（Mac 或 Linux）：`node --test test.mjs`
