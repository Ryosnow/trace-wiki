# TraceWiki MVP 实现说明

本文件记录相对 `DESIGN.md`（Draft v0.4）与 `REVIEW-codex.md` 的实现取舍、未完成项和已知限制。`DESIGN.md` 与 `REVIEW-codex.md` 未修改。

## Round 1 评审修复（REVIEW-round1.md）

已修复并补充回归测试：

1. **MCP 项目隔离**：`allowedProjects` 与 `privacy.denylist_workspaces` 通过共享的 `isProjectAllowed` 下沉到 `searchWiki`/`buildContext` 候选过滤阶段（在 rg 与 text 截断之前），并校验 `wiki_get` 与 `wiki_source`（按页面/事件的 `project`/`project_id` 或 `project_alias`）；被排除项目正文不会出现在 `results`、`text` 或错误响应中。
2. **事务 base hash 锁内校验**：`CommitRequest.expectedBaseFiles` 在 `commitFileSet` 获取 writer 锁、完成 `recoverAllLocked` 之后、写 journal/发布之前重新比对 `existed/sha256`；不一致抛 `BASE_CONTENT_CHANGED` 且不写盘。`applyProposal` 传入 `proposal.base_files`。
3. **repair 预算结算**：主调用与 repair 复用同一 usage 推导（`total_tokens ?? input+output`，缺字段按 reservation 上界）；`settleBudget` 将 input/output/total/cost 限制在 reservation 上界内；同一 reservation 二次结算追加 `type=correction` 行，历史 `settlement` 行保留，投影取最新结算/更正行。
4. **cloud egress 候选隔离**：未批准项目候选改为 `continue`，仅当 `allowed_project_ids` 为空时提前结束整批，后续已批准项目候选仍会被处理。
5. **共享读锁接入**：`search`/`get`/`context`（含 MCP 工具路径）全程持协作式 reader marker；writer 写锁文件后等待活跃 reader 排空（带 5 秒超时，超时返回 `WIKI_BUSY` 并释放锁），同时清理死 pid reader 标记；修复了 reader 回调异常被吞掉的问题；无 pending journal 且无 stale writer lock 时 `recoverJournals` 走无锁快路径，stale writer lock 在读取前回收。
6. **apply 回填审批 attribution**：apply 时按已校验 approval 将目标页 frontmatter 的 `approved_by=approval.actor`、`approval_id=approval.approval_id` 确定性写入实际发布内容（proposal 哈希/approval 绑定保持不变，journal after 副本包含回填结果）；schema 校验两者必须同时为 null 或同时非 null。
7. **Git 提交范围与失败处理**：`git commit` 追加 pathspec `-- <transaction paths>`，只提交本次事务文件，不吞并无关暂存改动；Git 失败时 journal 保持 `committed` 并记录 `git_error`，`doctor` 以 `GIT_COMMIT_FAILED` 非零告警，修复后恢复流程重试并 finalize。
8. **TTL defer 收紧**：仅当页面当前 `review_after` 确实过期且 `review_reasons` 非空且只含 `ttl_expired` 时才允许 defer，不能再把无原因的 `needs_review` 页面拉回 `active`。

## Round 2 评审修复（Cursor Round 2 P2）

已修复并补充回归测试：

1. **apply 时同步 log after_sha256**：`applyProposal` 在回填 `approved_by`/`approval_id` 后重算目标页最终内容 hash，并在同一事务的 `wiki/log.md` 待发布内容中替换对应 operation 行的 `after_sha256`，使落盘 log 行与实际目标页 sha256 前 12 位一致。
2. **人工纠错写路径 base 校验**：`deferReview`/`retractPage`/`supersedePage`/`resolveConflict`/`setOverride` 在读取页面、log、分层 index（及 override 路径）时记录 `existed/sha256` 作为 `expectedBaseFiles` 传入 `commitFileSet`；writer 锁内重新校验，外部修改导致 `BASE_CONTENT_CHANGED` 时直接抛错且不发布页面、index、log 或 override 文件。
3. **repair 解析失败不重复结算**：repair 调用仅在 `provider.call` 本身失败时按 `null`（预留上界）结算；`parseModelOutput` 移出 provider 调用的 try/catch，解析失败保留已按真实 usage 写入的 settlement，不再追加第二条上界 `correction`。

