# `dsh-token-fish` 产品与架构规格书（SPEC）

> 本文档从第一性原理定义 `dsh-token-fish` 的目标能力、命名约定与工程不变量，作为全新设计的唯一需求基线。

---

## 1. 定位与设计原则

`dsh-token-fish` 是面向 **DeepSeek Harness（DSH）** 的持久化 Agent 治理与 **AGY（Antigravity）通用载体**插件，遵循四条核心原则：

1. **极简正交**：通用文件读写、编辑与技能调用直接使用 DSH 原生工具（`read`/`write`/`edit`/`glob`/`grep`/`skill`）；插件仅暴露 **2 个原生工具无法替代的专用工具**（`memory`、`transcript_read`），最大限度压缩每步重放的 Tool Schema 开销。
2. **AGY 原生对齐**：Rules、Skills、Bundles、Hooks 与会话脑区载体（Artifacts / `scratch/` / Transcript）遵循 AGY 规范与渐进式披露哲学（可参考内置 `agy-customizations` 与 `plugin` 技能文档）。
3. **单一边界收口**：子代理写隔离、私钥红线、技能热重载与数据仓自动 Git 快照全部收口在 `<dataRoot>` 统一边界。
4. **纯标准配置与零外部依赖**：仅使用 Node.js `>=22` 内置模块与 DSH `peerDependencies`（纯 ESM），所有结构化配置文件统一使用标准 JSON（`JSON.parse`）。

外部宿主 API 与既定 `cordis.patch.yml` 预设底座见 [DSH_HOST_CONTRACT.md](./DSH_HOST_CONTRACT.md)。

---

## 2. 命名约定与工具清单

| 维度 | 约定 |
|---|---|
| 包名 / 预设 ID | `dsh-token-fish` / `token-fish` |
| 数据根目录 | `$DSH_HOME/token-fish/`（默认 `~/.dsh/token-fish/`） |
| Cordis 隔离 Realm | 单一隔离 Realm：`tokenFish` |
| 核心子目录 | `prompts/`、`personas/`、`rules/`、`skills/`、`memory/`、`brain/`、`bundles/`、`locale/` |
| 核心配置文件 | `config.json`（主配置）、`hooks.json`（生命周期 Hook） |
| 项目标识 | 向上锚定最近 `.git` 根路径派生 `<basename>-<hash6>`（无 `.git` 时退回 `cwd`） |
| 默认人设 | `fish`（大肥鱼 / Big Fatty Fish），支持会话级切换与 `none` 关闭 |

### 全部自定义工具（共 2 个）

| 能力域 | 工具名 | 职责 |
|---|---|---|
| Brain | `transcript_read` | 解码 DSH 原生会话日志（`.jsonl`/`.json`/`.zst`/`.zstd`），支持紧凑 `scan` 过滤与定向 `full` 精读，支持跨会话 `sessionId` |
| Memory | `memory` | 统一持久化记忆工具（`action: "search" \| "get" \| "save"`）：支持 `## ` 小节级加权检索 + CJK Bigram 分词、按 ID/路径或小节读取、以及带 slug/frontmatter/私钥红线/相似提示的写入（子代理禁止 `save`） |

---

## 3. 核心能力规格与验收标准

### 3.1 会话脑区 Brain（Artifacts / `scratch/` / Transcript）
每个会话在项目工作区外拥有独立目录 `<dataRoot>/brain/<sessionId>/`（不进 Git 快照）：

- **路径下发与原生文件操作**：
  - `SessionStart` 阶段绑定会话脑区并静默准备 `brainDir` 与 `scratchDir`（绝不调用 `agent.steer` 主动触发首轮对话），通过 `ctx.systemPrompt.context` 在用户真正发消息时被动下发精确路径（静态系统提示词不含 `<sessionId>`，确保跨会话 Prompt Cache 前缀完全一致）。
  - Artifacts 与 `scratch/` 中的文件均直接使用 DSH 原生 `write` / `edit` / `read` 操作。
  - 子代理通过 `rootSessionId` / `parentSessionId` 共享父/根会话的 `scratch/`，用于存放临时脚本、日志与交接产物。
- **Artifact 元数据与审阅门控**：
  - Artifact 顶部使用精简 YAML frontmatter 声明 `summary`、`userFacing`、`requestFeedback`。
  - 内置 `PostToolUse` 监听写入 `<brainDir>/*.md`，检测到 `requestFeedback: true` 时给出审阅门控提示（引导用户确认、避免在聊天中全文复述）。
