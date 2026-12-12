---
name: video-pipeline
description: >
  创意短视频生产流水线：用户给创意/需求 → 产出分镜与脚本（storyboard.json）→ 判断每个镜头走
  「前端代码渲染」还是「豆包生成」（文生视频 / 图生视频 / 多参考图 / 首帧-首尾帧）→ 逐镜头生成（尾帧接力保证连贯）→
  合并成片 final.mp4。当用户提出"做一个视频、生成宣传片、把创意做成短视频、出分镜脚本、AI 视频、
  动画视频、视频合成"等需求时使用。豆包能力经 MCP server `video-pipeline` 提供；各 harness 的工具
  前缀不同，MCP 不可用时一律走 CLI 兜底（见下）。
---

# video-pipeline：创意 → 分镜 → 生成 → 合成

把创意判断交给 Agent，把生成、接力、合成交给确定性 pipeline（`D:\ideaspace\shiping\pipeline`）。
所有产物在 `D:\ideaspace\shiping\video-work\jobs\<任务>\`，所有临时文件在 D 盘项目内，禁止写 C 盘。

## 接入方式（各 harness）

- **有 MCP 的 harness**：注册 stdio server `video-pipeline`（`node D:\ideaspace\shiping\pipeline\mcp-server.js`，cwd 无关）。ZCode 已在 `.zcode/config.json` 注册，OpenCode 由 `pipeline/scripts/install-agents.js opencode` 写入 `opencode.json`。
- **无 MCP 或工具不可见**：**一律走 CLI 兜底**（多次实测比 MCP 更可靠）：`node D:\ideaspace\shiping\pipeline\cli.js plan|run|compose|resume|status|frame|image|render-frontend ...`（JSON 输出；长任务用 Bash 后台跑）。
- 命令入口：ZCode `/video`；OpenCode `/video`（由安装器生成）；其余 harness 按 AGENTS.md 的工作流小节执行。

## 能力与工具

MCP 工具（server: video-pipeline）：

| 工具 | 用途 | 耗时 |
|---|---|---|
| `validate_storyboard` | 校验分镜、估额度、列出缺失图片 | 秒级 |
| `plan_job` | 建任务目录（storyboard.json + state.json） | 秒级 |
| `run_shot` | 生成单个镜头（`background:true` 推荐） | 豆包 1~20 分钟 |
| `resume_shot` | 超时镜头按 resumeUrl 恢复下载，不重复消耗额度 | 与生成同量级 |
| `compose_job` | 归一化拼接主轨 + PNG 序列透明叠层 → final.mp4 | 秒~分钟 |
| `job_status` | 查询进度/产物/resumeUrl | 秒级 |
| `generate_image` | 豆包文生图/图生图（Seedream 5.5），可产首帧素材 | 30~90 秒 |
| `extract_frame` | 视频 → 首帧/尾帧/指定帧 PNG | 秒级 |
| `render_frontend` | HTML 动画 → MP4/透明叠层（`background:true` 推荐） | 1~3 分钟 |

等价的 CLI（长任务更适合 Bash 后台跑）：`node D:\ideaspace\shiping\pipeline\cli.js plan|run|compose|resume|status|frame|image|render-frontend ...`（输出 JSON）。

## 标准工作流

1. **澄清**：确认主题、时长、比例（默认 9:16）、风格、参考素材。素材优先级（**默认准则**）：
   - 用户已有素材（真人/产品/品牌/参考图）→ 直接用，向用户索要；
   - 用户没有 → **一致性优先：先用 `generate_image` 为各场景/主体批量生成参考图**（定妆照 + 各镜头首帧/场景图，串行后台跑），再走图生视频；不要默认裸文生视频（2026-12-11 pusanman 已验证：先图后片一致性明显更好）；
   - 全局参数（比例/模型/画风）在**首批图生成前**向用户锁死——换比例=全部参考图重出。
2. **分镜**：按下方模板产出 storyboard.json（每镜头给完整拍摄脚本：主体/场景/动作/运镜/声音）。
   镜头时长：豆包仅 4~15 秒；连贯动作 10~15s，快切 4~5s。总计超过 2 个豆包镜头或含高消耗模型（Seedance 2.5 / 2.5 Flash / 2.0）时，**先向用户确认额度**。
3. **校验**：`validate_storyboard` → 若 `requiredImages` 有缺图：按素材优先级处理——问用户要，或按上方准则批量 `generate_image`，或改首帧接力（`firstFrame: {from:'prev'}`）。
4. **建任务**：`plan_job` → 记下 jobDir。
5. **逐镜头生成**：对每个镜头 `run_shot(jobDir, shotId, background:true)`，然后 `job_status` 轮询（间隔 30~60s）。
   - 豆包一次只能跑一个生成任务（有串行锁，第二个任务会返回 DOUBAO_BUSY），禁止并行；frontend 镜头可与等待期并行。
   - 每条豆包片段落地后自动产出 `frames/<id>-first.jpg`、`<id>-last.jpg`、`<id>-sheet.jpg`（3x2 拼板，**供用户人工审核用**）；合成后任务根目录有 `final-sheet.jpg`。
   - `VIDEO_TIMEOUT` / 中断：**不要重新生成**。已提交过的镜头 state 里带 `resumeUrl`（`resumable: true`），用 `resume_shot` 或 CLI `resume` 恢复；确定要重来才用 `run_shot(force:true)`（会再次消耗额度）。
   - 失败镜头重试前先看 `job_status` 里 meta.settings / message / diag（失败时自动存截图）。
6. **合成**：全部主轨 done 后 `compose_job` → `final.mp4`。
7. **交付（人工审核）**：报告 final.mp4 路径、时长/分辨率（compose.probe），并把 `final-sheet.jpg`（及需要复查的单帧）路径交给**用户人工审核**。**Agent 不代看图**（无论是否支持多模态）：画面对不对由用户判断，agent 只负责数值指标（probe/文件大小/state 状态）。用户确认后才算交付完成。
   用户提修改时：改 storyboard.json 对应镜头（在任务目录里），只 `run_shot` 该镜头再 `compose_job`，未改动的镜头不重新生成。

## 实现方式判断（每镜头逐一过）

**A. 前端渲染（route: frontend）**——满足任一条：
- 几何图形、排版文字、数据可视化、粒子/图形动画、UI 演示、文字卡片、渐变过渡；
- 需要文字精确可读（AI 生视频文字易花）；
- 需要帧级精确（无缝循环、卡点、与其它素材对齐）；
- 无需写实人物/真实世界物理。
  写 HTML 模板（720x1280 或按 compose 尺寸），遵守确定性契约：**暴露 `window.__seek(tMs)`** 同步渲染任意时刻（首选），或仅用 rAF 驱动（渲染器自动注入虚拟时钟）；禁止 CSS animation/transition 与真实时钟依赖。
**B. 豆包文生视频（route: doubao_t2v）**：写实场景、复杂动作、无连贯性要求的独立镜头。
**C. 豆包图生视频（route: doubao_i2v）**：需要主体/风格跨镜头一致时的默认路线（已实测）。**用图方式不限于首帧/首尾帧，支持多参考图组合**：
- **多参考图（推荐）**：`images: [{path, role}]`，role: `first`（首帧）/ `last`（尾帧）/ `ref`（主体/风格参考）。典型组合 = 该镜头首帧 first + 全局定妆照 ref；也可**纯多 ref**（不给首帧，画面自由度更大）；一次最多 4 张。每张图的角色在提示词里说明（第1张=首帧、第2张=主体参考…），pipeline 自动拼接进提示词。
- **首帧接力**：`firstFrame: { from: 'prev', frame: 'last' }`（上一镜头尾帧自动提取为本次首帧）——适合镜头间画面需严格衔接的连续动作。
- **首尾帧**：`firstFrame: {path}` + `lastFrame: {path}`——两端画面都要精确时。
- 参考图生产的标准批次：① 文生图出定妆照（主体一致性锚点）+ 第一场景图 → ② 以定妆照为 `--ref` 图生图出其余场景首帧 → ③ 图片复制为规范命名（如 ff01/ff02/ref.png）供 storyboard 引用。
**判断细则**：主体一致且动作从静止起始 → 首帧/首尾帧；主体一致但动作自由 → ref 参考图；无一致要求 → 文生。

## storyboard.json 模板

```json
{
  "name": "任务短名",
  "brief": "一句话创意",
  "ratio": "9:16",
  "defaults": { "duration": 10, "model": "Seedance 2.0 Mini" },
  "compose": { "width": 720, "height": 1280, "fps": 30 },
  "shots": [
    {
      "id": "shot-01",
      "route": "doubao_i2v",
      "prompt": "【角色/场景锁定】…【本段动作】…【运镜】…【声音】…【画面无文字/水印】…",
      "duration": 10,
      "images": [ { "path": "video-work/jobs/<任务>/frames/xxx.png", "role": "first" } ],
      "firstFrame": null, "lastFrame": null
    },
    { "id": "shot-02", "route": "doubao_i2v", "prompt": "…（提示词里说明：第1张为首帧，第2张为女主角定妆照/主体参考）", "duration": 10,
      "images": [
        { "path": "video-work/<素材>/ff02.png", "role": "first" },
        { "path": "video-work/<素材>/ref.png", "role": "ref" }
      ] },
    { "id": "shot-03", "route": "doubao_t2v", "prompt": "…", "duration": 10,
      "firstFrame": { "from": "prev", "frame": "last" } },
    { "id": "title-01", "route": "frontend", "html": "video-work/jobs/<任务>/title.html", "duration": 3 },
    { "id": "ov-01", "route": "frontend", "html": "video-work/jobs/<任务>/overlay.html",
      "duration": 10, "overlayOn": "shot-01" }
  ]
}
```

提示词模板（豆包）：`【角色/场景锁定】主体+环境+风格锁定；【本段动作】镜头内完整动作序列；【运镜】推拉摇移；【声音】环境音/对白（无对白则写"无对白"）；【画面】不出现文字字幕logo`。相对路径一律相对项目根 `D:\ideaspace\shiping`。

## 豆包约束（2026-12 实测）

- 模型：Seedance 2.0 Mini（默认，1x）/ 2.0 Fast（1x）/ 2.0（2x）/ 2.5 Flash（2x）/ 2.5（5x）；换模型在 shot.model。
- 时长滑块 4~15s 逐秒；比例 自动/3:4/4:3/9:16/16:9/1:1/21:9。
- 提交后豆包会弹「视频生成参数确认」，pipeline 自动确认；结果路由 /chat/<id>，超时后 resumeUrl 可恢复。
- 生成带豆包水印（video_gen_watermark_dyn），当前无法去除。
- 需要调试 Chrome（tools/chrome-profile）已登录豆包；pipeline 会自动启动，未登录时报 NOT_LOGGED_IN。
- 4s 片段 1~5 分钟，15s 可能 5~20 分钟；`DOUBAO_VERBOSE=1` 每 60s 打一条进度。

## 硬性规则

- 所有素材、缓存、临时文件必须在 D 盘项目内；storyboard 相对路径相对项目根。
- Windows shell 命令行里避免中文（包装层会截断）：长/中文提示词用文件（CLI `image --prompt-file`；分镜写进 storyboard.json 不受影响）。
- 豆包生成前：镜头数 >2 或用高消耗模型 → 必须先向用户确认额度。
- 不要并行运行多个豆包镜头；不要在超时后重新生成（用 resume）。
- 每次合成后用 compose.probe 汇报时长/分辨率；**成片质量由用户依据拼板/单帧人工审核，agent 不代看图**（多模态与否都不看，省 token 且画面判断归用户）。
- 用户未明确说"自动"时，成片交付前把分镜和首帧/尾帧接力方案讲给用户听（简要即可），确认后再生成为宜。
