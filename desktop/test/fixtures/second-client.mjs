#!/usr/bin/env node
// Second client for the two-client check: a separate Node process with its own
// in-memory state, using the same Etebase JS library as the web app. Fixture
// accounts only.
//   node second-client.mjs signup|find|edit|status-proof ...
//   signup <server> <email>
//   find   <server> <email> <text>        prints matching decrypted SUMMARY lines
//   edit   <server> <email> <from> <to>   replaces <from> in the event's SUMMARY
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { HOSTED_SYNC, SYNC_A } from './origins.mjs'

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')
const CALENDAR = 'etebase.vevent'

const [command, server, email, a, b] = process.argv.slice(2)

if (![HOSTED_SYNC, SYNC_A].includes(server)) throw new Error('Second client requires the sync A fixture')
const password = readFileSync(0, 'utf8').trim()
if (!password) throw new Error('Supply the fixture password on stdin')

async function events(account) {
  const manager = account.getCollectionManager()
  const out = []
  const collections = await manager.list(CALENDAR)
  for (const collection of collections.data) {
    const items = await manager.getItemManager(collection).list()
    for (const item of items.data) {
      if (item.isDeleted) continue
      out.push({ collection, item, content: await item.getContent(Etebase.OutputFormat.String) })
    }
  }
  return { manager, out, collections: collections.data }
}
const summary = (ics) => (ics.match(/^SUMMARY[^:]*:(.*)$/m) ?? [])[1]?.trim() ?? null

if (command === 'signup') {
  const account = await Etebase.Account.signup({ username: email, email }, password, server)
  const manager = account.getCollectionManager()
  const collection = await manager.create(CALENDAR, { name: 'Fixture calendar', color: '#10b981' }, '')
  await manager.upload(collection)
  await account.logout()
  console.log(JSON.stringify({ ok: true }))
} else if (command === 'status-proof') {
  const account = await Etebase.Account.login(email, password, server)
  const result = await fetch(server + '/api/v1/billing/status-proof/', {
    method: 'POST', headers: { Authorization: 'Token ' + account.authToken },
  })
  if (!result.ok) throw new Error('Fixture proof request failed: ' + result.status)
  console.log(JSON.stringify(await result.json()))
  await account.logout()
} else if (command === 'find') {
  const account = await Etebase.Account.login(email, password, server)
  const { out } = await events(account)
  const matches = out.map(({ content }) => summary(content)).filter((s) => s && s.includes(a))
  await account.logout()
  console.log(JSON.stringify({ ok: true, matches }))
} else if (command === 'edit') {
  const account = await Etebase.Account.login(email, password, server)
  const { manager, out } = await events(account)
  const hit = out.find(({ content }) => summary(content)?.includes(a))
  if (!hit) { console.log(JSON.stringify({ ok: false, reason: 'not found' })); process.exit(1) }
  const itemManager = manager.getItemManager(hit.collection)
  await hit.item.setContent(hit.content.replace(/^(SUMMARY[^:]*:)(.*)$/m, (_m, k, v) => k + v.replace(a, b)))
  await itemManager.batch([hit.item])
  await account.logout()
  console.log(JSON.stringify({ ok: true }))
} else {
  console.error('usage: second-client.mjs signup|find|edit|status-proof <server> <email> ...')
  process.exit(2)
}
