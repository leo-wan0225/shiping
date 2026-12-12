<!-- video-pipeline:start -->
## 视频生产（video-pipeline）

用户提出做视频/宣传片/分镜脚本/AI 短片等需求时，按 `.agents/skills/video-pipeline/SKILL.md` 的完整工作流执行。
无 MCP 或工具不可见时一律走 CLI（JSON 输出）：`node D:\ideaspace\shiping\pipeline\cli.js plan|run|compose|resume|status|frame|image|render-frontend ...`。

要点：
- 先澄清并产出 storyboard.json（分镜+完整提示词），用 validate_storyboard / `cli.js plan <file>` 校验；缺图先问用户要，或用 generate_image 批量生成参考图（定妆照+各场景首帧）再图生视频（多参考图 first+ref 组合），不默认裸文生视频。
- 豆包镜头严格串行；超时/中断用 resume 恢复，**绝不重新生成**（会重复消耗额度）；镜头 >2 或用高消耗模型先向用户确认额度。
- 只读冒烟（不耗额度）：`node pipeline/cli.js status video-work/jobs/20261209-213508-i2v-smoke`。
- 所有产物/临时文件只在 D 盘项目内；Windows shell 命令行避免中文（中文提示词走 --prompt-file）。
<!-- video-pipeline:end -->