# **dsh-token-fish**

**DeepSeek Harness（DSH）的持久化 Agent 记忆与行为管理插件**

`dsh-token-fish` 是一个面向 DeepSeek Harness（DSH）的插件包，提供人设、规则、技能、任务、记忆、知识和学习七个模块，帮助 Agent 建立可管理、可检索、可持续迭代的工作体系。
## **简介**

本插件以预设方式运行，默认人设 `fish`。
七个模块分别负责：
| 模块            | 职责                |
| ------------- | ----------------- |
| 人设（Personas）  | 管理 Agent 的身份与行为风格 |
| 规则（Rules）     | 管理插件、用户和项目级行为约束   |
| 技能（Skills）    | 管理可复用技能，并按适用条件路由  |
| 任务（Tasks）     | 管理任务、进度与验收标准      |
| 记忆（Memory）    | 管理人与项目的背景事实       |
| 知识（Knowledge） | 管理技术事实与调研结论       |
| 学习（Learning）  | 从复盘中提炼可复用经验       |

## **它解决什么**

Agent 在持续工作中，需要区分不同类型的信息，并明确这些信息何时可以参与决策和执行。
`dsh-token-fish` 将这些信息拆分为七个独立模块，提供相应的管理工具和数据目录。
主要解决以下问题：
- **人设管理：** 支持多个独立人设，各会话的人设彼此独立、互不干扰。
- **规则分层：** 区分插件默认规则、用户规则和项目规则，并明确覆盖优先级。
- **技能复用：** 将能力整理为技能包，根据适用条件进行路由。
- **任务跟踪：** 通过任务板和验收标准管理工作进度，任务信息按需进入上下文。
- **背景记忆：** 将人与项目的背景事实独立管理，支持检索、更新和遗忘。
- **知识治理：** 区分候选知识和正式知识，确认后才进入检索体系。
- **持续学习：** 将复盘结果转化为具有触发条件和执行步骤的经验卡，并根据实际复用效果进行管理。
## **安装**

### **环境要求**

- Node.js >= 22
- DeepSeek Harness（DSH）
### **安装依赖**

本插件使用以下 peer dependencies：
- `@deepseek-ai/cordis`
- `@deepseek-ai/dsh-scope`
- `@deepseek-ai/dsh-tools`
- `@deepseek-ai/schemastery`

安装插件包：

```
npm install dsh-token-fish
```

### **挂载插件**

在 profile 的 `cordis.patch.yml` 中插入预设并挂载插件（本仓库随包的 `cordis.patch.yml` 即完整示例）：
```yaml
- insert:
    - id: preset-token-fish
      name: "@deepseek-ai/dsh-agent-preset"
      config:
        id: token-fish
        order: 0
        plugins:
          - id: token-fish
            name: cordis:group
            group: true
            isolate:
              fishPersona: true
              fishRules: true
              fishSkills: true
              fishTasks: true
              fishMemory: true
              fishKnowledge: true
              fishLearning: true
              fishPrompt: true
            config:
              - id: dsh-token-fish
                name: "dsh-token-fish"
                config: {}
```

`isolate` 里的七个 realm 让各模块的注册互不干扰。人设、回答语言与提示词设置不在这里，它们在数据目录的 `patch.yml` 里（见「提示词设置」一节）。
## **配置**

插件配置位于 `cordis.patch.yml`，插件 ID 为 `dsh-token-fish`。
### **配置项**

| 配置项                   | 类型      | 说明              |
| --------------------- | ------- | --------------- |
| `rules.directory`     | string  | 规则数据目录          |
| `skills.directory`    | string  | 技能数据目录          |
| `tasks.directory`     | string  | 任务数据目录          |
| `memory.directory`    | string  | 记忆数据目录          |
| `knowledge.directory` | string  | 知识数据目录          |
| `learning.directory`  | string  | 学习数据目录          |
| `autocommit.*`        | object  | 快照上限：`maxFileKB`（默认 51200）、`maxFiles`（默认 200） |
| `gate.enabled`        | boolean | git 审批闸总开关，默认开启 |
| `gate.tools`          | string[] | 被检查的执行类工具       |
| `gate.subcommands`    | string[] | 需要单独同意的 git 子命令 |
| `gate.tmp.*`      | object  | 临时产物闸配置，见「闸门」一节 |

