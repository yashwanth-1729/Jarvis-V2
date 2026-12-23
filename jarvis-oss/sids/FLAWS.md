# What was wrong, and how it was found

## Version 1

Version 1 is the engine in [`../sldt`](../sldt). It passes all of its own tests. Each problem below was reproduced by running that engine unchanged, before version 2 was written. Every one of them is now a test in [`tests/v1-flaws.test.ts`](tests/v1-flaws.test.ts).

| | What happens | Why |
|---|---|---|
| 1 | Text typed while a sync is running is erased, or stays on one device forever while that device believes it is synced | The engine reads a note, waits for the network, then writes its old copy back |
| 2 | A device that dies between saving a note and saving the list locks every other device out: the note cannot be read, and any device that edits it can never sync again | A note and the list that describes it are two separate writes |
| 3 | An app killed during its very first sync can never sync again | It retries as if its own half-finished upload did not exist |
| 4 | Deleting one file, the list, resets rollback protection and hides all other notes from new devices | A missing list is treated as a brand new account |
| 5 | A store can show two devices two different histories. When they meet again, one side's notes are dropped, and that device still says "synced" | Only the version number is checked |
| 6 | The hash chain in the list is written but never read, so it protects nothing | The check was never implemented |
| 7 | When two devices edit one note, one edit disappears and the app is not told | Last writer wins, silently |
| 8 | Two tabs, or a restored backup, overwrite each other | Ties are broken by device id, and both have the same one |
| 9 | Losing a harmless race is reported as a corrupted note | The retry compares its own new file with the old list |
| 10 | Edits are only in memory until the next sync. Closing the tab loses them | Nothing is saved when an edit is made |
| 11 | Pairing with a second account on one computer opens it with the first account's notes inside | One fixed database name |
| 12 | Anyone who can see the storage can read, without a key, how many notes there are, their type, how often each was edited and which were deleted | The list is signed but not encrypted |
| 13 | 1,000 notes take 1,001 uploads, every edit uploads the whole list, and the list passes GitHub's 1 MB limit for this endpoint at roughly 6,400 notes, deleted ones included | One file per note, plus one list of everything |

There was also no way to remove a lost phone: every device holds the same secret.

## One cause

Nearly all of these come from a single decision: **several devices rewrite the same files.** That needs locks, retries and a central list, and each of those has moments where a crash or a race does damage. Version 2 removes the decision instead of patching the moments. See [PROTOCOL.md](PROTOCOL.md).

## Version 2, attacked by a thief

The first draft of version 2 stood up to any storage. Then it was attacked by a device: a stolen phone, opened up, with genuine keys and software of its own. Of the first 21 attacks, 10 worked:

| | What the thief could do | What stops it now |
|---|---|---|
| 1 | Plant a key in another device's name before being removed, and read everything written afterwards | The maker signs each key |
| 2 | Claim to have seen batches that do not exist, and silence every other device, even after its removal | Claims are worked out afresh, and only from devices that are still in |
| 3 to 7 | Sign a list, an empty edit, a strange name, a file without a vector, or broken key data: every other device failed on every sync, and the owner could not even remove the thief | Shapes are checked before anything is used, and one bad edit cannot stop the rest |
| 8 | (With the storage) hide its removal from one device, which went on sealing files for it | Removals travel inside other devices' files |
| 9 | (The storage alone) invent a file under a device's name, and silence that device even after moving to another storage | A name in a listing proves nothing |
| 10 | Win every tie between simultaneous edits by claiming a huge counter | The counter is gone. How late an edit is follows from what its author had seen |

Trying to fix these brought up more: a checkpoint that rewrites the thief's own past, junk that made a device delete its own files, two honest devices that ended up with different truths. The last one led to the rule that the owner signs the exact list of a removed device's files that still count. The simulator then got a traitor of its own and found about twenty more mistakes, the rarest of them once in 20,000 histories.

All of them are tests in [`tests/thief.test.ts`](tests/thief.test.ts).

## Side by side

`npm run versus` puts both engines through the same histories: three devices that edit, sync, keep typing while syncing and sometimes lose power, on a store that is perfectly honest and reliable.

| 1,000 histories each | Version 1 | Version 2 |
|---|---|---|
| Working at the same time: edits lost silently | 25% | 0 |
| Working at the same time: a device ends up stuck | 12% of histories | 0 |
| One careful person, always syncing before and after typing: edits lost silently | 3% | 0 |
| The same careful person: a device ends up stuck | 30% of histories | 0 |

The histories are fixed, but encryption is random, so version 1's numbers move by about one point between runs. Version 2's stay at zero.

`npm run bench` counts the work for the storage, with 1,000 short notes:

| | Version 1 | Version 2 |
|---|---|---|
| First upload | 1,002 requests, 1,520 KB | 3 requests, 233 KB |
| A second device joins | 1,001 requests, 1,520 KB | 5 requests, 234 KB |
| Send one edit | 4 requests, 246 KB | 2 requests, 0.7 KB |
