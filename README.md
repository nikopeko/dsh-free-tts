# dsh-free-tts

**为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供本地、免费的朗读插件。**  
`dsh-free-tts` 用只监听本机回环地址的 Qwen3-TTS GGUF Plus 服务替代云端语音合成。文字不离开你的电脑，没有按字符计费，也不会发起云端语音合成请求。

> 当前源码版本：**v1.0.4**（DSH 0.4.0-rc.1 适配版）。公开的 v1.0.1 已在 **DSH Desktop 0.3.0-rc.2 + Windows + NVIDIA CUDA** 环境实测通过；v1.0.2 起兼容 DSH 0.4.0-rc.1。**v1.0.4 起模型默认关闭启动（不占显存）**，并在右键菜单新增持久化的「模型自启动」开关；同时保留 v1.0.3 对多 Host 共用 sidecar 时选中音色重复同步、刷日志问题的修复。

> [!IMPORTANT]
> **显存需求提示：** 本插件运行的是本地 Qwen3-TTS 1.7B GGUF/ONNX 模型（Talker Q5_K + Predictor Q8_0 + FP16 ONNX 编码/解码器）。加载并预热后大约会占用 **2–3 GB 显存**（实际数值随驱动、CUDA/ONNX Runtime 版本及量化文件略有浮动）；关闭右键菜单里的「本地语音模型」开关（或保持「模型自启动」关闭并重启）或完全退出 DSH 后，这部分显存会自动释放。建议使用支持 CUDA 的 NVIDIA 独立显卡，**8 GB 显存更稳妥**；显存低于约 4 GB 或仅用 CPU 时，不保证能流畅实时朗读。

## 功能

- **本地合成**：只监听 `127.0.0.1:8898`，输出 24 kHz 单声道 s16le 原始 PCM，不向公网暴露接口。
- **两种朗读范围**：只读本轮最后一段正文，或者读出本轮所有旁白和正文。
- **持续朗读**：开启后，助手一输出新正文就自动朗读；持续朗读开启期间，对话里的喇叭按钮保持蓝色常亮。
- **暂停 / 继续 / 结束**：点一下喇叭立即暂停或继续；短时间内再点一次可结束朗读。切换对话时会停止上一个对话的朗读；持续朗读模式下，切过去后需要手动点一次喇叭，才会从新对话最新正文开始读。
- **右键喇叭菜单**
  - 顶部是**模型自启动**开关，位置在模型显存开关上方。设置持久化保存：开启后每次打开 DSH 自动加载模型，关闭后每次打开 DSH 默认不加载模型（缺省关闭）；切换它不会改变当前会话的模型状态。
  - 其下是**本地语音模型**开关（即时显存开关），关闭和开启都有确认弹窗。关闭后卸载模型、释放显存，但 sidecar 仍保持在线；再次开启会重新加载并预热。
  - **括号文本过滤**：选择「读括号内文字」或「不读括号内文字」。支持 `()`、`（）`、`[]`、`［］`、`【】`、`{}`、`｛｝` 及嵌套括号，设置持久化保存。
  - **读出所有正文 / 只读最后的正文**。
  - **持续朗读模式**。
  - **语速 0.5×–2.0×，步进 0.1×**，设置保存在本机。采用 WSOLA 时间伸缩，调整语速时**音高和共振峰保持不变**；拖动滑条会从当前位置重新排布已经缓冲的音频。
- **自定义音色**：在官方朗读设置页的音色下拉旁边会出现「＋ 自定义音色」。上传约 5–15 秒清晰、单人、噪声少的人声音频或视频，FFmpeg 会自动提取音轨并转成 24 kHz 单声道；本地引擎据此制作可复用的音色配置。常见音频和视频容器都支持。这个功能做的是本地音色克隆 / 说话人条件提取，不是微调模型权重。
- **跟随 DSH 当前选中的音色**：Host Provider 会监听 `ctx.textToSpeech`，把 DSH 选择的音色实时同步给 sidecar；手动单条、读全部正文和持续朗读三条路径都使用当前音色。
- **状态条融入输入框**：输入框底部的「朗读中 / 朗读已暂停」只用于显示，不挡住回复文字，也不接收点击；只有真正点到喇叭按钮才会切换朗读状态。
- **退出自动释放显存**：sidecar 同时监视 Host 进程和 DSH 桌面主进程；完全退出 DSH 后会结束推理进程并释放显存。