- **双层 Transcript 检索（`transcript_read`）**：
  - 直接读取 `$DSH_HOME/sessions/` 原生日志，支持 `.jsonl`、`.json` 及 Zstandard 压缩 `.jsonl.zst` / `.jsonl.zstd`（优先 Node 内置 `zlib.zstdDecompressSync`，降级调用 `zstd` CLI）。
  - `mode: "scan"`：紧凑 `seq` 索引 + 截断标记 + 过滤（`all` / `error` / `user` / `tool` / `subagent` / 关键词）。
  - `mode: "full"`：按 `seqs` 或 `fromSeq`~`toSeq` 返回未截断事件（设单次上限保护）；支持跨会话 `sessionId`。

### 3.2 分层规则系统 Rules
纯只读发现与预算投影引擎，规则文件本身通过 DSH 原生文件工具读写：

- **多层发现与优先级**（高覆盖低，按规范路径去重确保单条规则单轮仅注入一次）：
  1. `workspace`：从 `cwd` 向上遍历至 `.git` 根（最近目录优先），发现独立 `AGENTS.md` / `GEMINI.md` 及 `.agents/rules/**/*.md`（可选兼容 `.agent/`）
  2. `project`：`<dataRoot>/rules/projects/<repoId>/`
  3. `user`：`<dataRoot>/rules/user/`
  4. `bundle`：已启用领域包下的 `rules/`
  5. `plugin`：包内内置 AGY 规则（只读）
- **AGY 规则元数据与触发模式**：
  - 支持 `trigger`（`always_on` / `model_decision` / `glob` / `manual`）、`description`（或 `summary`）、`globs`；独立 `AGENTS.md` / `GEMINI.md` 零 frontmatter 默认 `always_on`。
  - `model_decision` 索引条目及超预算降级条目均直接附带**绝对文件路径**，命中后直接调用原生 `read` 阅读。
  - `glob` 规则不进静态系统提示词，由内置 Hook 在文件读写命中时按会话首次动态激活。
- **内容展开与预算保护**：
  - 支持 `@[label](path)` Markdown 引用展开（防环、限深度）。
  - 单文件 **24 KB** 上限，按行边界安全截断。
  - 非内置规则共享聚合 Token 预算（默认 **20,000 tokens**，可配置；内置 `plugin` 规则豁免）；超预算时按「配置显式指定 > 层级优先级（`workspace` 最近目录 > `project` > `user` > `bundle`）」自动降级为带路径的索引指针，不截断规则正文。

### 3.3 技能系统 Skills
- **统一 Live Provider（`token-fish-skills`）**：注册到 `ctx.skills`，按优先级聚合 `workspace`（`.agents/skills/*`）> `project`（`<dataRoot>/skills/projects/<repoId>/*`）> `user`（`<dataRoot>/skills/user/*`）> `bundle`（重名自动加 `<bundleName>:` 命名空间）> `plugin`（内置 AGY 技能），优先级均高于 DSH 内置技能（`rank < 600`）。
- **渐进式披露**：目录仅暴露 `name`、`description`（及可选触发提示），按需加载 `SKILL.md` 正文与资源目录（`scripts/`、`references/`、`examples/`、`resources/`）。
- **缓存与热重载**：按 `mtime:size` 缓存解析结果；`fs.watch` 与 `PostToolUse` 捕获 `skills/`、`bundles/` 变更时即时 `control.invalidate()`。

### 3.4 统一记忆与知识库 Memory
- **数据模型**：以 Markdown 存储，用 `kind` 区分 `profile`（用户画像/偏好）、`fact`（项目事实）、`reference`（技术原理/调研结论），记录 `source`（`user-stated` / `verified` / `doc` / `inferred`）与 `tags`。
- **作用域**：`user`、`global`（跨项目）、`project`（按 `repoId` 隔离）。
- **工具能力（统一 `memory` 工具）**：
  - `action: "search"`：按标题 > 小节标题 / 标签 > 正文加权评分，支持短语匹配、ASCII 词切分与 **CJK 二元分词（Bigram）** + 停用词过滤，返回文件路径与首条命中行摘录。
  - `action: "get"`：读取完整文档或指定 `## ` 小节。
  - `action: "save"`：自动派生 slug id、规范 frontmatter、返回相似已有条目提醒并直接写入目标作用域；拒绝包含私钥的内容与子代理写入。