各模块的 `directory` 均要求使用绝对路径。留空时使用数据根目录下对应的默认目录。

自动提交没有开关：数据目录的每次写入都会提交一个快照，`autocommit.*` 只控制单个快照的上限。
### **配置示例**

```yaml
- id: dsh-token-fish
  config:
    rules:     { directory: "" }
    skills:    { directory: "" }
    tasks:     { directory: "" }
    memory:    { directory: "" }
    knowledge: { directory: "" }
    learning:  { directory: "" }
    autocommit: { maxFileKB: 51200, maxFiles: 200 }
```

### **提示词与语言**

系统提示词由**一份模板**渲染而成：`prompts/default.md`。

| 配置项 | 取值 | 作用 |
| --- | --- | --- |
| `patch.yml` 的 `responseLanguage` | `zh`（默认）/ `en` | Agent 回复用户所用的语言 |

注入链路只有一个 section（`deployment:persona-prefix`，`complete: true`），内容全部来自这份模板：身份、回答语言、人设、规则索引的位置由模板决定，插件只负责把四块内容填进去。

- 代码里不留任何提示词句子：正文、回答语言那一行、规则条目的行格式（`rule.entry`）都在模板里。模板是自由 Markdown，不要求按任何小节拆开。
- 两种占位：`{root}`、`{version}`、`{packageDir}`、`{label}` 是插件在组装时填的值；`{{persona}}`、`{{language}}`、`{{rules.bodies}}`、`{{rules.index}}` 是插件填进去的渲染结果，也是模板自带的四个区（还可以引用 `patch.yml` 声明的源）。先填值、再填区，且插入的内容不会被二次展开。
- 模板没写的区，那块内容就不注入；写了未知的区名，挂载时直接报错并列出可用区名——打错字不会留到模型眼前。
- 数据根目录下的 `prompts/default.md` 覆盖包内同名文件，规则、人设、提示词三处的覆盖方式一致。
- 规则与人设各是一份 Markdown，一个文件一条：`rules/<名字>.md`、`personas/<id>.md`。提示词文档只读英文一份——提示词是部署要维护的文本，一份才守得住；插件也不再保留译文目录。
- 选版顺序：按名字决出层级（项目 > 用户 > 插件）。用户自己写的同名规则覆盖插件的同名规则。
- 回复语言与人设分开：人设只写性格与语气，不写「用中文回答」这类句子，语言一律由 `patch.yml` 的 `responseLanguage` 决定，两处不会互相打架。

### **提示词设置（patch.yml）**

模板固定放在 `<数据根>/prompts/`，设置写在同级的 `patch.yml`。

**什么都不做也是对的**：没有 `<数据根>/prompts/default.md` 就用包内那一份，没有 `patch.yml` 就是全部默认值。要改模板，把包内的 `prompts/default.md` 复制到数据目录再编辑——只改数据目录里的那份，包内的文件随升级覆盖。让 Agent 代劳时说一句「改系统提示词」，它走 `skills/fish-prompt` 里记的三步。

数据根目录下的 `patch.yml` 是**提示词策略**的唯一落点：它决定某一步模型拿到哪一份模板、用哪份人设、预算多少、规则以什么形态进入提示词。文件属于用户，落在自动快照之下，插件升级不覆盖，改完在下一个模型步生效（不需要重启）。

格式是扁平的 `key: value`（YAML 子集，与规则的 frontmatter 同一套解析器），点号即路径：

