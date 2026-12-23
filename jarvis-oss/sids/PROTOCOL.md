# SIDS 2: how it works

**A space is a growing set of files that cannot be changed. Syncing makes two sets equal: fetch what I lack, create what the store lacks.** Everything else follows from that.

## What the storage must do

Four things: list, read, create a file only if it does not exist, delete. It never needs to replace a file, so no two devices ever compete for one.

## The files

```
<space>/m/<hash>            the owner adds or removes a device
<space>/d/<device>/<n>      the n-th batch of edits from one device
<space>/d/<device>/<n>c     a checkpoint: everything still alive from batches 1 to n
```

Only a device writes into its own folder. Each batch is signed (Ed25519), sealed (AES-256-GCM) and contains the hash of the batch before it. Its contents are padded (Padmé), so sizes say little. The part the store can read holds the device id, the number, the previous hash, wrapped keys and removals. Names, kinds of data, record ids, deletions and what a device has seen are all inside the sealed part.

## Who may take part

- **The recovery code** (160 random bits, with a checksum against typing mistakes) yields the owner's keys. It can add and remove devices and read everything. No device stores it. The name of a space is a hash of the owner's public keys, so nobody else can sign for it.
- **Each device** has its own Ed25519 and X25519 keys, and an id that is a hash of its public keys.
- **Letting a device in** without giving it the recovery code: it shows a ticket (its id and a one-time secret), and someone with the code types or scans it.
- **Content keys** are random and wrapped for each device and for the owner (X25519, HKDF, AES-GCM). The maker signs each key together with the list of devices it was kept from. A batch must be sealed with a key that every removed device was kept out of. If there is no such key, the writer makes one. No device is in charge of this, so removing two devices from two places at once works.
- **A second secret** is mixed into every wrapped key. It comes from the recovery code, every device knows it, and it never passes through the storage. X25519 may fall to a quantum computer one day, and a storage can keep files until then. Without the second secret they still do not open. WireGuard's pre-shared key does the same.
- **Removal** comes with a list, signed by the owner: exactly which files of that device still count, each by name and hash. A device that had already seen more of its work signs a longer list, and the longest wins. So nothing the removed device says or signs later makes a difference, and all devices end up with the same bytes. Removals are repeated inside the other devices' files, so a storage cannot hide one from somebody without hiding those files too.

## Order without clocks

Every batch states how many batches of each other device its author had seen: a version vector. From this alone:

- **Did A know about B's edit?** If yes, A's edit replaces it. If not, both are kept, and the app is told. No clock is involved.
- **Is something missing?** A batch is shown only when everything it builds on is there (causal consistency). If the store keeps a file back, the next file that mentions it gives it away.
- **Same history?** Two devices can compare a nine-digit fingerprint.

`Records` merges field by field on these rules. The merge gives the same result in any order. Text that several people type in at once can be carried as a Yjs document.

## Crashes

A batch is saved on the device's own disk before it is uploaded. After a crash, the same bytes are uploaded again. Either the file is not there yet, or it is there and identical.

## A store that misbehaves

| It tries to | What happens |
|---|---|
| read the data | It sees sealed files, their rough size, which device wrote them and when |
| change a file | The signature fails. The file is refused, and `audit()` puts the original back |
| swap or rename files | Each file states where it belongs, inside the signature |
| delete files or go back to an old state | Any device that has the files uploads them again |
| keep a file back | Noticed as soon as another file mentions it |
| show different devices different histories | It must keep them apart forever. The first shared file, or comparing fingerprints, reveals it. This is fork consistency, from SUNDR (Li et al., OSDI 2004) |
| refuse to work | Nothing helps against that, but no data is lost, and `moveTo()` continues with another store |

## A thief who holds a device

A stolen device is worse than a bad storage. It has genuine keys, and it can sign anything. The rule for everything that arrives: **a signature says who wrote something, never that it is true.** `tests/thief.test.ts` plays this enemy.