## 按需下载模型

插件的发布包只包含代码和小型资源，**不包含几 GB 的模型权重、编译好的 llama.cpp CUDA 运行库、FFmpeg 或私人音色录音**。安装并启用插件后，在插件包或仓库目录运行一键下载脚本：

```powershell
setup.bat
# 或者：py -3.14 sidecar\bootstrap.py
```

脚本可以随时中断，重新运行会继续：

- 从 Hugging Face 的 `Solidaxel/Qwen3-TTS-GGUF` 固定版本下载可直接运行的 1.7B Base GGUF/ONNX 模型到 `%LOCALAPPDATA%\dsh-free-tts\model-base`，包含 embeddings 共约 **2.28 GB / 25 个文件**。
- 下载顺序为 `huggingface.co` → `hf-mirror.com` → `Emerald7664/Qwen3-TTS-ONNX` 备用镜像。每个文件都按固定字节数校验，支持 HTTP Range 断点续传和重试。
- 调用随包附带的安装器创建 Python 虚拟环境、下载固定版本的 llama.cpp/CUDA 运行库与 FFmpeg，并安装 Python 依赖。
- 自动在 DSH Desktop 的 harness 数据目录写入被 Git 忽略的 `dsh-free-tts.local.json`，指向已经下好的模型和运行时。完成后重启 DSH 即可。

只想下载权重、不安装运行时，可运行 `py -3.14 sidecar\bootstrap.py --model-only`。六个内置音色的参考录音随发布包提供，无需另行准备；你也可以换成自己的录音，或在界面里创建更多音色。下载器需要 Windows x64 上的 **Python 3.14**、可用的网络连接和足够磁盘空间（建议至少预留 8 GB）。

## 运行要求

本仓库提供 DSH Host Provider、浏览器客户端、Python sidecar、随包附带的小型 MIT 推理源码以及按需下载脚本。不包含模型权重、编译后的 llama.cpp 运行库、FFmpeg 二进制、私人音色配置或第三方参考录音。

你还需要：

1. 已安装 DSH Desktop，并且官方 **朗读** 插件（`@deepseek-ai/dsh-read-aloud-bundle`）可用。
2. 运行 `setup.bat` 后生成的模型、Python 环境和推理运行库。
3. 如果要把内置 `gemini` 音色换成自己的声音，需要一段你拥有使用权的 5–15 秒清晰参考录音。
4. 上传自定义音频或视频音色时需要 FFmpeg；一键安装脚本会自动下载。

## 安装

从 GitHub Release 下载 `dsh-free-tts-1.0.4.tgz`，通过 DSH 的 **插件 → 添加插件** 安装；或者使用你的 DSH 版本提供的命令行：

```powershell
dsh plugin --profile <配置名> add <dsh-free-tts-1.0.4.tgz 的路径>
```

启用 `dsh-free-tts` 后，它会插入本地 Provider，并禁用官方云端 `text-to-speech-deepseek` 配置。官方朗读的界面、控制器和注册表需要保持启用。

## 配置

仓库不提交任何本机路径或私人音色。可以通过环境变量提供路径：

| 环境变量 | 用途 |
|---|---|
| `DSH_FREE_TTS_PROJECT_DIR` | 推理工程目录；包含 `qwen3_tts_gguf` 包 |
| `DSH_FREE_TTS_PYTHON` | 推理用 Python 虚拟环境解释器 |
| `DSH_FREE_TTS_REF_AUDIO` | 内置 `gemini` 音色使用的参考 WAV 或 JSON |
| `DSH_FREE_TTS_MODEL_DIR` | 模型目录，可相对工程目录或绝对路径（默认 `model-base`） |
| `DSH_FREE_TTS_REF_TEXT` | 可选准确逐字稿；留空使用零样本说话人向量 |
| `DSH_FREE_TTS_VOICES_DIR` | 自定义音色配置与朗读模式保存目录 |
| `DSH_FREE_TTS_FFMPEG` | 上传自定义音色时使用的 FFmpeg 可执行文件 |
| `DSH_FREE_TTS_LOG_FILE` | 可选 sidecar 日志文件 |
| `DSH_FREE_TTS_LOCAL_CONFIG` | 可选的本地 JSON 配置文件路径 |

