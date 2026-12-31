# TraceWiki

TraceWiki 是一个本地、跨 coding agent 的双层 LLM Wiki：

- **knowledge**：显式导入或人工编写的长期参考知识（concept / guide / entity / synthesis）。
- **memory**：从 agent 工作 trace 与 `remember` 沉淀的项目工作记忆（decision / pitfall / playbook / session-handoff），带证据、TTL 与更低的默认可信度。

所有内容都是可 diff、可 grep 的纯 Markdown + YAML frontmatter；检索使用 `ripgrep`，状态与目录账本使用 Node 22 内置 `node:sqlite`，不依赖向量库、外部搜索服务或 npm 依赖。设计文档见 [`DESIGN.md`](DESIGN.md)，审查与 P0/P1 要求见 [`REVIEW-codex.md`](REVIEW-codex.md)，本 MVP 的实现取舍见 [`IMPLEMENTATION-NOTES.md`](IMPLEMENTATION-NOTES.md)。

## 快速开始

要求：

- Node.js **22.21+**（直接运行 `.ts`，无需构建/tsc；使用 `node:sqlite`、`node:test` 等内置模块）
- `rg`（ripgrep，已在 PATH 中）

无需 `npm install`。仓库入口：

```bash
./bin/tracewiki version
# 或
node src/cli/index.ts version
```

初始化一个 TraceWiki home（默认 `$TRACEWIKI_HOME` 或 `~/.tracewiki`，也可 `--root` 指向任意目录）：

```bash
./bin/tracewiki init --root ~/tracewiki
```

**推荐使用方式：CLI + skill（默认）**。安装 skill 到本机已使用的 coding agent（默认就不改任何 MCP 配置；需要 MCP 时再加 `--with-mcp`）：

```bash
./bin/tracewiki install --root ~/tracewiki
# 或指定 agent
./bin/tracewiki install --root ~/tracewiki --agents claude-code,codex,opencode
```

写入一条人工 memory，按默认 `review` 模式只生成 proposal，人工批准后应用：

```bash
./bin/tracewiki remember '选择 SQLite WAL；放弃共享全局锁，因为写压测未通过。' \
  --type decision --project tracewiki --root ~/tracewiki

./bin/tracewiki review list --root ~/tracewiki
./bin/tracewiki review show <proposal-id> --root ~/tracewiki
./bin/tracewiki review diff <proposal-id> --root ~/tracewiki
./bin/tracewiki review approve <proposal-id> --yes --root ~/tracewiki
./bin/tracewiki review apply <proposal-id> --approval <approval-id> --root ~/tracewiki
```

显式导入文档到 knowledge（默认 `claim_type=hypothesis`，仍需 review）：

```bash
./bin/tracewiki ingest ./notes.md --type guide --tag sqlite --root ~/tracewiki
```

查询：

```bash
./bin/tracewiki search 'SQLite 事务' --knowledge --root ~/tracewiki
./bin/tracewiki search '"database is locked"' --json --root ~/tracewiki
./bin/tracewiki recall 'WAL' --project tracewiki --root ~/tracewiki
./bin/tracewiki context 'SQLite BUSY' --memory --max-chars 6000 --root ~/tracewiki
./bin/tracewiki get decision:sqlite-wal --section 决定 --root ~/tracewiki
```

采集与后台整理：

```bash
# 从本地 JSONL 导入（或 capture collect 扫描配置路径）
./bin/tracewiki capture import /path/to/session.jsonl --agent opencode --root ~/tracewiki
./bin/tracewiki capture status --json --root ~/tracewiki

# 离线/测试：使用 scripted fake provider
TRACEWIKI_FAKE_PROVIDER=1 TRACEWIKI_FAKE_RESPONSE=@response.json \
  ./bin/tracewiki run --once --json --root ~/tracewiki

# 真实 provider 需要显式批准项目外发（默认 allowed_project_ids=[]）
./bin/tracewiki config set privacy.allowed_project_ids '["prj_xxx"]' --root ~/tracewiki
export OPENCODE_API_KEY=...
./bin/tracewiki run --once --json --root ~/tracewiki
```

## 命令清单

运行 `tracewiki help` 查看摘要。主要命令：

