# DSH & Cordis 宿主接口契约（Host API Contract）

> 本文档列出 **DeepSeek Harness（DSH）宿主平台与外部依赖的 API 契约**及既定的 `cordis.patch.yml` 预设底座。

---

## 1. 包清单与导出契约（`package.json`）

```json
{
  "name": "dsh-token-fish",
  "type": "module",
  "main": "lib/index.js",
  "engines": { "node": ">=22" },
  "exports": {
    ".": "./lib/index.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg",
    "./package.json": "./package.json"
  },
  "peerDependencies": {
    "@deepseek-ai/cordis": "*",
    "@deepseek-ai/dsh-scope": "*",
    "@deepseek-ai/dsh-tools": "*",
    "@deepseek-ai/schemastery": "*"
  },
  "dsh": {
    "manifestVersion": 1,
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  }
}
```

- PTC 根注册表：由 `cordis.patch.yml` 直接挂载宿主内置 `@deepseek-ai/dsh-tool-registry-ptc`（配合 `dsh-base` 提供的 `@deepseek-ai/dsh-ptc-runtime-node`），将作用域内工具统一收口为 `run_code` + TypeScript SDK。
- 主插件入口导出：
  - `export const name = 'dsh-token-fish'`
  - `export const inject = ['systemPrompt']`
  - `export const Config = z.object({ ... })`（`@deepseek-ai/schemastery`）
  - `export function apply(ctx, config)`

---

## 2. Preset 装配底座（`cordis.patch.yml`）

采用**唯一主预设 `token-fish`**（保留日常核心工具并挂载官方 PTC 根注册表 `@deepseek-ai/dsh-tool-registry-ptc` 与 `subagent_fork`，移除低频 `tool-schedule`/`tool-goal`，子代理通过 `delegationDepth > 0` 在运行时自动瘦身）：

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
              tokenFish: true
            config:
              - id: dsh-token-fish
                name: "dsh-token-fish"

          - id: time-context
            name: "@deepseek-ai/dsh-time-context"

          - id: tool-bash
            name: "@deepseek-ai/dsh-tool-bash"
            disabled: !!js process.platform === 'win32'

          - id: tool-pwsh
            name: "@deepseek-ai/dsh-tool-pwsh"
            disabled: !!js process.platform !== 'win32'

          - id: tool-fs
            name: "@deepseek-ai/dsh-tool-fs"
            config:
              applyPatch: false

          - id: tool-fs-search
            name: "@deepseek-ai/dsh-tool-fs-search"
            config:
              sampleOverCapGlobResults: false

          - id: tool-jobs
            name: "@deepseek-ai/dsh-tool-jobs"

          - id: skill-filesystem
            name: "@deepseek-ai/dsh-skill-filesystem"
            config:
              customSkillDirs:
                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')

          - id: tool-skill
            name: "@deepseek-ai/dsh-tool-skill"

          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: "@deepseek-ai/dsh-compaction-basic"
                config:
                  thresholdRatio: 0.2
                  retainRatio: 0.06
                  modelPolicies:
                    - provider: workbuddy
                      model: deepseek-v4.1-flash
                      thresholdRatio: 0.12
                      retainTokens: 25000
              - id: command-compact
                name: "@deepseek-ai/dsh-command-compact"
              - id: tool-result-pruner
                name: "@deepseek-ai/dsh-compaction-tool-result-pruner"
                config:
                  thresholdChars: 4096
                  headChars: 2048
                  tailChars: 512

          - id: delegation
            name: cordis:group
            group: true
            config:
              - id: tool-subagent-control
                name: "@deepseek-ai/dsh-tool-subagent-control"
                config:
                  interrupt: false
              - id: tool-subagent
                name: "@deepseek-ai/dsh-tool-subagent"
                config:
                  provider: spawn
                  toolName: subagent
                  modelSelection: true
                  modelDiscovery: false
              - id: tool-subagent-fork
                name: "@deepseek-ai/dsh-tool-subagent"
                config:
                  provider: fork
                  toolName: subagent_fork

          - id: tool-ask-user
            name: "@deepseek-ai/dsh-tool-ask-user"

          - id: tool-web
            name: "@deepseek-ai/dsh-tool-web"
            config:
              fetch: true
              searchTimeoutMs: 60000

          - id: tool-registry-ptc
            name: "@deepseek-ai/dsh-tool-registry-ptc"
