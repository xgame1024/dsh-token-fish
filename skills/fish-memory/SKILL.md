---
name: fish-memory
description: "🧠 记忆：记住 / 检索 / 更新 / 遗忘长期记忆"
whenToUse: "用户要求记住某事、提到以前的背景或项目情况，或者要翻出、修改、删掉一条长期记忆时。"
---

# 记忆（memory）

记忆是**关于人和项目的持久背景**（用户是谁、偏好什么、这个项目有什么约定），不是知识文档、不是行为规则、也不是任务进度。

## 判断表

| 用户说 | action |
|---|---|
| 记住 X / 以后都用 X | `memory_remember` |
| 我之前说过什么 / 上次那个配置 | `memory_search` |
| 看看这条完整的 | `memory_get`（`id`） |
| 都有哪些记忆 | `memory_list` |
| 改一下那条 / 补充一点 | `memory_update`（先 `memory_get`） |
| 忘掉 X | `memory_forget` |
| 池子里那条留下 | `memory_publish`（`confirm: true`） |

## 硬规则

1. **`scope`**：`user` = 关于用户本人、放之四海皆准；`project` = 只关于当前工作目录。选错了，以后别的项目会读到无关的东西。
2. **`id`** 是小写稳定 slug，同时是文件名 `<id>.md`，在可见范围内必须唯一。
3. **`memory_remember` 的触发条件很窄**：用户明确说"记住"或明确陈述了持久背景。**不要**存任务进度、行为规则、人设、完整对话、详细设计文档、密钥。
4. **`content` 是 Markdown 正文，不带 frontmatter**。`memory_update` 会**整体替换**正文，所以先 `memory_get` 再改。`tags: []` 是清空标签。
5. `memory_search` 的中文按**字二元组**匹配；返回的是片段，看全文必须 `memory_get`。默认 12 条，上限 20。
6. `memory_forget` 是永久删除，且**不改会话历史**——用户说"忘掉"要确认指的是记忆条目而不是当前对话。
7. 池（pool）里的人选**搬运才有用**：`memory_publish` 是移动不是复制，必须先问用户再 `confirm: true`；目标 id 已存在会被拒，改用 `memory_update`。

## 交互约定

- 记之前先用一句话复述你要记的内容，让用户有机会纠正措辞。
- 别把"用户希望这个项目用 pnpm"写成记忆（那是 rule），也别把架构调研写成记忆（那是 knowledge）。
- 完成后一行汇报：`已记住 project/pnpm-convention：仓库统一用 pnpm`。