## 已落实的关键不变量

- **逻辑身份与幂等**：`candidate_id` 使用 `UUIDv5(install_id, trace:anchor:rule)`；`operation_id` 对 trace 候选由 `UUIDv5(install_id, candidate_id:revision:action:target)` 生成，人工操作为首次排队随机 ID；`proposal_revision` 与 `proposal_sha256` 独立记录在 proposal 文件与 SQLite 投影中。
- **单写锁 + journal**：`acquireWriterLock` 使用 `O_EXCL` 锁文件，5 秒超时返回 `WIKI_BUSY`，可回收死 pid 锁，并在创建锁文件后等待协作式 reader marker 排空（超时同样返回 `WIKI_BUSY`）。提交顺序为 prepared 内容副本/fsync → 原子 rename 发布 → after hash 校验 → committed → Git commit（`TraceWiki-Operation` trailer，限定 pathspec）→ SQLite upsert → finalized；Git 失败保持 committed 并由 `doctor` 报告 `GIT_COMMIT_FAILED`。支持 `TRACEWIKI_FAILPOINT=after_prepared|mid_publish|after_committed|after_git|before_finalize` 的真实 SIGKILL 测试。
- **恢复**：prepared 若全部为 before、混合 before/after 均重放 after；任一文件为未知 hash 时隔离并返回 `EXTERNAL_EDIT_CONFLICT`，不覆盖人工内容；after 副本缺失/hash 不符报 `JOURNAL_CORRUPT`；committed 只做 Git/SQLite 对账与 finalize，并按 operation trailer 去重；恢复会同步更新私有 proposal/approval 文件，使 approval 保持单次语义。
- **base hash 与人工编辑**：proposal 记录目标页、冲突对端（预留字段）、分层 index、log 的 `existed/sha256/mode`；人工纠错/override 写路径也在读取时记录页面、log、index（及 override 文件）base 并传入 `expectedBaseFiles`。`commitFileSet` 在 writer 锁内、恢复之后、写盘之前重新比对，冲突返回 `BASE_CONTENT_CHANGED`；proposal 路径保留 pending proposal，人工路径直接失败且不写主 Wiki。
- **可重建边界**：Markdown 是正文权威；`.tracewiki/promises` 与 private store 保存 proposal/outcome/manual/doc 记录；sealed manifest + events/raw 副本用于重建 SQLite 事件、source 游标与去重；`wiki/governance/overrides/*.json` 随 Wiki 版本化；`budget-ledger.jsonl` 是预算权威。删除 `state.sqlite` 后搜索、override、预算与 distill 幂等（outcome 文件）仍工作（测试覆盖）。
- **分层写入边界**：`source_type=doc` 只能直接进 knowledge；trace writer 只能生成 `layer=memory, source_type=trace` 的 proposal；knowledge 的 `source_type=trace` 需 `promoted_from`；模型输出 `target_layer=knowledge` 或非 memory 类型直接 `LAYER_VIOLATION` 隔离。`remember`/`ingest` 同样拒绝越层类型。
- **P0 事实与批准边界**：MVP 中 trace distill 的自动生成结论统一降为 `hypothesis`（decision 页仍为 `decision`），不自动生成窄范围 `fact`，全部 proposal 强制 `requires_review=true, eligible_auto=false`；模型输出中的 `verified_by/approved_by/requires_review/claim_type=fact` 被忽略/覆盖。approval 只由本地 CLI 生成，绑定 operation/proposal revision/proposal hash/base files/action/uid/过期时间/单次 nonce；修改任何绑定字段或 base 都拒绝。
- **隐私**：原始 trace 默认 0600/0700 私有；归一化前对完整内容脱敏，再对完整脱敏内容外置 blob 与截取 preview；模型发送前再做字段投影与本地扫描/脱敏。MCP 的 `wiki_source` 默认关闭且只返回 normalized 脱敏内容。`privacy erase` 删除共享 blob 并标记受影响 trace 的页面，`trace erase` 保留仍被引用的共享 blob。

