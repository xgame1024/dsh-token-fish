# 来源与改编记录

上游：[anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) → `plugins/code-review/commands/code-review.md`（插件版本 1.0.1）。

- 版权：Copyright Anthropic, PBC；命令作者 Boris Cherny。
- 许可：Apache License 2.0，全文见同目录 `LICENSE`。
- 正文：除下表所列替换、下述「范围泛化」的少量改动，以及删除命令自身的 YAML frontmatter（`allowed-tools`、`description`、`disable-model-invocation`）外，与上游逐行一致；`SKILL.md` 只在其后追加了一段来源声明。

## 替换记录

| 上游 | 现在 | 原因 |
| --- | --- | --- |
| `haiku agent`、`sonnet agent`、`Opus bug agent`、`Opus subagents` | cheap-tier / mid-tier / strong-tier subagent | 模型名是 Claude Code 专有的，本环境按档位选择，`list_subagent_models` 列出可用档位 |
| `mcp__github_inline_comment__create_inline_comment` + `confirmed: true` | `gh api repos/{owner}/{repo}/pulls/{number}/comments` | 该 MCP server 未挂载 |
| `--comment` 参数 | “posting was requested” | 技能没有斜杠命令参数，由用户请求决定是否发布 |

## 范围泛化

上游只审 pull request，本插件按变更集审阅。改动原则是**尽量保留原文**，只解除 PR 绑定、把 PR 当作变更集的一种，因此仅动以下这些位置：

| 位置 | 改动 |
| --- | --- |
| frontmatter `description` / `whenToUse` | 范围改为变更集（工作区改动、分支或区间、指定文件、pull request），供技能索引路由；正文不变 |
| 首句 | `for the given pull request` → `for the given change set`，并列出四种取法 |
| 首句之后 | 新增「Resolve the target first」：无参数取 `git diff`，分支/区间按区间读，指定路径按文件读，pull request 号或 URL 才用 `gh`；歧义时取未提交改动并说明。不设「PR 专用步骤」这类分档 |
| 步骤 1 | 四条前置检查的主语从 pull request 改为 change set；`gh pr view --comments` 降为括号里的取法，不再整条步骤独占 PR 视角 |
| 步骤 1 之后 | 一句「工作区或文件目标多半不适用这些检查，直接从步骤 2 继续」 |
| Note | 改为「自动生成或被 agent 生成的改动同样要审」，同时覆盖 PR 与本地改动 |
| 步骤 2 | `modified by the pull request` → `modified by the change set` |
| 步骤 4、5 | `PR title and description` → `author's intent`（无 PR 时取提交信息、分支名与用户描述） |
| 步骤 7 | 发布条件改成「目标本身支持评审评论（pull request 且 `gh` 可用），否则到此为止」 |

其余步骤、判定标准、高信号清单与误报清单均与上游逐字一致。

## 未改写但需注意的差异

- 上游以 `CLAUDE.md` 作为项目规范文件。保留原文，本插件的规则要求 `AGENTS.md`、`CONTRIBUTING.md`、`docs/` 下的规范同样适用，且路径作用域规则一致。
- 上游按 `--comment` 决定是否发评论。改后以“用户是否要求发布”为准；发布评论属于对外可见操作，按本插件 execution-policy 与 safety-policy 需用户明确授权。
- 上游“Use gh CLI … Do not use web fetch”保留原样，读取 PR 一律用 `gh`，本地仓库用 `git -C <repo>`。
