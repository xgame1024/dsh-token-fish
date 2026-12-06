# 来源与改编记录

上游：[anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) → `plugins/code-simplifier/agents/code-simplifier.md`（插件版本 1.0.0）。

- 版权：Copyright Anthropic, PBC。
- 许可：Apache License 2.0，全文见同目录 `LICENSE`。
- 正文：与上游逐字一致（脚本校验 `includes(upstreamBody) === true`），未做任何句子级改写；`SKILL.md` 只在其后追加了一段来源声明。

## 删除的内容

上游自带的 agent frontmatter：

```yaml
name: code-simplifier
description: Simplifies and refines code …
model: opus
```

现在改用技能 frontmatter（`name`、`description`、`whenToUse`）。`model: opus` 不再固定：需要委派时按 `list_subagent_models` 选择。

## 未改写但需注意的差异

- 上游要求“保留功能不变”，但没有规定如何验证。本插件的 execution-policy 要求核验结果，因此执行时仍需跑项目的测试、类型检查或构建；没有可用手段时按未验证处理并如实说明。
- 上游允许“立即、主动地修改刚写的代码”。本插件要求改动落在任务授权范围内，且未经明确请求不提交、不推送（见 `git-flow` 技能）。
- 上游示例含 ESM/React 偏好。这些是示例，项目既有约定（`CLAUDE.md`、`AGENTS.md`、`CONTRIBUTING.md`、相邻代码）优先。