```

---

## 3. Cordis 与 Scope API

- **服务基类**：`import { Service } from '@deepseek-ai/cordis'`
  - 子类调用 `super(ctx, serviceName)`，其中 `serviceName` 对应 `cordis.patch.yml` 中的 `isolate` key。
  - 注意：Cordis 代理访问 `ctx.<serviceName>` 时可能无法访问 JS 私有字段（`#field`），插件内部服务协作应直接传递实例引用。
- **生命周期与依赖注入**：
  - `ctx.inject(['tools'], child => child.effect(() => disposer, 'label'))`
  - `ctx.inject(['skills'], child => child.effect(() => disposer, 'label'))`
  - `ctx.effect(() => disposer, 'label')`
  - `ctx.logger?.info?.(msg)` / `.warn?.(msg)` / `.debug?.(msg)`
- **Scope 键提取**：`import { scopeOf } from '@deepseek-ai/dsh-scope'`
  - `scopeOf(agent.ctx)` 返回用于 `WeakMap` 关联的 scope 对象（与系统提示词 `assembly.scope` 一致）。
- **配置校验**：`import z from '@deepseek-ai/schemastery'`
  - 支持 `z.object(...)`、`z.string()`、`z.boolean()`、`z.number()`、`z.array(...)`、`.default(...)`、`.description(...)`。

---

## 4. 工具注册与执行契约（`@deepseek-ai/dsh-tools`）

```js
import { defineTool, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'

const dispose = ctx.tools.register(defineTool({
  name: 'tool_name',
  description: '...',
  parameters: {
    paramA: { type: 'string', required: true, description: '...' },
    paramB: { type: 'string', enum: ['a', 'b'], description: '...' },
    paramC: { type: 'array', items: { type: 'string' }, description: '...' },
    paramD: { type: 'boolean', description: '...' },
    paramE: { type: 'number', description: '...' },
  },
  output: {
    schema: { type: 'json' }, // REQUIRED in DSH 0.3 (`valueSchemaSpecToJsonSchema` validates unconditionally)
    render(args, value) {
      return [{ type: 'text', text: '...' }]
    },
  },
  execute(args, exec) {
    // 必须返回无损 JSON（不含 undefined 属性值、NaN/Infinity/-0），传递给 output.render(args, value)
  },
}))
```

### `exec` 与 `agent` / `session` 结构
- `exec.callId`（兼容 `exec.id`）：本次工具调用 ID
- `exec.name` / `exec.tool?.name`：工具名
- `exec.arguments`：参数对象（DSH 0.3 在 `tools/pre-execute` 前已 `deepFreeze`，**不可原地修改**）
- `exec.agent`：
  - `agent.ctx`：Agent 所在 Cordis 上下文
  - `agent.options`：`{ provider?: string, model?: string }`
  - `agent.session`：
    - `session.id`：当前会话 ID
    - `session.header`：`{ cwd?: string, origin?: string, delegationDepth?: number, parentSession?: string, rootSessionId?: string, parentSessionId?: string }`
    - 子代理判定：`session?.header?.origin === 'subagent' || (session?.header?.delegationDepth ?? 0) > 0`
  - `agent.steer(message)`：向当前 Agent 注入 steering 消息：
    ```js
    agent.steer({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'token-fish:hook', form: 'notice', summary },
    })
    ```

### 工具注册表查询与组合
- `ctx.tools.get(toolName, scope)`
- `ctx.tools.getAll(scope)`
- `ctx.tools.include(subRegistry)`

---

## 5. 系统提示词契约（`ctx.systemPrompt`）

- **主提示词段注册（不设 `complete: true`，通过 `system-prompt/assemble` 将非 Token Fish 注入的全部段置空，仅保留 `deployment:persona-prefix` 段；动态上下文保持原样）**：
  ```js
  ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    interpolate: false,  // 禁止二次模板插值，原样保留 {{...}}
    text(assembly) {
      // assembly.scope: 当前 scope 键
      // assembly.modelSelection?: { provider?: string, model?: string }
      // assembly.agent?.options?: { provider?: string, model?: string }
      return renderedText
    },
  })
  ```
- **PTC SDK 声明段注册**：
  ```js
  ctx.systemPrompt.section({
    name: 'tools:sdk',
    order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
    interpolate: false,
    text({ toolStep }) {
      if (toolStep === undefined) return ''
      return program.declaredBy(toolStep) ? program.renderSdk(toolStep) : ''
    },
  })
  ```
