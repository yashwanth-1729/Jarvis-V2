# SIDS

**Sync for apps that have no backend.** End-to-end encrypted, works offline, and any storage will do: a bucket, a GitHub repository, a WebDAV server, a shared folder, a USB stick.

```ts
import { IndexedDbDisk, Records, S3Store, Space } from '@jarvis-oss/sids'

const store = new S3Store({ url, region, accessKeyId, secretAccessKey })
const disk = await IndexedDbDisk.open('my-app')
const { space, recoveryCode } = await Space.create({ store, disk, name: 'Laptop' })

const notes = new Records(space, 'notes')
await notes.put('today', { title: 'Plan', body: 'Call mum at six' }) // saved here, now
await space.sync()                                                    // and there
```

On the second device, `Space.join({ store, disk, name: 'Phone', recoveryCode })`. That is all the setup there is.

## When to use it

- **An app without a server.** Desktop tools, browser extensions, mobile and open-source apps that should sync between a person's devices. The data lives in storage the user already has. You run nothing, pay nothing and hold nobody's data.
- **Secrets shared by a small team.** [`examples/sids-env.ts`](examples/sids-env.ts) is a complete tool for `.env` values. When someone leaves, remove their laptop.
- **Places with a poor network, or none.** Two sites can exchange a USB stick: the files on it are the protocol.
- **Several people in one document,** through [Yjs](https://yjs.dev): `bindYjs(Y, space, 'doc', ydoc)`.

`space.live()` keeps a device in step by itself: at once after an edit, often while others are busy, seldom when nothing happens.

Do not use it for large or public data, or where a server must check or query the content. If you are happy to run a server, a server-based sync engine will feel faster: SIDS notices changes by looking, not by being told.

## Why not something else?

| | What it does better | What SIDS adds |
|---|---|---|
| **Google Drive, Dropbox** | Large files, sharing, no setup | They hold the keys. Two edits to one ordinary file usually become two files |
| **Firebase, Supabase** | Queries, rules checked by a server, instant updates | They need a backend, and it can read the data |
| **[Syncthing](https://docs.syncthing.net/users/untrusted.html)** | Whole folders, straight from device to device | Merging inside a file. Devices need not be on at the same time. Syncthing's encrypted, untrusted devices are still marked beta |
| **[Evolu](https://www.evolu.dev), [Jazz](https://jazz.tools)** | More mature, faster, richer data | They sync through a server that speaks their protocol. SIDS needs only storage that can list, read, create and delete |
| **[Keyhive](https://www.inkandswitch.com/project/keyhive/)** | Finer permissions, groups within groups | Still a research project, and worth watching |

## What it promises

1. An edit disappears only when someone who could see it replaced it.
2. All devices that have the same files show the same thing.
3. The storage cannot read, change or forge anything, and what it loses is put back.
4. A removed device reads nothing written after its removal.
5. A stolen device cannot silence, crash or mislead the others for good: remove it, and what it signed no longer matters.

[PROTOCOL.md](PROTOCOL.md) explains how, and lists the limits. [FLAWS.md](FLAWS.md) shows what was wrong with version 1.

## No storage at hand?

`serve` turns any store into a small web service, as a plain `Request` to `Response` function, and `WebStore` talks to it. It holds no keys and cannot read anything:

```ts
import { ForgetfulStore, serve } from '@jarvis-oss/sids/stores/web'
export const GET = serve(new ForgetfulStore()) // also PUT and DELETE
```

`ForgetfulStore` keeps files in memory and loses them on every restart. The devices put them back. [voidbyte.tech/sids/room](https://www.voidbyte.tech/sids/room) runs on it.

## Try it

```bash
npm install
npm test            # the promises, one by one
npm run sim         # 1,000 simulated histories full of accidents
npm run versus      # version 1 and version 2 through the same accidents
npm run bench       # how much work the storage has to do
npm run speed       # what a person waits for
```

## Status

Alpha. 77 tests pass, and 24,000 simulated histories of 120 steps each hold. The WebDAV adapter has been run against Apache 2.4. S3 and GitHub have been run against stand-in servers that follow the documented behaviour, and against the real GitHub only listing and reading. No independent cryptographer has reviewed it. JARVIS still uses version 1.
