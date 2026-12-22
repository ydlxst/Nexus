# voice-tools：Fish Audio 语音合成与腾讯 SILK 转码

`voice/fish_voice.js` 是按需运行的命令行工具：调用 Fish Audio 合成语音，转成 QQ 语音条使用的腾讯 SILK v3 格式，再解码核对一遍。运行完即退出，不发送 QQ 消息，也不连接桥。

## 目录

- `voice/fish_voice.js`：合成、转码、核对。
- `voice/bin/silk_encoder`、`voice/bin/silk_decoder`：Linux x64 的 SILK 编码器和解码器，来自 [silk-v3-decoder](https://github.com/kn007/silk-v3-decoder)，许可证见同目录 `LICENSE`。

## 运行环境

- Node.js 18 以上。
- `ffmpeg`（在 PATH 中）。
- Linux x64（编码器和解码器是 Linux 程序）。所以合成一般在 Linux 机器上做，运行 QQ 的 Windows 主机只负责发送现成的 SILK 文件。
- 环境变量 `FISH_AUDIO_API_KEY`：Fish Audio 的 API Key。工具不会打印或写入它。
- 可选环境变量 `FISH_AUDIO_REFERENCE_ID`：默认声线 ID。

## 用法

```bash
# 合成（默认模型 s3-pro-free，1.0 倍速）
node voice/fish_voice.js --text "你好，这是一条测试语音。" --reference-id <声线ID> --out out.silk
node voice/fish_voice.js --text-file line.txt --out out.silk

# 只检查参数和设置，不联网
node voice/fish_voice.js --text "测试" --out out.silk --dry-run
node voice/fish_voice.js --show-settings

# 只把本地音频转成 SILK（不调用 Fish Audio）
node voice/fish_voice.js --encode-only --in input.wav --out out.silk

# 核对已有的 SILK 文件
node voice/fish_voice.js --inspect out.silk
```

其他参数：`--speed <倍速>`、`--model <模型>`、`--api-base <地址>`、`--keep-temp`（保留中间文件）、`--no-gui-settings`（忽略 GUI 设置）。不带参数运行会打印完整帮助。

输出是一行 JSON，包含 `silkPath`、`md5`、`fileSize`、`duration`（整数秒）、`rms`、`waveAmplitudes`（15 个点），以及可直接拼进发送命令的 `bridgeArgs`。

## 发送语音条

把生成的 `.silk` 复制到运行 QQ 的主机，然后：

```powershell
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\send-private.js --to 10002 --voice C:\Nexus\voice\out.silk --wave <15个整数> --bubble "<中文翻译>"
```

- 私聊用 `--to`，群聊用 `--group`。
- 语音条后面的文字气泡会在语音之后发出，可以用来补一条翻译。
- 先加 `--dry-run` 只检查参数，不发送。
- 更多参数见 [bridge/README.md](../bridge/README.md) 的「语音条」一节。

## 与 GUI「Fish Audio」页配合

设置面板的「Fish Audio」页可以保存 API 地址、模型、声线和语速（`gui/fish-audio.json`），API Key 用 Windows DPAPI 加密保存（`gui/fish-audio.key`）。

设置优先级：命令行参数 > GUI 设置 > 内置默认值。合成机和运行 QQ 的主机不是同一台时：

1. 在运行 QQ 的主机上执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File gui\fish-gui-bridge.ps1 -Action settings`，得到一行 JSON（不含密钥）。
2. 在合成机上把这行 JSON 从标准输入交给 `node voice/fish_voice.js --pull-gui-settings`，会写入 `voice/gui-settings.snapshot.json`。
3. 之后合成时自动采用这份设置。

如果 GUI 里保存了 Key，`fish_voice.js` 不会直接联网，而是输出 `remoteTtsRequired: true` 和后续步骤：在运行 QQ 的主机上用 `fish-gui-bridge.ps1 -Action tts` 代为请求，取回音频后执行 `node voice/fish_voice.js --finish-remote --audio <音频> --out out.silk` 完成转码。详细说明见 [bridge/CODE_NOTES.md](../bridge/CODE_NOTES.md) 第 9 节。

## 注意

- 放慢语速会有明显电音，建议保持 1.0 倍速。
- 中国大陆网络可能无法直连 `https://api.fish.audio`，需要时用 `--api-base` 或 GUI 设置换成可用地址。
- 不要在命令行、日志或配置文件里写明文 API Key。
