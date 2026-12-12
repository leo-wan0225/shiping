# video-pipeline

创意短视频生产流水线：**创意 → 分镜脚本（storyboard.json）→ 逐镜头生成（前端渲染 / 豆包文生·图生视频）→ 尾帧接力 → 合并成片**。

ZCode 侧通过 workspace MCP server `video-pipeline`（`.zcode/config.json`）自动加载；`/video` 命令与 `video-pipeline` skill 描述完整工作流。本文件面向直接使用 CLI / 排障的场景。

## 目录

```
pipeline/
├── cli.js            # CLI（全部 JSON 输出）
├── mcp-server.js     # MCP stdio server（10 个工具）
├── lib/
│   ├── env.js        # D 盘路径约束（TEMP/CACHE/JOBS 全在项目内）
│   ├── ffmpeg.js     # 探测/取帧/归一化拼接/PNG序列叠层
│   ├── jobs.js       # 任务状态（断点续跑）
│   ├── schema.js     # storyboard zod schema + 额度估算
│   ├── runner.js     # 分镜执行/接力/合成
│   ├── postprocess.js # 镜头去水印后处理（delogo/inpaint backend 分发）
│   ├── doubao/
│   │   ├── chrome.js   # 调试 Chrome(9222) 会话
│   │   ├── video.js    # 文生+图生视频（上传图/模型/滑块/确认卡）
│   │   ├── image.js    # 图片生成（Seedream 5.5 新入口）
│   │   └── download.js # 带 Cookie 下载
│   └── frontend/renderer.js  # HTML→逐帧→MP4（__seek 契约）
└── test/             # 冒烟脚本（mcp-smoke / schema-check / mini-server）
```

产物：`video-work/jobs/<时间戳-任务名>/`（storyboard.json、state.json、clips/、frames/、work/、logs/、final.mp4）。

## 快速开始（CLI）

```bash
node pipeline/cli.js plan <storyboard.json>          # 建任务，返回额度与缺图清单
node pipeline/cli.js run  <jobDir> [--only <shotId>] # 顺序执行（可只跑一个镜头）
node pipeline/cli.js compose <jobDir>                # 合并成片
node pipeline/cli.js resume <jobDir> <shotId>        # 超时镜头恢复下载
node pipeline/cli.js postprocess <jobDir> [shotId]   # 去水印后处理（需 storyboard 配 postprocess）
node pipeline/cli.js status <jobDir>
node pipeline/cli.js render-frontend --html x.html --out x.mp4 [--webm --transparent ...]
node pipeline/cli.js image --prompt "..." --out-dir ...
node pipeline/cli.js frame <video> --last --out tail.png
```

前端模板契约：暴露 `window.__seek(tMs)` 同步渲染任意毫秒画面（首选）；或仅用 rAF 驱动动画（渲染器注入虚拟时钟）。禁止 CSS animation/transition。

## 关键事实

- **豆包图生视频（已实测）**：网页端无首尾帧开关；实现方式 = 隐藏 `input[type=file]` 上传图片（≤4 张）+ 提示词描述角色（`composeImageRolePrompt` 自动拼「第1张图片是视频的首帧…」，实测首帧生效）。角色：`first`/`last`/`ref`。上传中发送会被吞，pipeline 等上传完成（mask 消失）再继续。
- **尾帧接力**：shot 设 `firstFrame:{from:'prev',frame:'last'}`，runner 自动取上一镜头视频尾帧（JPEG，上传更快）作首帧。
- **比例**：shot.ratio > storyboard.ratio > 按首帧图自动推断 > 9:16；`"自动"` 表示跟随豆包。
- **模型**：Seedance 2.0 Mini（默认 1x）/2.0 Fast(1x)/2.0(2x)/2.5 Flash(2x)/2.5(5x)；时长滑块 4–15s 逐秒。
- **失败语义**：提交后任何失败都返回 `resumeUrl`（submitted:true），用 resume 恢复，**不要重新生成**；串行锁 `tools/tmp/doubao.lock`（心跳 10 分钟，死进程可接管），并发任务返回 DOUBAO_BUSY。
- **审核产物（供用户人工审核）**：每条片段自动产出 `frames/<id>-first.jpg`、`<id>-last.jpg`、`<id>-sheet.jpg`（3x2 拼板）；合成后有 `final-sheet.jpg`。**Agent 不代看图**——画面对错由用户依据拼板判断，agent 只汇报 probe 数值指标。
- **图片生成（已实测）**：走首页「图片生成」技能（Seedream 5.5），`generate_image` 工具 / CLI `image`；中文提示词建议 `--prompt-file`（Git Bash 命令行中文会被包装层截断）。
- **合成**：归一化（尺寸/帧率/SAR/静音轨补齐）→ concat demuxer；叠层用 PNG 序列（alpha 可靠）。本机 gyan essentials 构建 libvpx（VP8/VP9）**不支持 alpha 编码**，webm 输出不带透明通道，仅供预览。
- **水印**：豆包生成 MP4 与图片均带"豆包AI生成"水印；视频片段可用 shot.postprocess 去水印（见下节），图片无后处理。
- **路径红线**：所有临时/缓存/产物只在 D 盘项目内（`tools/tmp`、`tools/cache`、`video-work/`）；`lib/env.js` 在进程级强制 TEMP/TMP 指向 `tools/tmp`。

