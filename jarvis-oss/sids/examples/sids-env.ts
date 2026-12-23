#!/usr/bin/env node
/**
 * sids-env: share a team's secrets (.env values) through storage the team
 * already has. No server, and the storage learns nothing. A complete, useful
 * program in one file, to show what building on SIDS looks like.
 *
 *   sids-env init   --store ./shared --name "Asha's laptop"
 *   sids-env ask    --store ./shared --space <id> --name "Ravi's laptop"
 *   sids-env approve <ticket>             (needs the recovery code)
 *   sids-env set DATABASE_URL=postgres://...
 *   sids-env list | get KEY | unset KEY | import .env
 *   sids-env run -- npm start             (runs a command with the values set)
 *   sids-env devices | revoke <device id> | check
 *
 * --store takes a folder, github:owner/repo (token in GITHUB_TOKEN),
 * s3:https://bucket... (keys in the usual AWS_ variables) or webdav:https://...
 * (WEBDAV_USER, WEBDAV_PASSWORD). --home says where this device keeps its copy.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { FolderDisk } from '../src/disks/folder.ts'
import { GitHubStore, Records, S3Store, Space, WebDavStore, type Store } from '../src/index.ts'
import { FolderStore } from '../src/stores/folder.ts'

const cut = process.argv.indexOf('--')
const { values: opt, positionals } = parseArgs({
  args: process.argv.slice(2, cut < 0 ? undefined : cut),
  allowPositionals: true,
  options: { store: { type: 'string' }, home: { type: 'string', default: join(homedir(), '.sids-env') }, name: { type: 'string', default: `${userInfo().username}'s computer` }, space: { type: 'string' } },
})
const [command = 'help', ...rest] = positionals
const env = (name: string) => process.env[name] ?? fail(`set ${name} first`)
const fail = (why: string): never => {
  console.error(why)
  process.exit(1)
}

function storeFrom(where: string): Store {
  const [, kind, what] = /^(github|s3|webdav):(.+)$/.exec(where) ?? [null, 'folder', where]
  if (kind === 'github') return new GitHubStore({ repo: what, token: env('GITHUB_TOKEN') })
  if (kind === 's3') return new S3Store({ url: what, region: process.env.AWS_REGION ?? 'us-east-1', accessKeyId: env('AWS_ACCESS_KEY_ID'), secretAccessKey: env('AWS_SECRET_ACCESS_KEY'), sessionToken: process.env.AWS_SESSION_TOKEN })
  if (kind === 'webdav') return new WebDavStore({ url: what, user: process.env.WEBDAV_USER, password: process.env.WEBDAV_PASSWORD })
  return new FolderStore(resolve(what))
}

const home = resolve(opt.home)
const settings = join(home, 'settings.json')
const recoveryCode = async () => {
  if (process.env.SIDS_CODE) return process.env.SIDS_CODE
  const io = createInterface({ input: process.stdin, output: process.stdout })
  const code = await io.question('Recovery code: ')
  io.close()
  return code
}
const pretty = (id: string) => id.toUpperCase().replace(/(.{4})(?=.)/g, '$1-')
const plain = (id = '') => id.toLowerCase().replace(/[^0-9a-z]/g, '')

if (command === 'help') {
  console.log(readFileSync(import.meta.filename, 'utf8').split('*/')[0].split('\n').slice(2, -1).map((l) => l.replace(/^ \* ?/, '')).join('\n'))
  process.exit()
}

const beginning = command === 'init' || command === 'ask' || command === 'join'
if (beginning) {
  if (existsSync(settings)) fail(`this device is already set up in ${home}`)
  mkdirSync(home, { recursive: true, mode: 0o700 })
}
const where = beginning ? (opt.store ?? fail('say where with --store')) : existsSync(settings) ? (JSON.parse(readFileSync(settings, 'utf8')).store as string) : fail('not set up yet: use init or ask')
const store = storeFrom(where)
const disk = await FolderDisk.open(join(home, 'data'))
const base = { store, disk, name: opt.name }

