import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function createTempDir(prefix = 'dsh-token-fish-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function removeTempDir(dirPath) {
  if (!dirPath) return
  try {
    fs.rmSync(dirPath, { recursive: true, force: true })
  } catch {
    // Ignore transient Windows lock on cleanup
  }
}

export function writeFixture(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}
