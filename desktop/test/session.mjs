// Observe presence and attributes only. Session material stays inside the page.
import { readFileSync } from 'node:fs'

export async function snapshot({ app, page }) {
  const storage = await page.evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    let wrapped = false
    let nonextractable = false
    if ((await indexedDB.databases()).some(db => db.name === 'silentsuite-secure')) {
      const db = await read(indexedDB.open('silentsuite-secure'))
      try {
        const store = db.transaction('keyval').objectStore('keyval')
        const [record, key] = await Promise.all(['etebase_session', 'etebase_session_key'].map(k => read(store.get(k))))
        wrapped = record?.v === 1 && record.ct instanceof ArrayBuffer
        nonextractable = key instanceof CryptoKey && !key.extractable && key.algorithm.name === 'AES-GCM'
      } finally { db.close() }
    }
    return { origin: location.origin, path: location.pathname, wrapped, nonextractable,
      tabSession: sessionStorage.getItem('silentsuite-tab-etebase-session') !== null,
      localAdmission: localStorage.getItem('silentsuite-desktop-admission') !== null,
      tabAdmission: sessionStorage.getItem('silentsuite-desktop-admission') !== null }
  })
  const cookies = await app.evaluate(async ({ BrowserWindow }) =>
    (await BrowserWindow.getAllWindows()[0].webContents.session.cookies.get({ domain: 'api.ss-fixture.test' }))
      .map(({ name, session, secure, httpOnly, sameSite, expirationDate }) =>
        ({ name, session, secure, httpOnly, sameSite, expirationDate })).sort((a, b) => a.name.localeCompare(b.name)))
  return { ...storage, cookies }
}

export async function memory(app) {
  const metrics = await app.evaluate(({ app }) => app.getAppMetrics().map(({ pid, type, memory, sandboxed }) =>
    ({ pid, type, sandboxed, workingSetBytes: memory.workingSetSize * 1024,
      privateBytes: memory.privateBytes === undefined ? null : memory.privateBytes * 1024 })))
  if (process.platform !== 'linux') return metrics
  for (const item of metrics) {
    try {
      const rollup = readFileSync(`/proc/${item.pid}/smaps_rollup`, 'utf8')
      item.pssBytes = Number(rollup.match(/^Pss:\s+(\d+) kB$/m)[1]) * 1024
    } catch (e) { item.pssError = e.code ?? e.name }
  }
  return metrics
}