let space: Space
if (command === 'init') {
  const made = await Space.create(base)
  space = made.space
  console.log(`Recovery code. Write it on paper, it is shown only now:\n\n  ${made.recoveryCode}\n\nSpace: ${space.id}`)
} else if (command === 'ask') {
  space = await Space.request({ ...base, space: plain(opt.space) || fail('say which space with --space') })
  console.log(`Someone with the recovery code has to let this device in, with this ticket:\n\n  ${space.ticket}\n\nSend it to them directly, not through the shared storage.`)
} else if (command === 'join') {
  space = await Space.join({ ...base, recoveryCode: await recoveryCode() })
  console.log('Joined.')
} else space = (await Space.open(base))!
if (beginning) writeFileSync(settings, JSON.stringify({ store: where.includes(':') ? where : resolve(where) }))

const secrets = new Records<{ value: string }>(space, 'env')
/** Syncing is allowed to fail: offline, this device simply works with what it has. */
const sync = async () => {
  try {
    const r = await space.sync()
    if (r.status === 'member') for (const t of r.trouble) console.error(t.kind === 'forged' ? `! refused a damaged or forged file: ${t.path} (${t.why})` : t.kind === 'hidden' ? `! the storage is keeping something back, or is late` : t.kind === 'locked' ? `! a file is locked: ${t.path}` : `! ${pretty(t.device)} wrote something this version cannot read`)
    if (r.restored) console.error(`(put back ${r.restored} file${r.restored > 1 ? 's' : ''} the storage had lost)`)
    if (r.status !== 'member') console.error(r.status === 'removed' ? '! this device was removed from the space' : '(not approved yet)')
  } catch (e) {
    console.error(`(offline: ${(e as Error).message})`)
  }
}

let exit = 0
await sync()
switch (command) {
  case 'init':
  case 'ask':
  case 'join':
  case 'sync':
    break
  case 'set': {
    for (const pair of rest) {
      const at = pair.indexOf('=')
      if (at < 1) fail(`write it as KEY=value: ${pair}`)
      await secrets.put(pair.slice(0, at), { value: pair.slice(at + 1) })
    }
    await sync()
    break
  }
  case 'import': {
    for (const line of readFileSync(rest[0] ?? '.env', 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([\w.]+)\s*=\s*(.*?)\s*$/.exec(line)
      if (m) await secrets.put(m[1], { value: m[2].replace(/^(["'])(.*)\1$/, '$2') })
    }
    await sync()
    break
  }
  case 'unset':
    for (const k of rest) await secrets.delete(k)
    await sync()
    break
  case 'get':
    console.log(secrets.get(rest[0])?.value ?? fail(`${rest[0]} is not set`))
    break
  case 'list':
    for (const [k, v] of secrets.all()) {
      console.log(`${k}=${v.value}`)
      const other = secrets.conflicts(k).value?.slice(1)
      if (other) console.log(`  also set at the same time, to: ${other.join(', ')}. Set it again to decide.`)
    }
    break
  case 'run': {
    const [cmd, ...args] = cut < 0 ? fail('write the command after --') : process.argv.slice(cut + 1)
    await space.close()
    exit = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...Object.fromEntries(secrets.all().map(([k, v]) => [k, v.value])) } }).status ?? 1
    break
  }
  case 'devices':
    for (const d of space.devices()) console.log(`${pretty(d.id)}  ${d.name}${d.me ? ' (this one)' : ''}${d.removed ? '  REMOVED' : ''}`)
    break
  case 'approve':
    await space.approve(await recoveryCode(), rest[0] ?? '')
    console.log('Approved.')
    break
  case 'revoke':
    await space.revoke(await recoveryCode(), plain(rest[0]))
    console.log('Removed. It can read nothing written from now on. Change any secret it already knew.')
    break
  case 'check': {
    const { repaired, forked } = await space.audit()
    for (const p of repaired) console.log(`repaired ${p}`)
    for (const d of forked) console.log(`device ${pretty(d)} has two histories: remove it and add it again`)
    console.log(`${repaired.length ? 'Repaired.' : 'Everything matches.'} Fingerprint ${await space.fingerprint()} (the same on every device that is up to date)`)
    break
  }
  default:
    fail(`unknown command: ${command}`)
}
await space.close()
process.exit(exit)