| 键 | 作用 | 默认 |
| --- | --- | --- |
| `persona` | 人设默认值；`prompt.<id>.persona` 可覆盖 | `fish` |
| `responseLanguage` | 回复语言：`zh` / `en` | `zh` |
| `budget` | 一份提示词的字节预算；**只告警，不截断** | 无 |
| `value.<名>` | 模板里可用的 `{名}` 值 | — |
| `rules.inject.default` | 没有被层或名字指定的规则用什么形态 | 未设置时按层回落：`plugin`→`body`，`user`/`project`→`index` |
| `rules.inject.plugin/user/project` | 按层的形态 | `body` / `index` / `index` |
| `rules.inject.name.<规则名>` | 按名的形态，最具体 | — |
| `prompt.<id>.match` | 选择器列表，`provider` 或 `provider:model`，支持 `*` | 必填 |
| `prompt.<id>.priority` | 越具体越高，谁大谁赢；同分按 id | `0` |
| `prompt.<id>.template` | 用哪份模板，默认同名 | `<id>` |
| `prompt.<id>.persona` | 该提示词用的人设，`none` 表示不注入 | 全局 `persona` |
| `prompt.<id>.budget` | 该提示词的预算 | 全局 `budget` |
| `prompt.<id>.inject.*` | 覆盖全局规则注入，逐键覆盖 | 全局 `rules.inject.*` |
| `source.<名>.kind` | `file` 或 `inline` | 必填 |
| `source.<名>.path` | `file` 源的文件，相对数据根或绝对路径 | — |
| `source.<名>.text` | `inline` 源的正文 | — |
| `source.<名>.stability` | `deployment` / `session` / `step` | `session` |
| `source.<名>.budget` | 该源的字节上限，超出截断 | 无 |
| `source.<名>.missing` | 文件缺失时：`empty` / `warn` / `throw` | `warn` |

```md
---
persona: fish
responseLanguage: zh
budget: 24000
value.product: 内部平台

rules.inject.default: body
rules.inject.user: index
rules.inject.name.active-learning: index

source.team-notes.kind: file
source.team-notes.path: notes/team.md
source.team-notes.budget: 600
source.house-style.kind: inline
source.house-style.text: '代码注释用中文，变量名用英文。'

prompt.strict.match: ['pi-ai:gpt-*', 'deepseek:*']
prompt.strict.priority: 100
prompt.strict.template: strict
prompt.strict.persona: none
prompt.strict.budget: 12000
prompt.strict.inject.default: off
prompt.strict.inject.name.safety-policy: body
---
```

**选择规则**：每一步按该步的 `provider` 与 `model` 匹配，`priority` 最大者胜、同分按 id；没有任何一份命中就用 `prompts/default.md`。一份模板可以被多条 `match` 共用——这就是「一套提示词多渠道使用」：多数部署只有一份提示词，只有差异真的存在时才新增。

**源**：模板里 `{{名}}` 除了四个内置区，还能引用 `patch.yml` 声明的源——一个团队自己维护的文件，或写在配置里的一两行。源的内容**原样插入**：里面出现 `{{…}}` 不会被二次展开，也不会反过来把别的区拉进来。每个源可以给字节上限（超出截断并标 `…(truncated N bytes)`）和缺失策略。
**稳定性**：源可以标 `deployment`（挂载后不变）、`session`（只在有人改文件时变）、`step`（**没人动手也会变**）。`step` 级的源一旦出现在模板里，挂载直接拒绝并说明理由——它每变一次就让整段提示词缓存失效，而这种成本只会出现在账单上。

**规则形态**：`body`（条目 + 正文）、`index`（只有条目与索引字段）、`off`（完全不进提示词，仍可用 `rule_get` 读）。11 条插件规则正文约 30 KB，是每请求的固定成本——把它们降到 `index` 是这套设置最直接的收益。
**人设**：会话里显式选过的人设优先，其次是 `prompt.<id>.persona`，再是 `persona`，最后是包内的 `fish`。

文件读不懂时不会拖垮插件：语法或取值有问题时沿用上一份可用的设置，并在日志里点名是哪一行；`prompt_which` 会把它列在第一屏。

### **数据根目录**

