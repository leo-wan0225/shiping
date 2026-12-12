#!/usr/bin/env node
'use strict';
/**
 * install-agents.js — 把 video-pipeline 集成到其他 agent harness（项目级）。
 *
 * 单一源：<项目根>/.agents/skills/video-pipeline/SKILL.md（ZCode 原生可发现）。
 * 用法：node pipeline/scripts/install-agents.js <opencode|deepseek|all> [--dry-run] [--force] [--mcp-snippet]
 *
 * - opencode : 拷贝 skill 到 .opencode/skills/；生成 .opencode/command/video.md；
 *              合并 opencode.json 的 mcp.video-pipeline（只添加缺失键，不覆盖用户配置）。
 * - deepseek : 生成/合并项目根 AGENTS.md（标记块幂等替换）；MCP 配置格式未验证，
 *              用 --mcp-snippet 打印标准片段供手工粘贴，不写任何配置文件。
 * - --dry-run：只打印计划；--force：覆盖前备份为 <path>.backup-<时间戳>；内容相同则跳过（幂等）。
 */
const fs = require('fs');
const path = require('path');

const PIPELINE_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(PIPELINE_ROOT, '..');
const SKILL_SRC = path.join(PROJECT_ROOT, '.agents', 'skills', 'video-pipeline');

const args = process.argv.slice(2);
const targets = args.filter((a) => !a.startsWith('--'));
const DRY = args.includes('--dry-run');
const FORCE = args.includes('--force');
const SNIPPET = args.includes('--mcp-snippet');

function out(json) { console.log(JSON.stringify(json, null, 2)); }
function fail(msg) { out({ success: false, error: msg }); process.exit(1); }

const ts = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15).replace(/(\d{8})(\d{6})/, '$1-$2');

function walk(dir, base = dir) {
  const files = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...walk(p, base));
    else files.push({ rel: path.relative(base, p), abs: p });
  }
  return files;
}

function sameDir(a, b) {
  if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
  const fa = walk(a), fb = walk(b);
  if (fa.length !== fb.length) return false;
  const map = new Map(fb.map((f) => [f.rel.split(path.sep).join('/'), f.abs]));
  for (const f of fa) {
    const key = f.rel.split(path.sep).join('/');
    const other = map.get(key);
    if (!other) return false;
    if (fs.readFileSync(f.abs, 'utf8') !== fs.readFileSync(other, 'utf8')) return false;
  }
  return true;
}

function sameFile(a, b) {
  return fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a, 'utf8') === fs.readFileSync(b, 'utf8');
}

function backup(p, actions) {
  if (!fs.existsSync(p)) return;
  const dst = `${p}.backup-${ts()}`;
  if (DRY) { actions.push({ action: 'backup', path: dst, status: 'planned' }); return; }
  fs.renameSync(p, dst);
  actions.push({ action: 'backup', path: dst, status: 'done' });
}

function copyDir(src, dst, actions) {
  if (sameDir(src, dst)) { actions.push({ action: 'copy-dir', path: dst, status: 'skipped-identical' }); return; }
  if (fs.existsSync(dst)) {
    if (!FORCE) fail(`目标已存在且内容不同: ${dst}（--force 可覆盖，旧内容自动备份）`);
    backup(dst, actions);
  }
  if (!DRY) fs.cpSync(src, dst, { recursive: true });
  actions.push({ action: 'copy-dir', path: dst, status: DRY ? 'planned' : 'done' });
}

function writeFile(file, content, actions, label = 'write') {
  if (sameFile(file, file) && fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) {
    actions.push({ action: label, path: file, status: 'skipped-identical' });
    return;
  }
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== content) {
    if (!FORCE && label === 'overwrite') fail(`目标已存在且内容不同: ${file}（--force 可覆盖，旧内容自动备份）`);
    if (FORCE) backup(file, actions);
  }
  if (!DRY) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
  actions.push({ action: label, path: file, status: DRY ? 'planned' : 'done' });
}

/* ---------------- OpenCode ---------------- */

const OPENCODE_COMMAND = `---
description: 创意 → 分镜脚本 → 逐镜头生成（前端渲染 / 豆包文生·图生视频）→ 合并成片
---

# /video 创意短视频一键生产

用户创意：$ARGUMENTS

开始前必读并严格遵循 skill：\`.opencode/skills/video-pipeline/SKILL.md\`（工具、判断规则、storyboard 模板、豆包约束都在其中）。MCP 工具不可见时一律用 CLI 兜底：\`node D:\\ideaspace\\shiping\\pipeline\\cli.js ...\`。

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
`;