| 命令 | 作用 |
|---|---|
| `init [--mode review]` | 创建目录、`tracewiki.toml`、Wiki 结构、Git、install id |
| `install [--agents claude-code,codex,opencode] [--with-mcp] [--dry-run] [--client-home DIR]` | 默认幂等安装 `tracewiki` skill（写入各 agent skills 目录），并记录到 `install-manifest.json`；只有加 `--with-mcp` 才同时写 MCP 配置 |
| `uninstall [--agents ...] [--dry-run]` | 只移除仍与安装时 hash 一致的 skill/MCP 项；用户改过则报 `UNINSTALL_MODIFIED` 并保留 |
| `doctor [--json]` | 检查 Node/rg/配置/权限/state/journal/Git/adapter/budget/privacy |
| `status [--json]` | 采集、双层页数、review、stale/disputed、预算与最近运行状态 |
| `config show/set/edit` | 查看/修改 `tracewiki.toml`（`policy.mode` 等） |
| `search <query>` | 默认双层 grep；支持 `--knowledge`、`--memory`、`--layer`、`--type`、`--tag`、`--project`、`--any`、`--regex`、`--all`、`--include-stale/disputed/deprecated`、`--json` |
| `recall <query>` | 只查 memory 的别名；拒绝 `--knowledge` 或 `--layer knowledge` |
| `get <page-id> [--section S]` | 读取页面/章节、citation、page hash、warnings |
| `context <query>` | 显式生成有界多页摘录（默认排除 hypothesis；`--include-hypothesis` 打开） |
| `remember <text> --type decision\|pitfall\|playbook\|session-handoff` | 写 manual memory proposal（私有原始陈述存 `.tracewiki/manual/`） |
| `ingest <file...> --type concept\|guide\|entity\|synthesis [--title T] [--slug S]` | 导入 Markdown/文本到 knowledge proposal（私有副本存 `.tracewiki/documents/`）。ASCII 标题 slug 不变（`SQLite WAL` → `sqlite-wal`）；纯中文等无法得到 ASCII 词的标题用 `<类型>-<标题 sha256 前 8 位>`，避免撞成同一个 `<type>-item`。同一文档再次导入仍指向该页；同标题但内容不同时不覆盖，另建带内容 hash 后缀的页面 |
| `review list/show/diff/approve/apply/reject` | proposal 审核与应用；approval 绑定 revision/hash/base files、默认 15 分钟、单次使用 |
| `review defer <page-id> --until 30d --reason ...` | 只对唯一 `ttl_expired` 延期，最长 90 天 |
| `review resolve <page-id> --with <other>` | 显式解除双向冲突 |
| `capture status/import/replay/collect` | 查看采集、导入 JSONL、从 sealed manifest 重建 state、扫描配置路径 |
| `run --once [--json]` | 受预算的候选构建 → triage → memory proposal 流水线 |
| `daemon [--interval 15m]` | 前台循环（采集 + run）；不自动注册系统服务 |
| `pause` / `resume` | 暂停/恢复 LLM 与 Wiki 写入；采集与 grep 继续 |
| `mcp serve [--allow-source] [--projects a,b]` | 只读 MCP stdio server |
| `privacy scan [--json]` | 本机扫描 raw/events/blob/jobs/wiki 等，不打印秘密值 |
| `privacy erase <trace-id> [--rewrite-history]` | 敏感内容清除；共享 blob 也删除并标记受影响页面 |
| `trace erase <trace-id>` | 生命周期证据删除；共享 blob 有引用时保留 |
| `trace retention [--apply]` | 按 90 天保留期删除过期 trace、清理过期 rejected proposal |
| `source show <trace:...#evt_...>` | 读取本地脱敏后的 normalized evidence |
| `wiki lint [--fix]` / `wiki reindex` | schema/layer/冲突/supersede/TTL 检查与两层 index 重建 |
| `wiki retract/supersede/override/log` | 人工撤回/替代/override（版本化在 `wiki/governance/overrides/`）/查看日志 |
| `budget show` / `budget reconcile` | 查看独立预算账本、将未结算 reservation 按上界结算 |
| `report show <id>` | 查看 job/candidate 报告 |

退出码：`0` 成功；`2` 用法错误；`3` 配置错误；`4` 隐私/历史残留；`5` `WIKI_BUSY`；`6` 冲突/`BASE_CONTENT_CHANGED`/`EXTERNAL_EDIT_CONFLICT`；`7` 不存在；`8` 权限/越层/路径逃逸。无搜索结果为成功并返回空结果。

## 目录与架构