## 相对设计的取舍与小矛盾

1. **slug 词数**：设计 §5.4 要求 2–8 个 ASCII 小写词，但 §5.3 示例包含 `entity:sqlite`（单词）。实现放宽为 1–8 个 kebab-case 词（最长 80），以兼容示例页 ID。含 ASCII 词的标题行为不变（`SQLite WAL` / `选择 SQLite WAL 与 锁` → `sqlite-wal`；单个 ASCII 词补 `-note`）。去掉非 ASCII 后没有 `[a-z0-9]` 词时（典型是中文标题），slug 为 `<fallbackPrefix>-<sha256(原文) 前 8 位>`，仍匹配 `^[a-z0-9]+(?:-[a-z0-9]+){0,7}$`，避免全部落成 `<type>-item`。`ingest` 的自动 slug 若已被**另一篇**文档占用，则追加该文档 sha256 前 6 位另建页面，不覆盖；同一内容 hash 再次导入仍用原页面。显式 `--slug` 继续按该 id 更新。
2. **无 project 的 manual memory**：memory 默认 project scope，但 `remember` 未提供 `--project/--project-id` 时没有稳定 `project_id`；实现选择 `scope=global`、`project_id=null`，避免伪造项目身份；提供 project 时解析已有 alias 的 project_id 或由 `prj_`+hash(alias) 派生。
3. **`policy.mode` 非 review 值**：允许通过 `config set policy.mode guarded-auto|auto` 写入并显示，但 MVP 执行器仍按 review 处理（所有 proposal 需人工 approval），不会静默自动应用；后续实现时可直接接入现有 policy evaluation。
4. **proposal 冲突后的重生成**：base hash 冲突时保留 pending proposal 并返回 `BASE_CONTENT_CHANGED`；MVP 未实现自动 `proposal_revision+1` 重新查重/生成，需要人工修改/拒绝或重新触发本次操作。
5. **proposal 存储**：设计文档只列 `.tracewiki/state/state.sqlite` 与 jobs；为让 state 可删除重建，proposal 完整 JSON 持久化到 `.tracewiki/proposals/<proposal_id>.json`，SQLite 仅存投影；job artifacts 放 `.tracewiki/jobs/<candidate_id>/<revision>/`（而非随机 job_id 目录），内含 `prompt.json`、`plan.json`、`proposal.diff`、`report.md`、`outcome.json`，outcome 文件用于状态丢失后的蒸馏幂等。
6. **trace distill 的 fact**：设计允许满足 E2/E3 的窄观察自动/人工成为 fact；MVP 为降低投毒与误判风险统一生成 hypothesis（决策页为 decision）并由人工 review，窄事实自动验证留待后续。
7. **candidate`merge`**：policy 接受 `merge` 并生成需要 review 的 proposal（作用在同目标 memory 页上，按 update 语义应用），未实现跨多页自动合并内容。
8. **review defer 语义**：仅当前确实 TTL 到期且 `review_reasons` 非空、只含 `ttl_expired` 时允许延期；延期清除该 reason，若状态为 `needs_review` 且无其它 reason 则恢复 `active`，保留 `last_deferral` 审计。
9. **`recall` 与 deprecated stub**：`recall` 只搜 memory 且默认排除 deprecated；`--include-deprecated` 可显式看历史 stub，不把 knowledge 混入 recall。promoted/merged stub 的短跳转例外未实现（晋升本身未实现）。
10. **状态机**：实现了 `evaluateFreshness` 的实时派生（deprecated 优先、needs_review 由 status/reasons/到期并集、disputed 由 conflict_with 派生），`wiki lint --fix` 仅做 deterministic 的 `active` 到期→`needs_review`+`ttl_expired`（每个 page 一个 operation，不重复 reason）。`reverify`/`accept` 未做 CLI。

## 各模块未完成项与已知限制