/** 生成物目录同步：与单一源不完全一致时整体镜像覆盖（目标是安装器产物，源已入库，无需人工确认） */
function syncDir(src, dst, actions) {
  if (sameDir(src, dst)) { actions.push({ action: 'sync-dir', path: dst, status: 'skipped-identical' }); return; }
  const existed = fs.existsSync(dst);
  if (!DRY) {
    if (existed) fs.rmSync(dst, { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
  }
  actions.push({ action: 'sync-dir', path: dst, status: DRY ? 'planned' : existed ? 'updated' : 'created' });
}

function doOpencode(actions) {
  syncDir(SKILL_SRC, path.join(PROJECT_ROOT, '.opencode', 'skills', 'video-pipeline'), actions);
  writeFile(path.join(PROJECT_ROOT, '.opencode', 'command', 'video.md'), OPENCODE_COMMAND, actions, 'write');

  // opencode.json：只添加缺失的 server 键，绝不覆盖用户已有配置
  const file = path.join(PROJECT_ROOT, 'opencode.json');
  let cfg = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`opencode.json 解析失败: ${e.message}（请手工修复后再跑）`); }
  }
  cfg.mcp = cfg.mcp || {};
  if (cfg.mcp['video-pipeline']) {
    actions.push({ action: 'merge-json', path: file, status: 'skipped-server-exists' });
  } else {
    cfg.mcp['video-pipeline'] = {
      type: 'local',
      command: ['node', path.join(PIPELINE_ROOT, 'mcp-server.js')],
      environment: { DOUBAO_VERBOSE: '1' },
      enabled: true,
    };
    if (!DRY) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    }
    actions.push({ action: 'merge-json', path: file, status: DRY ? 'planned' : 'done' });
  }
}

/* ---------------- DeepSeek ---------------- */

const AGENTS_BLOCK_START = '<!-- video-pipeline:start -->';
const AGENTS_BLOCK_END = '<!-- video-pipeline:end -->';

const AGENTS_BLOCK = `${AGENTS_BLOCK_START}
## 视频生产（video-pipeline）

用户提出做视频/宣传片/分镜脚本/AI 短片等需求时，按 \`.agents/skills/video-pipeline/SKILL.md\` 的完整工作流执行。
无 MCP 或工具不可见时一律走 CLI（JSON 输出）：\`node D:\\ideaspace\\shiping\\pipeline\\cli.js plan|run|compose|resume|status|frame|image|render-frontend ...\`。

要点：
- 先澄清并产出 storyboard.json（分镜+完整提示词），用 validate_storyboard / \`cli.js plan <file>\` 校验；缺图先问用户要，或用 generate_image 批量生成参考图（定妆照+各场景首帧）再图生视频（多参考图 first+ref 组合），不默认裸文生视频。
- 豆包镜头严格串行；超时/中断用 resume 恢复，**绝不重新生成**（会重复消耗额度）；镜头 >2 或用高消耗模型先向用户确认额度。
- 只读冒烟（不耗额度）：\`node pipeline/cli.js status video-work/jobs/20261209-213508-i2v-smoke\`。
- 所有产物/临时文件只在 D 盘项目内；Windows shell 命令行避免中文（中文提示词走 --prompt-file）。
${AGENTS_BLOCK_END}`;

function doDeepseek(actions) {
  const file = path.join(PROJECT_ROOT, 'AGENTS.md');
  let content = '';
  if (fs.existsSync(file)) content = fs.readFileSync(file, 'utf8');
  let next;
  const norm = (s) => String(s).replace(/\n*$/, '\n');
  if (content.includes(AGENTS_BLOCK_START) && content.includes(AGENTS_BLOCK_END)) {
    const re = new RegExp(`${AGENTS_BLOCK_START}[\\s\\S]*?${AGENTS_BLOCK_END}`);
    if (content.replace(re, '').trim() === '' ) {
      next = AGENTS_BLOCK + '\n'; // 整个文件就是本块
    } else {
      next = content.replace(re, AGENTS_BLOCK);
    }
    if (norm(next) === norm(content)) { actions.push({ action: 'merge-agents', path: file, status: 'skipped-identical' }); return; }
  } else if (content.trim() === '') {
    next = AGENTS_BLOCK + '\n';
  } else {
    next = content.replace(/\s*$/, '\n\n') + AGENTS_BLOCK + '\n';
  }
  if (!DRY) fs.writeFileSync(file, next, 'utf8');
  actions.push({ action: 'merge-agents', path: file, status: DRY ? 'planned' : (content ? 'updated' : 'created') });
}

/* ---------------- main ---------------- */

const MCP_SNIPPET = {
  note: 'DeepSeek harness 的 MCP 配置格式未经验证。若其支持标准 mcpServers JSON，将下面片段按其文档粘入配置；若支持 TOML（如 Codex 风格），见 toml 片段。server 与 cwd 无关，无需 cwd 字段。',
  json: { mcpServers: { 'video-pipeline': { command: 'node', args: [path.join(PIPELINE_ROOT, 'mcp-server.js')], env: { DOUBAO_VERBOSE: '1' } } } },
  toml: `[mcp_servers.video-pipeline]\ncommand = "node"\nargs = ["${path.join(PIPELINE_ROOT, 'mcp-server.js').replace(/\\/g, '\\\\')}"]\nenv = { DOUBAO_VERBOSE = "1" }`,
};

if (!targets.length || targets.some((t) => !['opencode', 'deepseek', 'all'].includes(t))) {
  fail('用法: node pipeline/scripts/install-agents.js <opencode|deepseek|all> [--dry-run] [--force] [--mcp-snippet]');
}
if (!fs.existsSync(path.join(SKILL_SRC, 'SKILL.md'))) {
  fail(`单一源缺失: ${SKILL_SRC}`);
}

const actions = [];
const ran = [];
if (targets.includes('opencode') || targets.includes('all')) { doOpencode(actions); ran.push('opencode'); }
if (targets.includes('deepseek') || targets.includes('all')) { doDeepseek(actions); ran.push('deepseek'); }

const result = {
  success: true,
  targets: ran,
  dryRun: DRY,
  skillSource: SKILL_SRC,
  actions,
};
if (SNIPPET) result.mcpSnippet = MCP_SNIPPET;
out(result);