- **动态上下文段（如有极必要变动块，默认应留空以保缓存）**：
  ```js
  ctx.systemPrompt.context({
    name, order, interpolate: false, required: true,
    text(assembly) { ... },
  })
  ```

---

## 6. 技能注册契约（`ctx.skills`）

```js
const dispose = ctx.skills.registerProvider((control) => {
  // 保存 control.invalidate，目录变更或发布技能时调用 control.invalidate()
  return {
    name: 'token-fish-skills',
    async list({ cwd, signal }) {
      signal?.throwIfAborted()
      return {
        complete: true,
        candidates: [{
          name: 'kebab-case-name',
          description: 'one-line summary',
          whenToUse: 'optional routing hint',
          invocation: { modelInvocable: true, userInvocable: true },
          source: 'workspace | declared | project | global-declared | user | bundle | plugin',
          provider: 'token-fish-skills',
          rank: 70, // 数值越小优先级越高；DSH 内置技能为 600
          locator: { path: '/abs/path/to/SKILL.md', level: '...' },
          resourceBase: { kind: 'directory', path: '/abs/path/to/skill-dir' },
          path: '/abs/path/to/SKILL.md',
        }],
      }
    },
    async get(candidate, { signal }) {
      signal?.throwIfAborted()
      return { ...candidate, content: 'markdown body' }
    },
  }
})
```

---

## 7. DSH 生命周期事件（`ctx.on`）

| 事件名 | 签名与语义 |
|---|---|
| `agent/created` | `({ agent }) => void \| Promise<void>` — 会话创建时触发（绑定 scope、运行 `SessionStart` Hook） |
| `agent/inbox/inserted` | `({ agent, message }) => void` — 用户消息进入收件箱（`message.content` 为内容块数组；记录最近用户输入与报错后追问信号） |
| `tools/pre-execute` | `async (exec, next) => PreToolDecision` — 洋葱模型拦截器（`exec.arguments` 已 `deepFreeze` 不可写）。先 `const d = await next()`，仅在 `d.kind === 'allow'` 时收窄决策（`allow` / `deny` / `cancel` / `{ kind: 'ask', reason?, displayReason?: { en, zh } }`） |
| `tools/post-execute` | `async (exec, result, next) => PostToolDecision` — 工具执行后的瀑布拦截器，可不可变返回 `{ kind: 'accept', content }` 或 `{ kind: 'block', feedback }` 以追加/覆写返回内容 |
| `tools/result` | `(exec, result) => void` — 只读观察器（`exec` 与 `result` 均已 `deepFreeze`，禁止修改 `result.content`），适合触发 Git 快照、技能失效等副作用 |
| `agent/turn-stopping` | `async ({ agent, turn, signal, reason }) => void` — 本轮结束前触发（可触发 `Stop` Hook 并通过 `agent.steer` 请求单次续跑） |

---

## 8. PTC 注册表契约（`@deepseek-ai/dsh-tool-registry-ptc`）

```js
const [{ PtcToolRegistry }, { RUN_CODE_NAME }] = await Promise.all([
  import('@deepseek-ai/dsh-tool-registry-ptc'),
  import('@deepseek-ai/dsh-tools'),
])

const program = new PtcToolRegistry(ctx, { name: RUN_CODE_NAME, host: 'bound' })
program.include({
  get: (toolName, scope) => (ALLOWLIST.has(toolName) ? ctx.tools.get(toolName, scope) : undefined),
  getAll: scope => ctx.tools.getAll(scope).filter(t => ALLOWLIST.has(t.name)),
})
ctx.tools.include(program)
```

---

## 9. DSH 原生会话日志位置

- 根目录：`$DSH_HOME/sessions/`（默认 `~/.dsh/sessions/`）
- 常见会话目录/文件名形态：
  - 子目录包含 `<sessionId>` 或 `session-<sessionId>`
  - 日志文件名：`session.jsonl`、`session.jsonl.zstd`、`session.jsonl.zst`、`session.v4.jsonl.zstd`（多帧拼接 Zstandard 容器，需按 RFC 8878 帧边界逐帧解压）或含 `<sessionId>` 的 `.jsonl`/`.json`/`.zst`/`.zstd` 文件
- DSH v4 每行 JSON 事件结构：`{ type, seq, time, data: { ... } }`（例如 `user/message` 的 `data.content`、`assistant/message` 的 `data.message.content`、`tool/call` 的 `data.name`/`data.arguments`、`tool/result` 的 `data.message.content`/`data.error`）
