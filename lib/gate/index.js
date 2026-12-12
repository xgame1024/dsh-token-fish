/**
 * The gates, exported from one place: the git write gate, the tmp gate, and the
 * tmp report tool that reads what the gate left on disk.
 *
 * The plugin's entry point names behaviour here rather than a file path, so a
 * gate that grows into a directory of its own keeps the seam in place.
 *
 * @module dsh-token-fish/gate
 */

export { evaluate, installGitGate, isBroadAdd, RISKY, DEFAULT_SUBCOMMANDS, DEFAULT_TOOLS } from './git/index.js'
export {
  judgeCandidate,
  prepareTmp,
  findTmpDelete,
  findTmpWrite,
  inspectTmp,
  installTmpGate,
  renderTmpReport,
  DEFAULT_PRODUCT_SEGMENTS,
  DEFAULT_TMP_PATTERNS,
  DEFAULT_TMP_TOOLS,
} from './tmp/index.js'
export { registerTmpReportTool } from './tmp/tool.js'