### M0 配置/事务/生命周期
- 配置文件为最小 TOML 子集（表、字符串/数字/布尔/数组），不支持多行数组、内联表、日期类型；写回会重排为标准格式并按默认值输出全部配置项。
- 锁为协作式文件锁：普通编辑器不参与锁，只能在 hash 检查/恢复时发现未知改动；设计已声明的这一边界仍然存在。
- reader/writer 锁均为协作式文件锁/marker（非 OS flock），只约束 TraceWiki 自身读写路径；writer 已等待 reader 排空并带超时，但未实现跨主机或非协作进程互斥。
- journal finalized 后保留 before/after 内容不自动清理；保留期清理未覆盖 journal/proposal/jobs/docs/manual 的 90 天自动删除（仅 `trace retention` 处理 trace 与 rejected proposal）。
- Git 历史重写使用 `git filter-branch --tree-filter` + reflog/gc，未检查远端分支；已有 clone/远端/备份/编辑器 swap 的残留需用户自行处理（命令会检测当前本地 Git 历史中的 `-S` 命中并返回 `HISTORY_RESIDUAL`）。
- 未实现 `wiki promote`、`wiki rollback`、`review accept/reverify/retract`（retract/supersede 由 `wiki retract/supersede` 提供）；override 只能新增，不能经 review 流程 supersede/解除。

### M1 写入/检索
- `ingest` 仅支持 Markdown/纯文本（≤10 MiB），不解析 PDF/DOCX/PPTX；文档 body 超过 20000 字符会被截断写入页面正文（私有文档副本保留完整内容），需人工 review 补全。
- `remember` 默认 type 为 `pitfall`；重复标题自动加内容 hash 后缀，不自动 merge/update 同义页。
- `search` 把过滤后的候选文件路径直接传给 `rg`（候选很多时可能触及命令行参数长度上限）；未实现 10k 页性能 fixture 压测。
- `rg` 的 regex 模式在实现中统一加 `-i`（不区分大小写），与字面量保持一致；`--regex` 2 秒超时通过 `spawnSync` 实现。
- search 输出中 `wiki_revision` 取当前 HEAD 短 hash；apply 事务过程中受控 reader 依赖协作锁；非协作编辑器的 hash 变化会重试一次后返回 `SNAPSHOT_CHANGED`。
- `wiki lint` 只做 schema/路径/重复 id/alias、冲突对称性、supersede 自指/缺失/循环、TTL 到期、缺失 trace 源、override JSON 完整性；未实现跨层重复检测、长期未验证 hypothesis 降级统计和自动 `source_erased` 证据失效（该迁移由 erase 触发）。

### M2 采集
- 三个 adapter 支持的是本仓库 fixture 覆盖的常见本地 JSONL 形状，不代表所有真实客户端版本/字段；未附 `integrations/release-manifest.json` 精确客户端版本矩阵，真实生产使用前需按 `doctor` 的 `ADAPTER_SOURCE_MISSING` 提示核对原生格式。
- Claude Code/Codex/OpenCode 的 adapter 处理常见 message/tool/file/usage/session 标记；reasoning 类型不进入 events（raw_mode=original 仅在 raw 保留）；未知类型只生成仅含类型名的 marker。
- 单个超过 4 MiB 且没有换行的超长行会一直等待/无法推进（返回 noop，不产生 gap 记录）；未实现按保留期压缩旧分片。
- 原始 raw 分片内容由完整行文本以 `\n` 重写，行尾为 CRLF 的文件在 raw 中会规范为 LF（events/游标按原始字节 offset 推进）。
- 磁盘超过 `max_trace_bytes` 时只记录配置/健康检查，不自动触发删除最旧 trace 与暂停采集。
- `capture status`/`replay` 会重建 SQLite 事件缓存（插入已存在 event 时幂等 IGNORE）；大量 manifest 下每次全量扫描重建可能较慢，未做增量索引。
- 没有实现前台 plugin/hook 通知队列（只有 JSONL tailer/import），因此不存在 25ms 前台阻塞问题，但也没有实时通知。

