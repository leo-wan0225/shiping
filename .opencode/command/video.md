---
description: 创意 → 分镜脚本 → 逐镜头生成（前端渲染 / 豆包文生·图生视频）→ 合并成片
---

# /video 创意短视频一键生产

用户创意：$ARGUMENTS

开始前必读并严格遵循 skill：`.opencode/skills/video-pipeline/SKILL.md`（工具、判断规则、storyboard 模板、豆包约束都在其中）。MCP 工具不可见时一律用 CLI 兜底：`node D:\ideaspace\shiping\pipeline\cli.js ...`。

## 流程

1. **$ARGUMENTS 为空**：询问主题/风格/时长/比例，再继续。
2. 按 skill 的「实现方式判断」为每个镜头选 route（frontend / doubao_t2v / doubao_i2v + 用图方式：多参考图组合 / 首帧接力 / 首尾帧）。
3. 素材优先级：用户已有素材先索要；用户没有 → **先用 generate_image 批量生成参考图**（定妆照 + 各场景首帧，全局比例/模型/画风先与用户锁死），再走图生视频，不默认裸文生视频。
4. validate_storyboard → 额度估算。**豆包镜头 >2 个或使用高消耗模型（Seedance 2.5 / 2.5 Flash / 2.0）时，先向用户确认额度再生成**；只跑 frontend 可直接继续。
5. plan_job → 逐镜头 run_shot(background:true) + job_status 轮询；豆包镜头严格串行；超时用 resume_shot，禁止重新生成。
6. 全部主轨完成后 compose_job，报告 final.mp4 路径与 probe（时长/分辨率/帧率），并把 final-sheet.jpg 路径交给**用户人工审核**（agent 不代看图），用户确认后才算交付。
7. 修改需求：改任务目录里的 storyboard.json → 只重跑受影响镜头 → 重新 compose。

## 约束

- 一切产物在 video-work/jobs/<任务>/；临时文件一律 D 盘项目内，禁止写 C 盘。
- 豆包一次只跑一个生成任务；并行只允许 frontend 镜头。
- 未经用户确认不擅自消耗高消耗模型额度；不下载版权不明素材。
