import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../src/client/', import.meta.url))

function walk(dir, prefix, files) {
  for (const entry of readdirSync(new URL(`../src/client/${dir}`, import.meta.url), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) walk(rel, rel, files)
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.css')) files.push(rel)
  }
}

/** Source modules under src/client, excluding build-injected placeholders. */
export function readClientFiles() {
  const files = []
  walk('', '', files)
  return files.sort()
}

export function readClientFile(relativePath) {
  return readFileSync(new URL(relativePath, new URL('../src/client/', import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
}

export function readPanelCss() {
  return readClientFile('styles/panel.css')
}

/** Concatenated client source used for wiring/CSS contract assertions. */
export function readClientSource() {
  return readClientFiles().map(readClientFile).join('\n')
}

export { root as clientRoot }