数据根目录由环境变量 `DSH_HOME` 决定。
- 设置 `DSH_HOME`：使用指定目录。
- 未设置 `DSH_HOME`：默认使用 `~/.dsh`。
插件数据默认存放在数据根目录下的 `token-fish` 目录中。例如未设置 `DSH_HOME` 时，默认插件数据根目录为 `~/.dsh/token-fish/`。
## **数据目录**

```
token-fish/
├── patch.yml              提示词设置：人设、回答语言、渠道匹配、规则注入
├── personas/              人设文件，<id>.md
├── prompts/               提示词模板，default.md
├── rules/
│   ├── pool/              候选规则
│   ├── user/              长期规则
│   └── projects/<id>/     项目规则
├── skills/
│   ├── pool/              候选技能
│   ├── user/              长期技能
│   └── projects/<id>/     项目技能
├── tasks/                 任务卡片
├── memory/
│   ├── pool/              候选记忆
│   ├── user/              用户与项目背景记忆
│   └── projects/<id>/     项目记忆
├── knowledge/
│   ├── pool/              候选知识，待发布
│   ├── global/            正式知识库
│   └── projects/<id>/     项目知识
└── learning/
    ├── cases/             可复用经验卡
    └── pending/           待处理的学习经验
```

| 目录                   | 内容              |
| -------------------- | --------------- |
| `patch.yml`          | 提示词设置，见「提示词设置」一节 |
| `personas/`          | 人设文件，每个文件定义一个人设 |
| `prompts/`           | 提示词模板，`default.md` 覆盖包内基线 |
| `rules/`             | 行为规则            |
| `skills/`            | 技能定义            |
| `skills/projects/`   | 项目级技能           |
| `tasks/`             | 任务数据            |
| `memory/`            | 人与项目的背景记忆       |
| `knowledge/pool/`    | 待发布的候选知识        |
| `knowledge/global/`  | 正式发布的知识         |
| `learning/cases/`    | 可复用经验卡          |
| `learning/pending/`  | 待处理的学习经验        |

各模块可以通过配置中的 `directory` 指定独立的数据目录。

## **闸门（Gates）**

闸门是挂在 `tools/pre-execute` 瀑布上的监听器，在工具真正执行前拿到它的一次决定权。两条硬规矩：
- **只收窄，不放行：** 先委托链上的其它策略，下游给出的拒绝原样保留；闸门只把 `allow` 收窄成 `ask` 或 `deny`，永远不会把拒绝变成放行。
- **没有审批人就是拒绝：** `ask` 走 DSH 审批通道，环境里没有可应答的审批人时按拒绝处理（fail closed）。
它约束的是「模型会不会忘」，不是「用户有没有授权」——授权仍然是用户的事，闸门只是不让一次授权被无声继承。
### **git 审批闸**

写侧 git 命令（`git commit`、`git push` 等）先弹审批再执行：征求同意这一步落在闸门上，每次执行都先经过它。
只有会丢失工作或重写历史的形式才拦：`git reset --hard`、`git clean -f`、`git checkout -- <path>`、`git stash drop` 会被拦住；`git reset`（取消暂存）、`git checkout main`（切分支）、`git branch -a`（列分支）、`git clean -n`（干跑）直接放行——把无害操作也拦下来，只会训练用户闭眼点同意。
拦截范围由 `gate.subcommands` 决定，配置里写了但没登记的形态一律按「没人证明它安全」处理，全部拦下。
### **临时产物闸（tmp）**

对应提示词里那条约定：临时脚本、日志、截图、草稿一律落在工作区根目录下的 `.fish/<任务>/`。闸门把这条约定变成执行点，分三道：