也可以在安装目录、DSH 工作目录或 DSH Desktop 的 harness 目录放置 `dsh-free-tts.local.json`，写入 `projectDir`、`pythonPath`、`refAudio`、`voicesDir`、`ffmpeg`、`logFile` 等键。该文件被 `.gitignore` 排除。必要路径缺失时，Provider 的可用性提示会直接指出缺少哪一项，不会静默启动一个不可用的引擎。

测试机上的启动过程约为 6 秒模型加载加预热。v1.0.4 起默认不加载模型：在右键喇叭菜单里先用「模型自启动」决定以后每次打开 DSH 是否自动加载，用下方的「本地语音模型」开关即时卸载或重新加载当前模型；两项互不影响。

## 内置音色与音源署名

发布包内置六个固定音色：**Gemini、DeepSeek、Claude、GPT、Grok、Qwen**。

**这六个音色的音源均来自 B站 UP主「牢大百科」**（Bilibili），由发布者从该 UP主公开视频中的角色语音整理为本地音色克隆参考样本。相关视频、角色声音及原录音的权利归原作者及原权利人所有；本项目仅作音源归属说明，不主张对原音频拥有权利。若原作者希望调整署名或下架相关音色，请通过仓库 Issues 联系。

内部配置 ID 保持小写 `gemini`、`deepseek`、`claude`、`gpt`、`grok`、`qwen` 以兼容 DSH 音色设置；界面与元数据中的展示名为正式大小写。

## 本机数据

你的录音、生成的自定义音色、日志和 `dsh-free-tts.local.json` 都只保存在本机，不会进入 Git 或发布包。克隆或公开任何声音前，请确认你拥有相应授权。

## 目录结构

- `index.js`：DSH Host Provider，注册到 `ctx.textToSpeech`（id 为 `deepseek-tts`）。负责启动和监控 sidecar、同步 DSH 选中的音色、更新动态音色列表和生命周期清理。
- `sidecar/tts_sidecar.py`：只监听回环地址的 HTTP 服务，提供 `/health`、`/voices`、`/reading-mode`、`/preferred-voice`、`/engine`、`/synthesize`。负责加载 GGUF Plus 引擎、过滤括号内容、管理音色、卸载和重载模型以及输出 PCM。
- `client.js`：通过 DSH 客户端模块加载器运行的原生浏览器脚本。提供手动、读全部和持续三种朗读方式，以及暂停继续、WSOLA 倍速重排、右键菜单、音色管理、确认弹窗和输入框状态条。
- `cordis.patch.yml`：可移植的插件配置补丁。路径在运行时从环境变量或本地配置解析，不写死个人路径。
- `sidecar/bootstrap.py`、`setup.bat`、`sidecar/model-manifest.json`：安装后的按需下载器、固定版本清单、校验大小与镜像。
- `runtime/`：随包附带的小型 MIT 推理源码及安装脚本；大体积运行库在安装后按需下载。

## 已知限制

- 主要实测环境为 Windows + NVIDIA CUDA；其他显卡或系统取决于你自行准备的推理运行时。
- 创建自定义音色需要 FFmpeg 和 5–15 秒干净人声；过短会被拒绝，超过 15 秒只截取前 15 秒。
- 持续朗读只读取已经出现的助手正文，不朗读工具日志、代码块或思考内容。
- 为了让保音高变速质量稳定，每句话会先完整合成再做 WSOLA 时间伸缩，因此第一句起播会比直接流式稍慢；后续句子仍会排队连续播放。
- 音色选择和设置页由官方朗读插件提供，页面上的部分文案来自官方界面。
- v1.0.1 只在 DSH Desktop `0.3.0-rc.2` 实测通过；v1.0.2 起 `engines.dsh` 声明为 `^0.3.0-rc.2 || ^0.4.0-rc.1`。0.4 线基于 `0.4.0-rc.1` 验证（仍是候选版本），不宣称兼容 `0.5` 及之后的版本。
- 多个 DSH Host 共用同一个 sidecar 端口时，sidecar 的 `preferredVoice` 是共享的最后写入值；各 Host 只在自身选择变化或检测到 sidecar 重启时同步一次，不再每个健康轮询互相覆盖。

## 开源协议

本项目采用 [MIT 协议](LICENSE)。随包附带的推理源码来自 Qwen3-TTS GGUF Plus / 上游 Qwen3-TTS-GGUF（MIT），详见 `runtime/LICENSE`。本项目与 DeepSeek AI 无隶属关系；DeepSeek Harness、Qwen 等名称归各自项目所有。