| It tries to | What happens |
|---|---|
| plant a key in someone else's name, to read on after its removal | Only keys signed by their maker are used for sealing |
| claim to have seen batches that do not exist | The others report who says so, and pause rather than reuse a number. Once the device is removed, its claims count for nothing |
| sign files of a shape no honest device writes | Refused as a whole, the same way on every device. An edit an app cannot understand is reported and skipped |
| rewrite its own past in a checkpoint | Devices that know the past compare, refuse the checkpoint and put the originals back |
| leave junk under other names | Never mistaken for the real thing: names prove nothing, only contents do. `audit()` clears it away |
| tell two devices two different stories | Possible while it is a member, about its own edits only. `audit()` names it, and after the removal one story counts for all |

## Speed

Measured on an Apple M5 laptop with `npm run speed`:

| | |
|---|---|
| Save 5,000 notes, one call each | 7 ms |
| Send them in one sync | 9 ms and one upload |
| Open an app with a history of 1,000 files | 25 ms |
| Look for news when there is none | 1 request |

An edit is saved and shown at once, without waiting for the network. After that, distance is what counts, so the number of times a device has to wait for the storage, one answer after another, is kept low:

| | Waits |
|---|---|
| Nothing new | 1 |
| Send an edit | 2: look, then create |
| Receive an edit | 2: look, then read |
| Join a space | 3: look, read everything at once, create |

Two faster choices were left out on purpose. Sending could take one wait instead of two, by not looking first. But a device that has not looked may not know that another one was removed, and would write something the removed one can still read. And files could be compressed before they are sealed. But then their size would say something about their content.

## How it is tested

`tests/sim.ts` is a simulator in the spirit of FoundationDB's. From one number it creates a whole history: devices edit, sync, lose power in the middle of any call, restore old backups, join and get removed, while the store lags, fails, and hides, loses, damages and invents files. In a third of the histories one device is a traitor that signs lies with genuine keys. Then it checks that all devices agree, that an edit is gone only if someone who could see it replaced it, that nothing forged was accepted, and, at the moment each file is sealed, that no removed device holds a key that opens it. The bookkeeping for the second rule knows nothing about vectors or files: it only watches the screens. Any seed can be replayed exactly.

Writing it was worth more than any other test. It found more than two dozen mistakes in drafts of version 2 that all hand-written tests had missed, some of them only once in several thousand histories.

## Limits, stated plainly

- **Traffic is visible.** The store sees how many devices there are, when they sync and roughly how much.
- **The newest file can be held back unnoticed** until some other file mentions it, or fingerprints are compared. No protocol without a second channel can avoid this.
- **A stolen recovery code is a stolen house key.** There is no way to change the locks from inside, so make a new space and copy the data over. A lost code is less bad: the devices go on working, but none can be added or removed.
- **Removing a device does not make it forget.** It keeps what it had already read. Its access to the storage itself (a token, a password) must be withdrawn there.
- **An old backup plus an unlucky store.** If a device is restored from an old backup while the store hides or has lost that device's newest files, or a thief has deleted files that only this device had seen, it can sign a second history or miss something it once knew. Others notice and refuse it. The remedy is to remove the device and add it again.
- **A file that is gone from the store and from every remaining device is gone.** Edits that build on it stay hidden, and `sync()` keeps reporting it.
- **Creating a file only if it is new** is exact on S3 and GitHub. Apache's WebDAV looks and writes in two steps, so two copies of the same device that write within the same few milliseconds could both believe they won. `audit()` reports that.
- **On GitHub, deleted files stay in the git history**, sealed.
- **It is for people and small teams.** Every device holds all the data, and each sync lists all files. It is not a database for millions of rows.
- **It has not been reviewed by an independent cryptographer.** The building blocks are the platform's own, but the way they are combined deserves a second pair of eyes before anyone's safety depends on it.
- **Needs a recent runtime** with Ed25519 and X25519 in Web Crypto. Older browsers get a clear error.