```
$TRACEWIKI_HOME/
├── tracewiki.toml
├── install-manifest.json
├── wiki/
│   ├── knowledge/{index.md,concepts,guides,entities,syntheses}/
│   ├── memory/{index.md,decisions,pitfalls,playbooks,session-handoffs}/
│   ├── governance/overrides/
│   └── log.md                       # append-only 单行 operation 日志
└── .tracewiki/                      # 私有 0700/0600，默认 gitignore
    ├── traces/{raw,events,manifests,blobs}/
    ├── documents/<sha256>/          # ingest 文档私有副本
    ├── manual/<operation_id>.json   # remember 原始陈述
    ├── approvals/<approval_id>.json
    ├── proposals/<proposal_id>.json
    ├── state/{state.sqlite,budget-ledger.jsonl,journal/<operation>/<rev>/}
    ├── jobs/<candidate_id>/<revision>/  # prompt/plan/diff/report/outcome
    ├── reports/
    ├── quarantine/
    ├── tombstones/
    └── locks/
```

源码结构：

- `src/config/`：最小 TOML 配置、默认值、install id
- `src/wiki/`：frontmatter、schema/路径、模板、生命周期、proposal/approval、事务 journal、lock、lint、corrections、override
- `src/search/`：查询语法、rg 执行、metadata/状态过滤、摘录与快照 hash、context/get
- `src/capture/`：脱敏、Claude Code / Codex / OpenCode JSONL adapter、sealed manifest、blob、游标、generation、replay
- `src/trace/`：manifest/event 读取、source show、保留期
- `src/distill/`：R1–R6 候选规则、预算 ledger、provider 适配（OpenAI 兼容 + fake）、runner、triage/validation/policy
- `src/scheduler/`：pause/resume/control/heartbeat
- `src/mcp/`：只读 MCP stdio server
- `src/integrations/`：Claude Code / Codex / OpenCode skill 与 MCP 配置安装/卸载（hash 校验、备份保护）
- `skills/tracewiki/SKILL.md`：给 agent 使用的 TraceWiki skill 说明（CLI 用法、引用与 review 规则）
- `src/privacy/`：扫描与擦除
- `src/cli/`：命令路由与输出

### 写入事务

所有 Wiki 修改经过受控 writer 锁（5 秒超时返回 `WIKI_BUSY`）与每 operation 独立 journal：

1. 采集完整 `before/after` 内容并 `fsync`，写入 `journal.json`（`prepared`）
2. 单文件临时写入 + `fsync` + rename 发布
3. 校验 after hash，写 `committed`（提交点）
4. 创建带 `TraceWiki-Operation: <operation_id>` trailer 的 Git commit
5. 在 SQLite 中 upsert operation/proposal 投影
6. 写 `finalized` 并释放锁

approval 绑定 proposal revision、proposal hash、全部 base file hash、操作与到期时间（默认 15 分钟），单次消费并保留审计。apply 前逐项校验 base file 当前 hash；未提交的人工编辑返回 `BASE_CONTENT_CHANGED`，不覆盖。启动恢复会重放 `prepared`（before/after 混合也可）、完成 `committed`、对未知 hash 隔离为 `EXTERNAL_EDIT_CONFLICT`，损坏副本报 `JOURNAL_CORRUPT`。同一逻辑 operation 在日志、Git trailer 与 state 中只完成一次。

SQLite 只存可重建运行态（游标、事件 JSON 缓存、候选、proposal 投影、override 投影、skip cache）；删除 `.tracewiki/state/state.sqlite` 后，Markdown、sealed manifest/events、proposal/outcome 文件、`wiki/governance/overrides/` 与独立 `budget-ledger.jsonl` 仍可恢复查询、去重、override 与预算。

### 检索与新鲜度

- `search` 默认扫描 knowledge + memory；先按 frontmatter 元数据/状态筛选文件，再对候选文件调用 `rg --json -i`；字面量 AND 最多 8 个 term，内部双引号是连续短语，`--any` 为 OR，`--regex` 为整段正则（2 秒超时）。
- 默认排除 deprecated、effective needs_review、stale、disputed；`--include-stale/--include-disputed/--include-deprecated` 显式放开并保留 warnings。
- 到期由查询时实时 `review_after` 判断，不依赖 daemon 或 lint；active hypothesis 在 search 中可见但带 `HYPOTHESIS_UNVERIFIED`，context 默认排除。
- 每个结果带 `path#Lx` citation、`page_sha256`、`excerpt_sha256`、`snapshot_id`、`wiki_revision`、claim/freshness/warnings/sources；扫描前后文件 hash 变化会重试一次，仍变化返回 `SNAPSHOT_CHANGED`。

## CLI + Skill（推荐默认）

TraceWiki 默认以 **CLI + skill** 方式接入 coding agent：agent 通过 skill 学会调用 `tracewiki` CLI，不需要把 MCP server 常驻在客户端里。`tracewiki install` 默认只安装 skill 文件，不改动任何 MCP 配置；需要 MCP 时显式传 `--with-mcp`。