| 规则 | 拦什么 | 放行什么 |
| --- | --- | --- |
| 落点 | 文件名像草稿（`.tmp-*`、`*.patch`、`fetch_*`、`query_*`、`*.log`…）**且**不在 `.fish` 内**且**路径上没有产品目录段 | `.fish/**`、源码与文档树（`src`、`lib`、`docs`、`Assets`…）、插件数据目录、系统临时目录、`.git`、`node_modules` |
| 删除 | 删除目标落在 `.fish/**` 内 | 其它一切路径 |
| 巡检 | 不是闸，是一个按需调用的工具 `tmp_report`：`.fish` 各任务目录的文件数与体积、最后写入时间，以及根目录散落的草稿 | 不进每一步的上下文，模型在收尾或准备删除时自己取 |

落点规则刻意保守：同时满足三个条件才拦。`src/fetch_users.ts` 是源码，`fetch_logs.bat` 才是这条规则要抓的散落草稿；误拦一次正常写代码，用户就会开始闭眼点同意。
删除规则管的是别处补不回来的东西——`.fish` 没有纳入 git，删掉就找不回来。
**已知盲区**：`run_code` 的函数体是运行时才成形的 JavaScript，`pre-execute` 只看得见代码字符串，看不见它真正写了什么。闸门能拦住 `run_code` 里通过 `tools.write(...)`、`tools.pwsh(...)` 发起的调用（那是独立的工具分发，会各自过闸），拦不住直接 `import('node:fs')` 写盘。这里刻意留住一条窄口径：扫字面路径只能抬门槛、拦不住拼出来的路径，却要维护一份永远追不上写法的正则。这条盲区交给 `tmp_report` 的清单兜——写进去的东西仍然在视野里，收尾时问一句是否删除，代价还便宜。
| 配置项 | 类型 | 说明 |
| --- | --- | --- |
| `gate.tmp.enabled` | boolean | 总开关，默认开启 |
| `gate.tmp.root` | string | 临时区目录名，默认 `.fish`，相对工作区根目录 |
| `gate.tmp.tools` | string[] | 被检查的工具，默认 `write` / `edit` / `multi_edit` / `pwsh` / `bash` / `terminal_send` |
| `gate.tmp.patterns` | string[] | 草稿文件名 glob |
| `gate.tmp.productSegments` | string[] | 产品目录段，命中即放行 |
| `gate.tmp.mode` | `ask` \| `deny` | 拦下之后的表态，默认 `ask`（交给用户一键决定） |
| `gate.tmp.guardDelete` | boolean | 是否拦 `.fish` 内的删除，默认开启 |
| `gate.tmp.report` | boolean | 是否注册 `tmp_report` 工具，默认开启 |

某条草稿模式太吵，直接从 `gate.tmp.patterns` 里删掉即可，只动配置。
```yaml
- id: dsh-token-fish
  config:
    gate:
      enabled: true
      tmp:
        enabled: true
        mode: ask
        patterns: [".tmp-*", "*.patch", "fetch_*", "*.log"]
```

## **七大模块**

### **1. 人设（Personas）**

管理 Agent 的不同身份与行为风格。
- 支持多个独立人设文件。
- 每个会话独立使用人设。
- 支持新增、改写和删除人设。
- 提供默认人设 `fish`；要换默认值，在 `patch.yml` 里写 `persona: <id>`。
### **2. 规则（Rules）**

规则分为三个层级：插件层（插件内置的基础规则）、用户层、项目层。同名规则按以下优先级覆盖：

```
项目层 > 用户层 > 插件层
```

规则支持创建、更新、删除、查询和发布。

- 一条规则一个文件，文件名即规则名；用户层写一份同名规则即可替换插件的同名规则。规则的 `directory` 只决定放在哪一层（`user` / `projects/<id>` / 子文件夹），与语言无关。

规则目录会递归扫描子目录：可以在 `rules/` 下按主题建子目录归类规则文件，最多向下 6 层，隐藏目录与符号链接不跟进。

子目录只决定文件摆放位置，不改变规则的身份、层级与优先级：