### 3.5 提示词装配、JSON 配置、Prompt Cache 保护与人设
- **单模板 + `config.json` 热重载**：
  - `prompts/default.md` 为基线模板（`<dataRoot>/prompts/default.md` 可覆盖），支持 4 个区域占位：`{{language}}`、`{{persona}}`、`{{rules.bodies}}`、`{{rules.index}}`。
  - `<dataRoot>/config.json` 按 `stat` 每次装配热加载，解析异常时回退上一份合法配置并输出清晰诊断。支持字段：
    - `responseLanguage`: `'zh' | 'en'`（默认 `'zh'`）
    - `persona`: 默认人设 ID（默认 `'fish'`，`'none'` 关闭）
    - `budget`: 系统提示词总字节告警预算
    - `rulesBudget`: 非内置规则聚合 Token 预算（默认 `20000`）
    - `disableRules` / `alwaysOnRules`: 规则名称黑白名单覆写
    - `bundles`: `{ "<bundleId>": true | false }`
    - `gitGate`: `true | false`
- **Prompt Cache 保护（核心不变量）**：
  - 静态系统提示词头段严格禁止包含按步或按会话变化的动态文本。
  - 渲染结果使用 FNV-1a 内容指纹防抖缓存（内容未变时复用同一字符串实例，变动时记录变更块）。
  - 所有动态上下文（`SessionStart` 路径与外部 Hook 注入通过 `ctx.systemPrompt.context` 被动下发；`glob` 规则激活与 Hook 提醒通过运行时 steering 或工具输出下发），不改写静态系统提示词。
- **人设管理与单预设子代理瘦身**：内置 `personas/fish.md`，用户可在 `<dataRoot>/personas/<id>.md` 覆盖或新增并通过 `config.json` 的 `persona` 字段切换；子代理（`delegationDepth > 0`）复用唯一的 `token-fish` 预设并在装配时自动关闭人设、降级 `user`/`bundle` 层 `always_on` 规则、并将规则预算封顶为 6,000 tokens。

### 3.6 统一生命周期 Hook 总线与 `<dataRoot>` 边界守卫
统一管理 4 个 DSH 生命周期事件（`SessionStart` / `PreToolUse` / `PostToolUse` / `Stop`），承载内置可插拔 Handler 与外部声明式 `hooks.json`：

- **内置 Handler 1 — `<dataRoot>` 安全与联动守卫**：
  - `PreToolUse` 拦截写入工具（`write`/`edit`）：
    1. **子代理写隔离**：子代理试图写入 `<dataRoot>` 中除 `brain/<rootSessionId>/scratch/` 以外的任何路径 → `deny`。
    2. **私钥红线**：写入 `<dataRoot>`（除 `brain/`）的内容命中私钥模式 → `deny`。
  - `PostToolUse` 监听写入工具：
    1. 写入 `<brainDir>/*.md` 且 frontmatter 含 `requestFeedback: true` → 提示审阅门控。
    2. 写入 `<dataRoot>`（除 `brain/`）→ 主动推送 Git 快照队列；若落在 `skills/` 或 `bundles/` 下，即时触发技能注册表热重载。
- **内置 Handler 2 — 无状态 Git 破坏性红线 Gate（in-process）**：
  - 挂载于 `PreToolUse`，解析 `pwsh`/`bash`/`terminal_send`（可配置）中的 shell 复合命令、嵌套子 shell 与命令替换，提供中英双语提示：
    - `deny`：拦截宽泛暂存 `git add -A` / `--all` / `.` / `*` / `:/`
    - `force_ask`：破坏性或改写历史命令（`push -f/--force/--force-with-lease/--mirror/--delete/+ref/:ref`、`reset --hard`、`clean -f`、`branch -D`、`stash drop/clear`、`checkout -f/--/.`、`restore <path>` 非仅 `--staged`、`switch -f/--discard-changes/-C`、`filter-branch`/`filter-repo`）
    - `allow`：常规操作、只读或可逆/演练命令（常规 `commit`/`push`/`merge`/`rebase`、`clean -n`、`reset` 无 `--hard`、`restore --staged`、`merge --abort` 等）
- **内置 Handler 3 — AGY `glob` 规则激活（in-process）**：
  - 监听文件读写工具，命中 `trigger: glob` 规则时每会话首次通过 `agent.steer` 注入正文。
