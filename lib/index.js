import { Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { TokenFishRuntime } from './service.js'

export const name = 'dsh-token-fish'
export const inject = ['systemPrompt']

export const Config = z.object({
  dshHome: z.string().description('Override DSH home directory (defaults to $DSH_HOME or ~/.dsh).'),
  dataDir: z.string().description('Override Token Fish data root (defaults to <dshHome>/token-fish).'),
  gitGateTools: z.array(z.string()).default(['pwsh', 'bash', 'terminal_send']).description('Shell tools checked by the stateless Git destructive redline gate.'),
  snapshotEnabled: z.boolean().default(true).description('Enable automatic Git snapshots of <dataRoot>.'),
})

export class TokenFishService extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'tokenFish')
    this.runtime = new TokenFishRuntime({
      dshHome: config.dshHome,
      dataDir: config.dataDir,
      gitGateTools: config.gitGateTools,
      snapshotEnabled: config.snapshotEnabled,
      logger: ctx.logger,
      scopeOf,
      defineTool,
      getSubagents: () => (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents,
    })

    ctx.effect(() => this.runtime.attachToHost(ctx), 'token-fish:runtime')
  }

  getDataRoot() {
    return this.runtime.dataRoot
  }

  getConfig() {
    return this.runtime.configManager.getConfig()
  }

  invalidateSkills() {
    this.runtime.skillsProvider.invalidate()
  }

  flushSnapshot() {
    return this.runtime.gitSnapshot.flush()
  }
}

export function apply(ctx, config) {
  return new TokenFishService(ctx, config)
}
