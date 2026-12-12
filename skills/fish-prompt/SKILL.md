---
name: fish-prompt
description: "🐟 提示词：改模板 / 配渠道 / 调规则注入"
whenToUse: "用户要改系统提示词的措辞或结构、让某个模型渠道用另一套提示词、调整哪些规则带正文、给提示词加一段团队约定，或者要看当前生效的提示词时。"
---

# 提示词（prompt）

系统提示词由**一份模板**渲染而成，模板在 `<数据根>/prompts/<id>.md`，策略在 `<数据根>/patch.yml`。模板是自由 Markdown，插件往里填四个区：

| 区 | 内容 |
|---|---|
| `{{persona}}` | 本会话人设正文（人设选 `none` 时为空） |
| `{{language}}` | 回答语言那一行；措辞与 `label.zh`/`label.en` 写在模板 frontmatter |
| `{{rules.bodies}}` | 带正文的规则：条目行 + 缩进正文 |
| `{{rules.index}}` | 只列索引的规则：条目行 + 索引字段，前面带 `rules.lead` 那句引导语 |

除此之外还能引用 `patch.yml` 里声明的源（`{{名字}}`）。提示词只有一份语言，没有译文目录。

## 判断表

| 用户说 | 用什么 |
|---|---|
| 现在用的是哪一份 / 为什么这次读起来不一样 | `prompt_which` |
| 看模板原文 / 看填好内容的正文 | `prompt_show`（要正文用 `rendered: true`） |
| 我要改提示词 / 第一次配多渠道 | 见下面「第一次改提示词」三步 |
| 把某段改成 XXX 的说法 | 编辑 `<数据根>/prompts/default.md` |
| 某个模型渠道用另一套 | 写 `prompts/<id>.md` + `patch.yml` 的 `prompt.<id>.match` |
| 某条规则别带正文 / 干脆不进提示词 | `patch.yml` 的 `rules.inject.name.<规则名>` |
| 提示词里加一段团队约定 | `patch.yml` 的 `source.<名>` + 模板里写 `{{名}}` |

## 第一次改提示词

只有三步，全用现成工具；**包内那份模板永远不要改**（升级会覆盖）。

1. `prompt_show` —— 看当前生效的模板路径。没初始化过时它是包内那份，形如
   `…/profiles/desktop/node_modules/dsh-token-fish/prompts/default.md`。
2. `read` 读出全文，`write` 到 `<数据根>/prompts/default.md`（目录不存在就先建）。
   **先看目标文件在不在**：在的话先 `read`，在原文上改，绝不整份覆盖——那是用户已经编辑过的版本。
3. 只有真的需要设置时才创建 `<数据根>/patch.yml`。**没有这个文件就是全部默认值**，这是合法状态，不必为了"先建个空文件"动手。

⚠️ 第 2 步复制出的 `prompts/default.md` 是**独立副本**，会遮住包内同名文件：插件以后改进模板，这份不会自动跟上来。想跟就重新复制一份覆盖，或删掉副本回到包内基线。

## 三条边界

1. **只改数据目录**。插件包里的 `prompts/` 与 `cordis.patch.yml` 都随升级覆盖；要改就先按上面三步把模板复制到 `<数据根>/prompts/`。
2. **区名是插件 API，不是模板变量**。只能用上面四个加已声明的源；写错名字挂载直接报错并列出可用集合，不会静默忽略。
3. **一份模板 = 一套提示词**。差异小就别新建：`prompt.<id>.match` 是列表，一份模板可以同时服务多个 `provider`/`model`。

## patch.yml 的写法

扁平的 `键: 值`，点号即路径。**注释必须单独占一行**——解析器不剥行尾注释，`budget: 24000  # 字节` 会让整份配置作废并退回上一版。写错键名会在挂载时被指名拒绝，不会静默忽略。

一份可用的最小例子：

```md
---
persona: fish
responseLanguage: zh
rules.inject.name.active-learning: index

prompt.strict.match: ['pi-ai:gpt-*']
prompt.strict.priority: 100
prompt.strict.template: strict
prompt.strict.persona: none
---
```

| 键 | 作用 |
|---|---|
| `persona` | 人设默认值 |
| `responseLanguage` | `zh` / `en` |
| `budget` | 字节预算，**只告警不截断** |
| `value.<名>` | 模板里的 `{名}`（不能与 `root`/`version`/`packageDir`/`label`/`persona`/`language` 同名） |
| `rules.inject.default` / `.plugin` / `.user` / `.project` | 规则形态：`body` / `index` / `off` |
| `rules.inject.name.<规则名>` | 按名单条覆盖，最具体 |
| `source.<名>.kind` | `file`（配 `path`）或 `inline`（配 `text`） |
| `source.<名>.stability` | `deployment` / `session` / `step`；**`step` 被模板引用会挂载失败** |
| `source.<名>.budget` | 该源的字节上限，超出截断并标 `…(truncated N bytes)` |
| `source.<名>.missing` | 文件缺失时 `empty` / `warn`（默认）/ `throw`（挂载失败） |
| `prompt.<id>.match` | 选择器列表，`provider` 或 `provider:model`，支持 `*`；必填 |
| `prompt.<id>.priority` | 越大越优先，同分按 id |
| `prompt.<id>.template` | 用哪份模板，默认同名 |
| `prompt.<id>.persona` | 该提示词的人设，`none` 表示不注入 |
| `prompt.<id>.budget` / `.inject.*` | 覆盖全局预算与规则注入（逐键覆盖） |

## 改完怎么确认

1. `prompt_which` —— 命中哪份、模板路径、人设、规则各形态条数与字节、预算、被压过的提示词。
2. `prompt_show rendered: true` —— 实际注入的正文。
3. 有 `problem` 行先修它：语法/取值问题会退回上一次可用配置；语义问题（模板缺失、未注册区、`stability: step` 的源、`missing: throw` 的文件）会让挂载失败。
4. **不需要重启**：patch.yml 与模板都在下一个模型步生效。

## 硬规则

1. 改之前先确认目标文件在不在：已有就 `read` 后在原文上改，别整份覆盖。
2. 不建空的 `patch.yml`——没有它等于全部默认，多一个空文件只是多一份要维护的东西。
3. 模板里注入规则（`{{rules.bodies}}`/`{{rules.index}}`）必须在 frontmatter 声明 `rule.entry`，否则条目渲染成没有名字的段落（会告警）。
4. `{{rules.index}}` 前那句引导语来自 frontmatter 的 `rules.lead`；没有任何索引规则时整段消失。
5. 源的内容**原样插入**：里面的 `{{…}}` 不会再被展开，也不会把别的区拉进来。
6. 同一区在模板里出现两次是错误（挂载拒绝）。
7. 改前 `prompt_which`、改后 `prompt_which` —— 它是唯一能回答"我这行改的到底生效没有"的入口。

## 与相邻模块的边界

- **人设**的内容与切换 → `token_fish_persona`（fish-persona）
- **规则**的增删改 → `rule_*`（fish-rule）
- 规则**怎么进提示词**、哪份模板给哪个渠道 → 在这里
- 技能目录由 DSH 每一步自行发布，不要往提示词里再抄一份

## 交互约定

改提示词是"改一次影响每一步"的操作。动手前把要改的段落与预期差异摆给用户确认；改完用 `prompt_which` 和 `prompt_show rendered` 的结论汇报一行，例如：`默认提示词已改：身份段加了产品名，其余未动，34_458 → 34_512 字节`。
