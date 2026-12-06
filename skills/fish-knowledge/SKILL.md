---
name: fish-knowledge
description: "📚 知识：写入 / 检索 / 维护知识文档"
whenToUse: "需要查证技术事实、既有设计决策、方法沉淀，或者要把一份调研/方案写进知识库时。"
---

# 知识（knowledge）

知识是**可复用的参考资料**：技术事实、架构决策、领域知识、调研结论。它是参考材料，不是指令。

## 两级两层

```
pool（候选，不进检索）──publish──> library（global / project，可检索）
```

- **`knowledge_create` 只写进 pool**，此时检索不到、模型看不到。要生效必须 `knowledge_publish`。
- `global` = 通用于任何项目；`project` = 只属于当前工作目录（默认）。

## 判断表

| 用户说 | action |
|---|---|
| 查一下 X 怎么做 / 之前怎么定的 | `knowledge_search` |
| 读那篇全文 / 只读某一节 | `knowledge_get`（`section`） |
| 把这份调研存下来 | `knowledge_create`（进 pool） |
| 定稿，收进知识库 | `knowledge_publish`（`confirm: true`） |
| 改一篇已有的 | `knowledge_update`（先 `knowledge_get`） |
| 删掉 | `knowledge_delete`（`confirm: true`） |

## 硬规则

1. **正文结构决定检索质量**：一个 `## ` 标题一个话题，检索命中就是命中**一个 section**，摘录也只截那一节。整篇糊成一大段等于检索不到。
2. 来源统一放在最后一节 `## 参考来源`；正文引用外部结论时，指向对应来源。
3. **存什么**：技术事实、架构取舍及理由、领域知识、调研结果。**不存**：用户背景（→ `memory`）、行为规则（→ `rule`）、人设、任务进度、完整对话。同一内容只保留一条记录，需要关联时互相引用；内容演化为可重复执行的流程后，改投技能候选。
4. `knowledge_update` **就地改**（pool 或 library 都行），`content` 整体替换；先 `knowledge_get`，内容已过时也是改它而不是重新发一篇。
5. 同一个 id 在 global 和 project 都存在时，`get/update/delete` 必须用 `scope` 指明哪一层。
6. `knowledge_delete` **没有回收站**，文件直接消失，必须先问再 `confirm: true`。
7. `knowledge_search` 省略 `query` 就是按时间浏览最新文档；`pool: true` 查候选。

## 检索细节

- 匹配方式：`knowledge_search` 按关键词匹配中文时以字符二元组切分；标签要求全部命中。
- 权重顺序：标题 > 段落标题 > 标签 > 正文。所以标题写清主题、标签用技术名与同义词，检索才命得准。
- 不是关键词能解决的场景：先 `knowledge_search` 不带 `query` 按时间浏览，再逐篇 `knowledge_get`。
- 命中结果是「某份文档的某一节 + 一段摘录」，所以要读全文或指定小节时用 `knowledge_get`（`section`）。

## 交互约定

- 写之前先 `knowledge_search`：已有同主题就 `knowledge_update` 补充，别造平行条目。
- 草稿写完给用户看标题 + 小节列表，确认后**同一轮内**再 `publish`，不要让候选长期躺在 pool 里。
- 一行汇报：`已收进 project 知识库：pnpm-workspace 配置要点（4 节）`。
