import path from 'node:path'
import { safeReadJsonSync } from './fs-utils.js'
import { PACKAGE_ROOT } from './paths.js'

const cache = new Map()

function loadLocaleDict(lang) {
  const normalized = lang === 'en' ? 'en' : 'zh'
  if (cache.has(normalized)) return cache.get(normalized)

  const filePath = path.join(PACKAGE_ROOT, 'locale', `${normalized}.json`)
  const res = safeReadJsonSync(filePath)
  const dict = res.ok && res.data && typeof res.data === 'object' ? res.data : {}
  cache.set(normalized, dict)
  return dict
}

function getByPath(obj, dotPath) {
  return String(dotPath)
    .split('.')
    .reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj)
}

export function formatTemplate(template, vars = {}) {
  return String(template ?? '').replace(/\{([A-Za-z0-9_]+)\}/g, (_, key) =>
    vars[key] !== undefined ? String(vars[key]) : `{${key}}`,
  )
}

export function getLocaleText(lang, keyPath, vars = {}) {
  const dict = loadLocaleDict(lang)
  const raw = getByPath(dict, keyPath) ?? getByPath(loadLocaleDict('en'), keyPath) ?? keyPath
  return formatTemplate(raw, vars)
}

export function getBilingualText(keyPath, vars = {}) {
  return {
    en: getLocaleText('en', keyPath, vars),
    zh: getLocaleText('zh', keyPath, vars),
  }
}