### M3 蒸馏与预算
- Provider 默认 `opencode` + `opencode-go/deepseek-v4.1-flash`，OpenAI 兼容端点默认 `https://opencode.ai/zen/go/v1` 可用 `TRACEWIKI_PROVIDER_ENDPOINT` / `models.endpoint` 覆盖；API key 从 `OPENCODE_API_KEY`/`TRACEWIKI_API_KEY` 读取。未实现模型价格表，`budget.cost_hard_limit=true` 时因无价格上界按 fail-closed 返回 `COST_PRICE_UNKNOWN`（符合设计对未知价格的要求）。
- 预算 ledger 实现 reservation/settlement 追加与日/月/run 硬上限；请求前以 prompt 长度因子（默认 2 字符/token）估上界，输出上限用 `models.max_output_tokens`；失败/未知 usage 按预留结算；结算限制在 reservation 上界内，重复结算追加绝对值的 `correction` 行保留历史；未实现 provider 实际 usage 自动对账与跨窗口冻结的高级处理（未结算 reservation 在下次 run 开头按预留上界结算）。
- 重试：provider 可重试错误默认延迟 1s/5s（`TRACEWIKI_RETRY_DELAYS_MS` 可覆盖），最多 3 次尝试；JSON 解析失败允许 1 次 repair；repair 与重试都共用 run/day/month 预算和 `max_llm_calls_per_run`。未做 1m/5m/15m 的持久退避调度（失败 outcome 记录 `retry_after` 6h，但 daemon 未按精确退避队列恢复）。
- 候选规则：实现 R1–R6 的确定性版本，R4 按归一化错误指纹跨独立 trace（排除 wiki-influenced）计数；R5/R6 为简化窗口；低价值/已覆盖 skip 缓存实现 7 天/30 天与相关页 hash 失效（候选 fingerprint 含相关页 sha256），但 `rejected` proposal 的 skip 也按 30 天；review queue 上限只阻止非 user-pin 候选且记录 `REVIEW_QUEUE_LIMIT`，未做同目标 proposal 聚合。
- `run --once` 不持有整个 LLM 调用期间的 writer 锁（避免长时间阻塞用户 apply）；在生成 proposal/应用事务时获取锁。并发两个 run 可能重复调用模型，仅在创建 proposal 后由 outcome 去重；后续应加 daemon 单实例锁。
- `merge` 未实现真正多页合并；`session-handoff` 的 7 天 TTL 由创建页时按类型决定；`max_pages` 未阻止新增（只存在于配置）。
- 模型维护的 prompt 只做规则脱敏，未接入可选云端脱敏 agent 的二次 PII 补扫。