## 去水印后处理

storyboard 的 shot 可选 `postprocess` 字段；`run` 在镜头生成后自动执行，也可 `postprocess <jobDir> [shotId] [--force]` / MCP `postprocess_shot` 手动触发（对已交付任务补去水印）。产物 `clips/<shotId>.clean.mp4`，state 的 `clipPath` 随之指向 clean 版（原片段存 `sourceClipPath`），compose 无感知。

```jsonc
// shot 里加：
"postprocess": {
  "backend": "delogo",                    // delogo（默认，零依赖）| inpaint（质量档，需 IOPAINT_BIN）
  "regions": [                            // 水印位置，画面百分比 0~100，最多 4 个
    { "x": 80, "y": 2, "w": 18, "h": 8 }  // 末尾一瞬才出现的残影可加 from/to（秒，仅 delogo）
  ],
  "maskPath": "video-work/xx/mask.png",   // 可选：自定义 mask 图（白=去除，须与片段同尺寸；inpaint 用）
  "model": "lama",                        // 可选：inpaint 模型名
  "command": "run --model={model} ..."    // 可选：覆盖外部命令模板（占位符 {frame}/{mask}/{outDir}/{model}，结果须以同名写入 {outDir}）
}
```

- **坐标确认**：`node pipeline/cli.js frame clips/<id>.mp4 --out wm.png` 抽帧目检水印位置，换算成百分比。
- **delogo**：ffmpeg 内置滤镜单趟重编码（音轨直拷），固定位置半透明 logo + 平缓背景效果最好；CPU 秒级完成。
- **inpaint**：抽帧 → mask（regions 生成或 maskPath）→ 逐帧调 IOPaint → 回帧 → 音轨回灌。任意背景质量最好，但 CPU 逐帧约 1~2s/帧（5s/30fps 镜头 ≈ 2~5 分钟）。
- **失败语义**：后处理失败不阻塞交付——status 保持 done（clipPath 仍为带水印原片），错误记 `postprocessError`，修好配置后重跑 `postprocess` 只补后处理、不重新生成（不耗豆包额度）。

### IOPaint 安装（可选，启用 inpaint 后端）

```bash
pip install iopaint                     # CPU 版即够（自动装 PyTorch CPU，约 2GB）
# 缓存收敛到 D 盘（红线：禁止写 C 盘）—— 加到环境变量：
setx HF_HOME  D:\ideaspace\shiping\tools\cache\hf
setx TORCH_HOME D:\ideaspace\shiping\tools\cache\torch
# 验证并拿到可执行路径（setx 后新开终端生效）：
iopaint --help
```

然后把可执行文件路径设为环境变量 `IOPAINT_BIN`（如 `C:\Python311\Scripts\iopaint.exe`，或建 `tools/iopaint/` 目录放进去），`postprocess` 模块惰性解析，未配置时选 inpaint backend 会报指引导向错误。

## 多 harness 集成

单一源：`.agents/skills/video-pipeline/SKILL.md`（ZCode 原生可发现，无需 .zcode 副本）。安装器把集成物分发到其他 harness：

```bash
node pipeline/scripts/install-agents.js <opencode|deepseek|all> [--dry-run] [--force] [--mcp-snippet]
```

- **opencode**：拷 skill → `.opencode/skills/video-pipeline/`；生成 `.opencode/command/video.md`（`/video` 命令）；合并 `opencode.json` 的 `mcp.video-pipeline`（只添加缺失键，不覆盖用户配置）。已实测 `opencode mcp list` 显示 connected。
- **deepseek**：合并根 `AGENTS.md`（`<!-- video-pipeline:start/end -->` 标记块，幂等）；其 MCP 配置格式未验证，`--mcp-snippet` 打印标准 mcpServers JSON/TOML 片段供手工粘贴。CLI（Bash 即可用）是无 MCP harness 的可靠兜底。
- 语义：幂等（内容相同跳过）；目标已存在且不同时报错，`--force` 覆盖前自动备份 `<path>.backup-<时间戳>`；JSON 输出。

## 一次性准备

1. 调试 Chrome 已配置（`tools/chrome-profile`，端口 9222）：首次使用运行 `node pipeline/lib/doubao/chrome.js` 里的流程（或任一生成命令，会自动启动 Chrome），并在弹出的 Chrome 窗口中登录豆包——登录态存在该 profile 里，之后持久复用。
2. npm 依赖已装在 `pipeline/node_modules`（sdk/playwright-core/zod@3.25——zod 必须 v3.25 与 SDK 同实例，v4 会崩）。

## 冒烟

```bash
node pipeline/test/mcp-smoke.js     # MCP stdio 全链路（listTools/validate/plan/extract_frame/status）
node pipeline/test/schema-check.js  # schema 解析
```