- **外部声明式 `hooks.json`**：
  - 合并 `<dataRoot>/hooks.json`、工作区 `.agents/hooks.json` 与已启用 Bundle 根目录 `hooks.json`。
  - 支持 `SessionStart`、`PreToolUse`（正则 matcher、`allow`/`deny`/`ask`/`force_ask`；注：DSH 0.3 会冻结 `exec.arguments`，外部 `overwrite` 会告警并忽略）、`PostToolUse`（正则 matcher、`overwriteResult` 结果）、`Stop`（单次 `decision: "continue"` 防死循环）。
  - camelCase JSON stdin/stdout、为 Bundle Hook 注入 `PLUGIN_ROOT` / `PLUGIN_DATA`、展开命令 `~`、默认超时 30s、外部脚本异常 fail-open。

### 3.7 AGY 目录发现与领域 Bundle
- 工作区向上遍历 `cwd → .git` 根，扫描 `.agents/`（可选兼容 `.agent/`）。
- 领域 Bundle 目录：`<dataRoot>/bundles/<name>/` 与工作区 `.agents/plugins/<name>/`；包含 `plugin.json`（`name`、`disabled`、元数据）及可选 `rules/`、`skills/`、根目录 `hooks.json`。
- 启用优先级：`config.json` 的 `bundles.<id>` > `plugin.json` 的 `disabled` > 默认启用。

### 3.8 官方 PTC 根注册表（`@deepseek-ai/dsh-tool-registry-ptc`）
- 在 `cordis.patch.yml` 的 `token-fish` 预设中直接挂载宿主内置 `@deepseek-ai/dsh-tool-registry-ptc`（配合 `dsh-base` 的 `@deepseek-ai/dsh-ptc-runtime-node`），通过 `mountRoot()` 将作用域内工具统一收口为 `run_code` + 自动生成 TypeScript SDK。
- 主系统提示词通过 `system-prompt/assemble` 瀑布流仅保留 Token Fish 自身注入的 `deployment:persona-prefix` 段；其余宿主身份、工具引导、PTC SDK、计划、子代理、MCP、退休通知等段一律置空（不删除条目，以空文本撤回已提交指令；不使用 `complete: true`）。动态上下文（runtime-context）不在该过滤范围内，保持原样。

### 3.9 数据仓自动 Git 快照
为 `<dataRoot>` 下所有长期资产提供无感版本历史与一键回滚安全网：
- 自动初始化 `<dataRoot>` 为 Git 仓库（`main`）并维护 `.gitignore`（排除 `brain/`、`plugin-data/`、`sessions.json`、`*.log`、`.tmp/`、`.tmp-*`）。
- 由 `fs.watch` 与 `PostToolUse` 共同驱动防抖串行队列（稳健适配 Windows）：
  - 按顶层目录拆分为 `chore(<scope>): <语义摘要>` 提交；提交器根据 `git status` 变更动作、路径与 Markdown 首行标题/frontmatter 自动生成语义摘要（无论由工具写入还是外部编辑器手改）。
  - 秘钥与安全守卫（可扩展秘钥模式、默认单文件 50 MB / 单批 200 文件上限）、每日 `snapshot/YYYY-MM-DD` 标签、`git gc --auto`、连续失败 3 次自动退避 60s。

### 3.10 内置 AGY 规则与技能
按 AGY 规范与工作流哲学设计一套精简、高信噪比的内置规则与技能（具体清单与正文在新会话 `/grill-me` 阶段定稿）：
- **内置规则方向**：行为与安全底线、简洁交付与可点击 `file:///` 链接、Brain Artifacts / `scratch/` / 双层 Transcript 纪律、渐进式披露与冲突仲裁顺序。
- **内置技能方向**：
  - 核心工作流：`plan`（调研 → `<brainDir>/plan.md` 含 `requestFeedback: true` → 确认执行）、`grill-me`（`ask_user` 多轮高杠杆决策访谈）、`learn`（`transcript_read` 扫描 → `<brainDir>/learn-review.md` 审阅 → 确认后落盘 Rules/Skills/Memory）
  - 定制化引导：对齐 AGY `agy-customizations` / `plugin`，指导编写与维护 `token-fish` 下的 Rules、Skills、Memory、Hooks、Bundles 与人设/配置。

---

## 4. 非功能与质量不变量

1. **跨平台一致**：完整兼容 Windows（大小写路径、反斜杠、保留文件名、`cmd.exe`/`pwsh`、`fs.watch` 抖动）与 macOS/Linux。
2. **原子落盘**：所有插件写入均采用同目录临时文件 + `rename` 原子替换。
3. **单点统一防线**：子代理写隔离、私钥红线、热重载与快照触发收口在 `<dataRoot>` 边界。
4. **自动化测试**：提供覆盖核心模块、边界守卫与不变量的 `node --test` 自动化测试套件。