### M4 MCP / 安装 / 隐私
- MCP 使用 newline-delimited JSON-RPC（MCP stdio 标准格式），支持 initialize/ping/tools/list/tools/call；未实现 resources/prompts/采样等其它 MCP 能力，也未做协议版本协商拒绝。
- MCP `wiki_source` 默认关闭；开启后返回 normalized event 文本（已脱敏），不读取 blob 全文（只给 preview），不返回 raw。`--projects` 白名单与 `privacy.denylist_workspaces` 在 search/recall/context 候选过滤阶段和 get/source 响应前统一校验，`wiki_status` 仍返回全局计数元数据（不含页面正文）。
- `install` 默认是 **CLI + skill** 接入：把仓库 `skills/tracewiki/SKILL.md` 幂等安装到 `~/.claude/skills/tracewiki/SKILL.md`、`~/.codex/skills/tracewiki/SKILL.md`、`~/.config/opencode/skills/tracewiki/SKILL.md`，不改任何 MCP 配置；`install-manifest.json` 用 `changes[].kind = "skill" | "mcp"` 记录条目（含备份到 `.tracewiki/backups/install/`），并记录 `skill_source` / `with_mcp`。
- 只有显式 `install --with-mcp` 才额外写三个客户端的 MCP 配置：Claude Code `~/.claude.json`、Codex `~/.codex/config.toml`、OpenCode 2（存在 `~/.config/opencode/opencode.jsonc` 时用它，否则用已存在的 `opencode.json`，都没有则创建 `opencode.jsonc`；install 与 uninstall 使用同一路径）。OpenCode server 条目是 `{ type: "local", command: [node, cli, "mcp", "serve", "--root", absRoot] }`，不写 `enabled`（OpenCode 2 用 `disabled: true` 表示禁用；重复安装会把旧的 `{ enabled: true }` 覆盖成该格式）。TOML/JSONC 写入会保留无关字段（如 `$schema`、`provider`），但 JSONC 注释在重写时会丢失（解析前会剥离注释）。
- skill 安装不会静默覆盖已有同名文件：若目标位置已有内容不同的手写/修改过的 `SKILL.md`，`install` 返回 `SKILL_EXISTS_CONFLICT` 或 `SKILL_MODIFIED`（并备份原文件到 `.tracewiki/backups/install/`），保留原文件不覆盖；已由 manifest 管理且未被用户改动的 skill 才允许按新版本更新。
- `uninstall` 对 skill 与 MCP 项都只移除 hash 未变化的条目，发现用户改动返回 `UNINSTALL_MODIFIED` 并保留；安装前已存在的同内容 skill 视为用户所有（卸载时保留），不会恢复旧备份覆盖后续人工修改。未实现固定版本 runtime 复制、除 skill 外的 plugin 安装、launchd/systemd 用户服务，`daemon` 需前台手动运行。
- `privacy scan` 为规则扫描（正则），可能对包含邮箱/手机号/密钥字样的正常文档产生告警；不会解密可选 age 加密（age 加密本身未实现）。
- `privacy erase` 决定「当前 tree 是否已清除」依据本地 Git `log -S` 与文件扫描；`--rewrite-history` 依赖 `git filter-branch` 且只替换文本文件；不能控制 clone/fork/远端/备份/OS 快照。
- `trace retention` 仅按 manifest `sealed_at` 删除过期 trace 与 rejected proposal；未自动清理 docs/manual/jobs/reports 的 90 天定时任务，也未实现 `REJECTED proposal` 保留期之外的全部派生材料清单。
- `report show` 只按 `.tracewiki/reports/` 文件名匹配；无完整 `report` 列表/聚合命令。
- `budget reset`、`semantic`、`promote`、`trace import`（外部 JSONL importer 之外）未实现；`evidence show` 作为 `source show` 的别名可用。

### Round 1 之后仍保留的限制
- MCP `wiki_status` 不按项目过滤计数/聚合（无正文泄漏，但能看到其他项目页面数量）。
- Git 失败 journal 保持 `committed` 需运行 `doctor`（或其他写路径/recover）重试后才会 `finalized`；失败期间 proposal/approval 私有状态可能已标记 applied/consumed，SQLite 对账延迟到重试成功。
- `approved_by`/`approval_id` 仅在 apply 时注入实际发布内容，proposal 文件自身的 `files[].after` 仍保持批准时哈希内容（用于 approval 绑定校验），因此 `review show/diff` 不显示回填的两个字段；实际落盘的 `wiki/log.md` 对应行 `after_sha256` 已在同一 apply 事务内同步为最终页面 hash。
- 读锁仅作用于 wiki 页面读取；SQLite/trace source 读取不参与该文件锁。

## 后续计划

1. 按真实客户端版本冻结 adapter fixtures 与 `integrations/release-manifest.json`，补充流式更新/子 agent/恢复/rotate 测试。
2. 实现 proposal 冲突后的自动 re-grep/revision、review accept/reverify、merge 与人工晋升 → knowledge 的单页 review 流程。
3. 接入持久单实例 daemon 锁、系统服务安装（launchd/systemd --user）、runtime 固定版本目录与真实 provider 价格表/对账。
4. 补齐 retention 对 docs/manual/jobs/journal 的清理与 `max_trace_bytes` 压力策略；实现 `guarded-auto` 前跑投毒与自动质量评测。
5. 增加 10k 页性能数据集与 metadata catalog 加速；评估 FTS5 trigram 作为可重建加速层（保持 Markdown 为权威）。
