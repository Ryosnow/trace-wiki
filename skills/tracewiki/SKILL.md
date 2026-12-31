---
name: tracewiki
description: 当需要查询本地 TraceWiki 知识库或 agent 记忆（如"之前怎么决定的/有没有踩过坑/查一下 XX 的资料/项目交接"），或需要把决策、踩坑、playbook、文档沉淀进 TraceWiki 时使用。
---

# TraceWiki

TraceWiki 是本地双层 Wiki：`knowledge`（概念/指南/实体/综述）与 `memory`（决策/踩坑/playbook/交接）。通过 CLI 查询和沉淀，所有写入都必须走 proposal + 人工 review，不允许直接改 Wiki 文件。

## 何时使用

- 用户问"之前怎么决定的""有没有踩过坑""查一下 XX 的资料""上次做到哪了"等，先查 TraceWiki。
- 需要找项目 memory（decision / pitfall / playbook / session-handoff）用 `recall`。
- 需要查概念、指南、实体、综述用 `search --knowledge`。
- 用户要求记录决策/踩坑/交接，或导入文档到知识库时，用 `remember` / `ingest` 生成 proposal。

## 前置检查

先确认 CLI 可用：

```bash
tracewiki version
```

若 `tracewiki` 不在 PATH，改用安装时输出的绝对路径（`install-manifest.json` 中的 `cli` 字段，或 `install` 输出里的路径），例如 `node /abs/path/to/tracewiki <command>`。不确定 TraceWiki home 时，默认 `$TRACEWIKI_HOME` 或 `~/.tracewiki`；多实例用 `--root <dir>`。

## 命令速查

查询（只读）：

```bash
tracewiki search '<query>' [--knowledge|--memory|--layer knowledge|--memory] [--json]
tracewiki recall '<query>' [--json]          # 只搜 memory，绝不搜 knowledge
tracewiki context '<query>' --max-chars 2000 # 有界摘录，默认排除 hypothesis
tracewiki get <page-id> [--section S]        # 读取整页或某个章节
```

写入（只生成 proposal，等待人工批准）：

```bash
tracewiki remember '<text>' --type decision|pitfall|playbook|session-handoff --project <p>
tracewiki ingest <file> --type concept|guide|entity|synthesis
tracewiki review list|show <proposal-id>|diff <proposal-id>
# 仅当用户明确确认后才协助执行：
tracewiki review approve <proposal-id> --yes
tracewiki review apply <proposal-id> --approval <approval-id>
```

## 使用规则

1. **必须引用来源**：回答里给出 `path#line` 或结果中的 `citation`、`page_id`；没有结果就明确说没查到，不要编造。
2. **不可靠结论要提示**：`hypothesis`、`stale`、`disputed` 不能当定论，回答时要明确标注并提醒用户；`search` 默认已过滤 stale/disputed/deprecated，但仍可能返回带 `HYPOTHESIS_UNVERIFIED` 的 hypothesis。
3. **不要直接编辑 Wiki 文件，也不要绕开 review**：读优先、写走 proposal；`remember`/`ingest` 只负责创建 proposal，必须由人工 `review approve` + `apply`。
4. **节省上下文**：先用 `search`/`recall` 拿摘要（可加 `--limit`），确定目标后再用 `get`/`context` 取需要的章节，`--max-chars` 控制摘录大小。
5. 多项目场景：查询带上 `--project <p>`，写入 `remember` 时带上 `--project <p>`。