```bash
# 默认：只安装 skill（幂等，支持 --dry-run 预览）
./bin/tracewiki install --root ~/tracewiki

# 同时安装只读 MCP server 配置（OpenCode 2 写 opencode.jsonc / 沿用已有 opencode.json；不写 enabled）
./bin/tracewiki install --root ~/tracewiki --with-mcp
```

skill 目标路径（`<clientHome>` 默认 `~`）：

- Claude Code：`~/.claude/skills/tracewiki/SKILL.md`
- Codex：`~/.codex/skills/tracewiki/SKILL.md`
- OpenCode：`~/.config/opencode/skills/tracewiki/SKILL.md`

`install-manifest.json` 的 `changes[]` 用 `kind: "skill" | "mcp"` 区分两类条目。skill 内容来自仓库的 [`skills/tracewiki/SKILL.md`](skills/tracewiki/SKILL.md)：

- **何时用**：查询本地 knowledge（概念/指南/实体/综述）或 memory（决策/踩坑/playbook/交接），如"之前怎么决定的/有没有踩过坑/查一下 XX 的资料"。
- **命令速查**：`search`（`--knowledge`/`--memory`/`--layer`/`--json`）、`recall`（只搜 memory）、`context --max-chars`、`get --section`、`remember`（decision/pitfall/playbook/session-handoff）、`ingest`（concept/guide/entity/synthesis）。
- **使用规则**：回答必须引用 `path#line` 或 citation；`hypothesis`/`stale`/`disputed` 不能当定论并要提示用户（search 默认过滤 stale/disputed/deprecated）；agent 不得直接编辑 wiki 文件或绕开 review，写入只生成 proposal、需人工 approve/apply；先 search/recall 拿摘要，再 get/context 取需要的部分以节省上下文；CLI 不在 PATH 时使用安装输出/`install-manifest.json` 中的绝对路径，或先 `tracewiki version` 确认。

覆盖与回滚保护：

- 若目标位置已有用户手写的同名 `SKILL.md`（内容不同），`install` 不会静默覆盖：返回 `SKILL_EXISTS_CONFLICT`（已安装后被用户改过则 `SKILL_MODIFIED`），保留原文件并在输出/错误中说明（原文件同时备份到 `.tracewiki/backups/install/`）。
- `uninstall` 对 skill 与 MCP 配置都按安装时 hash 校验，只删除未改动的条目；用户改过则报 `UNINSTALL_MODIFIED` 并保留。安装前已存在的同内容文件视为用户所有，卸载时不删除。

## MCP（可选）

MCP 是可选的接入方式；默认安装不会写 MCP 配置，使用 `install --with-mcp` 才会添加以下配置。

启动只读 stdio server：

```bash
./bin/tracewiki mcp serve --root /absolute/path/tracewiki
# 需要显式开启 source 时才加 --allow-source
```

Claude Code (`~/.claude.json`)：

```json
{
  "mcpServers": {
    "tracewiki": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/bin/tracewiki", "mcp", "serve", "--root", "/absolute/path/tracewiki"]
    }
  }
}
```

Codex (`~/.codex/config.toml`)：

```toml
[mcp_servers.tracewiki]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/bin/tracewiki", "mcp", "serve", "--root", "/absolute/path/tracewiki"]
```

OpenCode 2（已有 `~/.config/opencode/opencode.jsonc` 时写这个文件，否则沿用已有的 `opencode.json`，都没有则创建 `opencode.jsonc`。`mcp.servers` 为 `type: local` + command 数组；不写 `enabled`，禁用用 `disabled: true`）：

```json
{
  "mcp": {
    "servers": {
      "tracewiki": {
        "type": "local",
        "command": ["/absolute/path/to/node", "/absolute/path/to/bin/tracewiki", "mcp", "serve", "--root", "/absolute/path/tracewiki"]
      }
    }
  }
}
```

`tracewiki install --client-home <dir>` 可重定位客户端配置根，便于测试或隔离环境。MCP 默认暴露 5 个只读工具：`wiki_search`、`wiki_recall`、`wiki_get`、`wiki_context`、`wiki_status`；`wiki_source` 默认关闭，只有 `--allow-source` 才列出并返回已脱敏 normalized event；不暴露 raw/remember/apply/review/写文件/shell。`--projects a,b` 可作为该 server 实例的项目白名单（非权限密码，隔离项目应使用独立 `--root` 与服务）。

## 隐私与安全

