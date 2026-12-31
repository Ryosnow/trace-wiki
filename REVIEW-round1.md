# Round 1 验收评审（Cursor + Grok，针对 commit 16c5be9）

两份独立评审结论均为 `VERDICT: FAIL`：主干闭环可用、`npm test` 47/47 通过，但存在可复现的边界缺陷。合并去重后的问题清单：

## P0（阻断）
1. **MCP 项目白名单/denylist 对正文失效**（`src/mcp/server.ts:109-130,176-209`、`src/search/search.ts:413-421`）
   - `wiki_get` 忽略 `--projects` 白名单；`wiki_context` 只过滤 `results` 未重拼 `text`（被排除项目的正文仍随 text 返回）；`wiki_source` 未校验项目/denylist。
   - 修复：把 allowedProjects/denylist 下沉到 searchWiki/buildContext 的前置过滤（拼 text 与截断前）；get/source 也要校验；补测试（search/recall/get/context/source 在 `--projects` 与 denylist 下均不泄漏正文）。
2. **事务 base hash 校验在锁外（TOCTOU）**（`src/wiki/proposal.ts:574`、`src/wiki/transaction.ts:412-512`）
   - `applyProposal` 在拿 writer 锁前 `checkBaseFiles`；`commitFileSet` 加锁并 recover 后不再比对 `proposal.base_files`，会覆盖人工编辑/并发写入。
   - 修复：CommitRequest 带 expectedBaseFiles，在锁内、recoverAllLocked 之后、写盘前比对 hash，不一致抛 `BASE_CONTENT_CHANGED`；补并发/锁内变更测试。

## P1（重要）
3. **repair 预算结算少记 token / 可能超预留**（`src/distill/runner.ts:618-623`、`src/distill/budget.ts:70-80,234-262`）
   - repair usage 缺 `total_tokens` 时按 0 结算；应复用主调用逻辑（`total_tokens ?? input+output`）；结算不应超过 reservation 上界；同 reservation 二次结算追加 correction 而非覆盖。
4. **cloud egress 项目未授权时 `break` 中断整批候选**（`src/distill/runner.ts:530-536`）
   - 首个候选项目未批准会导致后续已批准项目的候选全被饿死；改为 `continue`（仅 allowed 为空时可早退）。
5. **reader 锁未接入 / writer 不排空 reader**（`src/util/lock.ts:28-75,86-116`、`src/search/search.ts:353`）
   - `withReadLock` 没有调用点；search/get/context/MCP 应持共享锁；writer 获取锁时应等待/拒绝未完成的 reader（带超时），避免读出新旧混合快照。

## P2（建议）
6. **apply 后页面 frontmatter 的 `approved_by`/`approval_id` 仍为 null**（`src/wiki/proposal.ts:244-245,583-606`）：按设计明确语义并在 apply 时正确回填或文档说明。
7. **Git 提交范围过大且失败仍 finalize**（`src/wiki/transaction.ts:169-179`）：`git commit` 应限定 pathspec（`-- <paths>`），Git 失败保持 `committed` 并让 doctor 非零告警。
8. **TTL defer 条件过宽**（`src/wiki/corrections.ts:56-79`）：只有当前确实 ttl_expired 且 reasons 仅含 `ttl_expired` 时才允许 defer，不能在 reasons 为空时把 needs_review 拉回 active。

## 备注
- Cursor 在只读沙箱里跑 `npm test` 报 6 个失败，原因是沙箱禁止创建 `.git/hooks/`（transaction/privacy 的 Git 测试）；本机非沙箱 `npm test` 为 47/47 通过，不是代码缺陷。