- 规则名来自 frontmatter 的 `name`，**在层级内全局唯一**——两个子目录里放同名规则算冲突，路径不参与区分。
- 归属由所在层级（插件 / 用户 / 项目）决定，同名时仍按 `项目层 > 用户层 > 插件层` 覆盖。
- `rule_create` / `rule_publish` / `rule_update` 都接受 `directory`（如 `safety`、`team/safety`）：新建的规则落到指定子目录，缺省落在层级根目录；发布候选时默认沿用候选自己所在的子目录；更新时默认留在原目录，传 `directory` 可以搬家，传 `""` 移回根目录。
- `directory` 只接受层级目录以下的相对路径：不能是绝对路径、不能含 `..`、不能以 `.` 开头（隐藏目录不参与扫描，规则放进去永远不会生效），也不能用平台保留名（`con` 等）或目录名非法字符。
### **3. 技能（Skills）**

技能用于封装可复用的工作方法和能力。
- 支持发布为技能包。
- 支持按照适用条件进行路由。
- 支持项目级技能目录。
- 可以将技能独立于 Agent 预设进行管理。
技能不是简单的提示词集合，而是具有明确适用范围的可复用能力单元。
### **4. 任务（Tasks）**

任务模块提供带验收标准的任务板：创建、更新、查询列表、关闭任务，并为任务定义验收标准。
上下文注入遵循最小化原则：只注入当前目标与进度，而不是将完整任务历史全部放入上下文。
### **5. 记忆（Memory）**

记忆用于保存人与项目的背景事实，支持记住、检索、获取详情、列出、更新、发布与遗忘。
记忆关注的是长期背景事实，而不是技术知识或可复用执行方法。
### **6. 知识（Knowledge）**

知识模块管理技术事实与调研结论，采用候选池与正式知识库两层结构：
```
knowledge/
├── pool/
└── library/
```

工作流程：新知识先进入 `pool` → 检索、查看和更新 → 确认后 `publish` → 进入 `library` 参与正式检索。支持小节级检索，便于从较大文档中定位具体内容。
**候选知识不等于生效知识。** 未发布的内容不会进入正式知识检索面与提示索引。
### **7. 学习（Learning）**

学习模块将工作复盘转化为可以重复使用的经验卡。每张经验卡必须同时包含：
| 字段   | 含义          |
| ---- | ----------- |
| 方法   | 这条经验是什么     |
| 触发特征 | 什么情况下应该考虑使用 |
| 成立条件 | 在什么条件下经验有效  |
| 步骤   | 具体应该怎么做     |

缺少必要字段的经验卡不被接受。经验管理遵循以下原则：

- 经验索引优先展示触发特征，帮助 Agent 判断何时需要调用经验。
- 通过实际复用效果记账，管理经验的复用价值。
- 只沉淀经过验证的正确方案：一次性巧合、未验证猜测、临时绕过和只对当前上下文成立的信息只当线索，不写成记录。
- 经验失效时直接删除，不保留已过期标记。

### **8. 收尾提醒**

每轮结束最多一条提醒，来自学习模块。本轮出现工具失败、任务结案或用户纠正时才会出现：失败本身不沉淀，但它是判断「哪条做法最终真的有效」的线索，所以照样触发复盘。

触发与沉淀是两道门：**触发看本轮发生了什么，沉淀只收经过验证的正确方案。** 提醒按主用途选择唯一归属，其余模块只引用、不复制：

| 沉淀内容 | 归属模块 |
| --- | --- |
| 稳定概念、架构关系、技术原理和背景事实 | `learning_check target="knowledge"` |
| 必须遵守的约束、决策优先级和禁止事项 | `learning_check target="rule"` |
| 可重复执行的操作流程、工具用法和检查清单 | `learning_check target="skill"` |
| 有持续参考价值的项目上下文、协作偏好和阶段性信息 | `memory_remember`（先查重，已有则 `memory_update`） |
| 任务进度或验收有变化 | `task_update` / `task_close` |

没有可沉淀的内容时，调 `learning_check verdict="none"` 说明查过什么就结束。任务板不在收尾重复：轮次开始时运行上下文已经读过一次，收尾再发一遍只会重发已经处理过的标题。

