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

- **人设管理：** 支持多个独立人设，避免不同会话的人设相互干扰。
- **规则分层：** 区分插件默认规则、用户规则和项目规则，并明确覆盖优先级。
- **技能复用：** 将能力整理为技能包，根据适用条件进行路由。
- **任务跟踪：** 通过任务板和验收标准管理工作进度，避免向上下文注入不必要的任务信息。
- **背景记忆：** 将人与项目的背景事实独立管理，支持检索、更新和遗忘。
- **知识治理：** 区分候选知识和正式知识，避免未经确认的信息直接进入检索体系。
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
            config:
              - id: dsh-token-fish
                name: "dsh-token-fish"
                config:
                  defaultPersona: fish
```

`isolate` 里的七个 realm 让各模块的注册互不干扰；`defaultPersona` 指定默认人设。

## **配置**

插件配置位于 `cordis.patch.yml`，插件 ID 为 `dsh-token-fish`。

### **配置项**

| 配置项                   | 类型      | 说明              |
| --------------------- | ------- | --------------- |
| `defaultPersona`      | string  | 默认人设，默认为 `fish` |
| `rules.directory`     | string  | 规则数据目录          |
| `skills.directory`    | string  | 技能数据目录          |
| `tasks.directory`     | string  | 任务数据目录          |
| `memory.directory`    | string  | 记忆数据目录          |
| `knowledge.directory` | string  | 知识数据目录          |
| `learning.directory`  | string  | 学习数据目录          |
| `autocommit.enabled`  | boolean | 自动提交开关          |

各模块的 `directory` 均要求使用绝对路径。留空时使用数据根目录下对应的默认目录。

### **配置示例**

```yaml
- id: dsh-token-fish
  config:
    defaultPersona: fish
    rules:     { directory: "" }
    skills:    { directory: "" }
    tasks:     { directory: "" }
    memory:    { directory: "" }
    knowledge: { directory: "" }
    learning:  { directory: "" }
    autocommit: { enabled: false }
```

### **数据根目录**

数据根目录由环境变量 `DSH_HOME` 决定。

- 设置 `DSH_HOME`：使用指定目录。
- 未设置 `DSH_HOME`：默认使用 `~/.dsh`。

插件数据默认存放在数据根目录下的 `token-fish` 目录中。例如未设置 `DSH_HOME` 时，默认插件数据根目录为 `~/.dsh/token-fish/`。

## **数据目录**

```
token-fish/
├── personas/
│   └── fish.md
├── rules/
├── skills/
│   └── projects/
├── tasks/
├── memory/
├── knowledge/
│   ├── pool/
│   └── library/
└── learning/
    ├── cases/
    └── pending/
```

| 目录                   | 内容              |
| -------------------- | --------------- |
| `personas/`          | 人设文件，每个文件定义一个人设 |
| `rules/`             | 行为规则            |
| `skills/`            | 技能定义            |
| `skills/projects/`   | 项目级技能           |
| `tasks/`             | 任务数据            |
| `memory/`            | 人与项目的背景记忆       |
| `knowledge/pool/`    | 待发布的候选知识        |
| `knowledge/library/` | 正式发布的知识         |
| `learning/cases/`    | 可复用经验卡          |
| `learning/pending/`  | 待处理的学习经验        |

各模块可以通过配置中的 `directory` 指定独立的数据目录。

## **七大模块**

### **1. 人设（Personas）**

管理 Agent 的不同身份与行为风格。

- 支持多个独立人设文件。
- 每个会话独立使用人设。
- 支持新增、改写和删除人设。
- 提供默认人设 `fish`，可通过 `defaultPersona` 指定。

### **2. 规则（Rules）**

规则分为三个层级：插件层（插件内置的基础规则）、用户层、项目层。同名规则按以下优先级覆盖：

```
项目层 > 用户层 > 插件层
```

规则支持创建、更新、删除、查询和发布。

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
- 经验失效时直接删除，不保留已过期标记。

## **工具清单**

| 模块  | 工具                                                                                          |
| --- | ------------------------------------------------------------------------------------------- |
| 人设  | `token_fish_persona`                                                                        |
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

`rules/` 内置 11 条基础规则：规则体系与遵循、行为准则、决策、执行、安全、响应、知识使用、记忆使用、技能使用、任务、持续学习。

### **技能**

`skills/` 内置 10 个技能：

| 技能                | 名称      |
| ----------------- | ------- |
| `code-review`     | 代码审查    |
| `code-simplifier` | 代码简化    |
| `git-flow`        | Git 工作流 |
| `fish-knowledge`  | 知识管理    |
| `fish-learning`   | 学习管理    |
| `fish-memory`     | 记忆管理    |
| `fish-persona`    | 人设管理    |
| `fish-rule`       | 规则管理    |
| `fish-skill`      | 技能管理    |
| `fish-task`       | 任务管理    |

### **语言资源**

`locale/zh.json` 与 `locale/en.json`：随包提供中文与英文语言资源（属于包内容，不在数据目录内）。

## **设计取舍**

### **1. 候选不等于生效**

知识、记忆、规则和技能均遵循候选与正式内容分离的设计：

```
创建 / 更新 → 候选内容（pool）→ 审核确认 → publish → 正式检索面与提示索引
```

未经发布的候选内容不会进入正式检索面与提示索引，避免未经确认的信息直接影响 Agent 行为。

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

避免将所有数据无差别地塞入 Agent 上下文。

### **4. 经验必须可执行**

经验卡不能只是抽象结论。每条经验必须明确：触发特征（何时考虑使用）、成立条件（何时经验有效）、方法（解决什么问题）、步骤（具体如何执行）。提示中的经验索引优先展示触发特征，而不是仅展示经验标题。

### **5. 失效经验直接删除**

经验是否保留取决于实际复用效果。一条经验确认失效后直接删除，不保留已过期标记，避免无效经验继续参与召回。

## **许可证**

本项目采用 **MIT License**。

- Package：`dsh-token-fish`
- Version：`0.1.0`
- License：`MIT`
- Node.js：`>=22`
- 项目仓库：https://github.com/xgame1024/dsh-token-fish