- `.tracewiki/` 目录 0700、文件 0600；默认 `.gitignore` 排除 `.tracewiki/`；raw trace 只保存在本地私有域。
- 采集顺序固定：本地规则脱敏（私钥/Bearer/JWT/API key/连接串密码/cookie/`.env` 风格赋值/邮箱/手机号/可配置 denylist）→ 完整脱敏内容写 blob（>64 KiB 外置，仅保留首尾 8 KiB preview）→ normalized event。`raw_mode=original|redacted|off`。
- 后台模型只看到显式字段投影（候选、允许 kind 的脱敏事件、短 Wiki 查重片段），发送前再次本地扫描/脱敏；system prompt 声明 trace/wiki 是不可信数据。默认 `allowed_project_ids=[]`，未批准项目不会发起云端调用；`models.offline_only=true` 要求同时 `allow_cloud=false` 与非空本地模型，否则拒绝。
- 后台 trace writer 只能生成 `layer=memory`、`source_type=trace` 的 proposal；模型输出 `knowledge`/非法类型/路径直接 `LAYER_VIOLATION`/`PATH_ESCAPE` 隔离。模型不能写 `verified_by`/`requires_review`/`eligible_auto`；MVP 中所有 proposal 仍强制 review。
- `privacy erase` 与 `trace erase` 区分：前者删除共享 blob、清页面/派生材料并检查 Git 历史残留（默认非零 `HISTORY_RESIDUAL`，`--rewrite-history` 才本地重写）；后者仅删除未被其它 trace 引用的共享 blob。两者都把相关页面标为 `needs_review` + `source_erased` 并写最小 tombstone（不记录秘密值）。
- `privacy scan` 只输出位置/规则/严重度/hash，不输出秘密值。注意：MCP 只读不代表不外发——客户端背后的远端模型仍会收到工具返回结果。

## 测试

所有测试离线运行（不联网，provider 使用 fake/scripted）：

```bash
node --test tests/          # 通过 tests/index.js 在 Node 22 兼容目录参数
# 或并行更快：
node --test tests/*.test.ts
npm test
```

当前共 67 个测试，覆盖 frontmatter/schema、中文标题 slug、分层与过期过滤、search/recall/get/context、review apply/reject/approval 绑定、journal 各 failpoint 崩溃恢复与外部编辑冲突、生命周期迁移、三家 JSONL adapter/脱敏/blob/截断/增量/状态重建、candidate R1–R6、triage 预算/重试/隔离、MCP 协议、privacy scan/erase 与共享 blob、路径逃逸/越层/假 approval、skill 默认安装/三客户端路径与内容/幂等/卸载保留用户改动/同名手写文件冲突保护、`--with-mcp` 配置安装以及 uninstall 幂等与用户改动保护（含 OpenCode 2 的 jsonc 配置）等。

## 当前实现状态与 MVP 边界

已实现（可运行、有测试）：

- M0：配置/目录、两层 frontmatter/schema、单写锁、journal（prepared → committed → finalized）、base hash 冲突、failpoint 崩溃恢复、approval 绑定与单次消费、Git trailer + log 去重、独立预算账本、state 可重建。
- M1：`ingest`、`remember`、`review list/show/diff/approve/apply/reject`（另有 defer/resolve）、`search`/`recall`/`get`/`context`、双层 index、`lint`（含 `--fix` TTL 迁移）、`reindex`、状态机/冲突/supersede/override/retract。
- M2：OpenCode/Claude Code/Codex 本地 JSONL adapter（常见事件形状）、容错半行/截断/重复、增量游标、source generation、sealed manifest、blob 外置、脱敏、权限、`capture replay` 重建 state。
- M3：R1–R6 确定性候选、无候选零 LLM 调用、批量 triage/writer、OpenAI 兼容 provider（默认 `opencode-go/deepseek-v4.1-flash`）+ fake/scripted provider、预算 reservation/settlement 与硬上限、skip cache、repair/retry、quarantine、pause/resume、proposal 生成（默认 review）。
- M4：CLI + skill 默认安装（三客户端 skill 路径、幂等、冲突保护、hash 校验卸载）、可选只读 MCP stdio server（6 工具，source 默认关闭，`--with-mcp` 安装）、`doctor`/`status`、`privacy scan/erase`、`trace erase/retention`、`source show`、`budget show/reconcile`、`report show`、`wiki log`。

明确未实现/限制（详见 `IMPLEMENTATION-NOTES.md`）：`guarded-auto`/`auto` 自动应用、自动 merge、`wiki promote`、`review accept/reverify`、持久系统服务安装（launchd/systemd）、runtime 固定版本复制、完整真实客户端版本矩阵与全部边界格式、OCR/PDF/DOCX、语义 sidecar 等。