## **工具清单**

| 模块  | 工具                                                                                          |
| --- | ------------------------------------------------------------------------------------------- |
| 人设  | `token_fish_persona`                                                                        |
| 提示词 | `prompt_which` `prompt_show`                                                  |
| 规则  | `rule_list` `rule_get` `rule_create` `rule_update` `rule_delete` `rule_publish`              |
| 技能  | `skill_publish`                                                                             |
| 任务  | `task_create` `task_update` `task_list` `task_close`                                         |
| 记忆  | `memory_remember` `memory_search` `memory_get` `memory_list` `memory_update` `memory_publish` `memory_forget` |
| 知识  | `knowledge_create` `knowledge_search` `knowledge_get` `knowledge_update` `knowledge_delete` `knowledge_publish` |
| 学习  | `learning_recall` `learning_check` `learning_use` `learning_submit`                          |

## **内置内容**

### **人设**

`personas/fish.md`：提供默认人设 `fish`。
### **基础规则**

`rules/` 内置 11 条基础规则：行为准则（behavioral-principles）、上下文开销控制（context-overhead）、决策（decision-policy）、执行（execution-policy）、安全（safety-policy）、响应（response-policy）、知识使用（knowledge-usage）、记忆使用（memory-usage）、技能使用（skill-usage）、任务（task-policy）、持续学习（active-learning）。
### **技能**

`skills/` 内置 11 个技能：

| 技能                | 名称      |
| ----------------- | ------- |
| `code-review`     | 代码审查    |
| `code-simplifier` | 代码简化    |
| `git-flow`        | Git 工作流 |
| `fish-knowledge`  | 知识管理    |
| `fish-learning`   | 学习管理    |
| `fish-memory`     | 记忆管理    |
| `fish-persona`    | 人设管理    |
| `fish-prompt`     | 提示词管理   |
| `fish-rule`       | 规则管理    |
| `fish-skill`      | 技能管理    |
| `fish-task`       | 任务管理    |

### **语言资源**

`locale/zh.json` 与 `locale/en.json`：插件在管理页显示的名称与说明，中文与英文各一份（属于包内容，不在数据目录内）。这是 DSH 自己的界面语言机制，与提示词无关——提示词正文只有一份，在 `prompts/default.md` 里。
## **设计取舍**

### **1. 候选不等于生效**

知识、记忆、规则和技能均遵循候选与正式内容分离的设计：

```
创建 / 更新 → 候选内容（pool）→ 审核确认 → publish → 正式检索面与提示索引
```

候选内容在发布后才进入正式检索面与提示索引，待确认的信息先留在候选区。
### **2. 规则采用分层覆盖**

规则按插件层、用户层、项目层组织，同名规则采用 `项目层 > 用户层 > 插件层`，让项目约束可以覆盖用户级和插件默认规则，同时保留基础规则。
### **3. 上下文只注入必要信息**

- 人设：按会话独立管理。
- 规则：按层级组织和覆盖。
- 技能：按适用条件路由。
- 任务：只注入目标与进度。
- 记忆：保存可检索的背景事实。
- 知识：通过正式发布进入检索体系。
- 学习：通过经验索引按触发特征召回。
只把相关数据放进 Agent 上下文，各模块按需取用。
### **4. 经验必须可执行**

经验卡要写到可直接执行的程度。每条经验必须明确：触发特征（何时考虑使用）、成立条件（何时经验有效）、方法（解决什么问题）、步骤（具体如何执行）。提示中的经验索引优先展示触发特征，标题只作辅助。
### **5. 失效经验直接删除**

经验是否保留取决于实际复用效果。一条经验确认失效后直接删除，过期标记一并清除，让召回只命中仍然有效的经验。
## **许可证**

本项目采用 **MIT License**。
- Package：`dsh-token-fish`
- Version：`0.1.0`
- License：`MIT`
- Node.js：`>=22`
- 项目仓库：https://github.com/xgame1024/dsh-token-fish
