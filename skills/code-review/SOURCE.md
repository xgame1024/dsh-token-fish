# 来源与改编记录

上游：[anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) → `plugins/code-review/commands/code-review.md`（插件版本 1.0.1）。

- 版权：Copyright Anthropic, PBC；命令作者 Boris Cherny。
- 许可：Apache License 2.0，全文见同目录 `LICENSE`。
- 正文：除下表所列替换与删除命令自身的 YAML frontmatter（`allowed-tools`、`description`、`disable-model-invocation`）外，与上游逐行一致；`SKILL.md` 只在其后追加了一段来源声明。

## 替换记录

| 上游 | 现在 | 原因 |
| --- | --- | --- |
| `haiku agent`、`sonnet agent`、`Opus bug agent`、`Opus subagents` | cheap-tier / mid-tier / strong-tier subagent | 模型名是 Claude Code 专有的，本环境按档位选择，`list_subagent_models` 列出可用档位 |
| `mcp__github_inline_comment__create_inline_comment` + `confirmed: true` | `gh api repos/{owner}/{repo}/pulls/{number}/comments` | 该 MCP server 未挂载 |
| `--comment` 参数 | “posting was requested” | 技能没有斜杠命令参数，由用户请求决定是否发布 |

## 未改写但需注意的差异

- 上游以 `CLAUDE.md` 作为项目规范文件。保留原文，本插件的规则要求 `AGENTS.md`、`CONTRIBUTING.md`、`docs/` 下的规范同样适用，且路径作用域规则一致。
- 上游按 `--comment` 决定是否发评论。改后以“用户是否要求发布”为准；发布评论属于对外可见操作，按本插件 execution-policy 与 safety-policy 需用户明确授权。
- 上游“Use gh CLI … Do not use web fetch”保留原样，读取 PR 一律用 `gh`，本地仓库用 `git -C <repo>`。
