// Run each suite in a fresh profile. Only the summary and synthetic calendar
// screenshot are copied into the directory CI publishes.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const scratch = process.env.RUNNER_TEMP
if (!scratch) throw new Error('Set RUNNER_TEMP to the directory holding desktop-bundle, desktop-venv and desktop-ca')
const evidence = path.join(scratch, 'desktop-evidence')
mkdirSync(evidence)
const work = mkdtempSync(path.join(scratch, 'desktop-work-'))
const python = path.join(scratch, 'desktop-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const suites = [['core', 'core-results.json'], ['proxy', 'proxy-results.json'], ['flows', 'flow-results.json']]
const knownGaps = ['pac']
const status = {}
for (const [suite, result] of suites) {
  const suiteWork = path.join(work, suite)
  const args = [path.join(root, 'test', suite + '.mjs'), '--work', suiteWork,
    '--ca', path.join(scratch, 'desktop-ca'), '--python', python, '--bundle', path.join(scratch, 'desktop-bundle')]
  if (process.platform === 'linux') args.push('--home', path.join(scratch, 'desktop-home'))
  const run = spawnSync(process.execPath, args, { stdio: 'inherit' })
  const rawPath = path.join(suiteWork, result)
  const passed = run.status === 0 && existsSync(rawPath)
  status[suite] = { passed }
  if (existsSync(rawPath) && suite !== 'core') {
    const raw = JSON.parse(readFileSync(rawPath, 'utf8'))
    status[suite].checks = Object.fromEntries(Object.entries(raw).map(([name, check]) => [name, check.passed === true]))
  }
  if (suite === 'flows') {
    const screenshot = path.join(suiteWork, 'calendar.png')
    if (existsSync(screenshot)) copyFileSync(screenshot, path.join(evidence, 'calendar.png'))
    else status[suite].passed = false
  }
  if (!status[suite].passed) process.exitCode = 1
}
writeFileSync(path.join(evidence, 'status.json'), JSON.stringify({ platform: process.platform, arch: process.arch, knownGaps, status }, null, 2))
