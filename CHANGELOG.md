# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.20.0] - 2026-12-25

### Added

- `journalEventSql(alias)`: what an audit event of the journal is, null for a row's own change, as SQL. A list of the
  journal leaves out the types its program does not show.

### Changed

- Data's schema is version 10: `data_journal_time_idx` also holds the event's type, so such a list is read and counted
  from the index alone. A journal of 1.4 million entries is brought up in 2 seconds; writing is as fast as before.

## [2.19.0] - 2026-12-24

### Fixed

- `createUndoStack`: "Geri al" of a step that also wrote a content table (a file's first kept print writes its look and
  logo) threw a `TypeError` where it has a `DataError` to say why, or an undo to do. Content rows stay; the step's other
  rows are taken back or refused as before.

### Added

- An `op` request may ask for its tables as a file (`sheet: { format, at }`): the spreadsheet is built in the data
  process and its bytes come back in the tables' place, so a long list no longer holds the program's window. An answer
  without tables there comes back as it is.

## [2.18.1] - 2026-12-24

### Fixed

- A backup an earlier version took, refused by a program that started its schema over (1.x in 2.0.0), said it was of
  a newer version and asked for an update. It now says it is of an earlier version and does not open here
  (`OLDER_BACKUP`, `texts.olderBackup`). A newer version's backup says what it said.

## [2.18.0] - 2026-12-23

### Added

- `buildXlsx`, `writeXlsx`, `exportTables`: a table longer than an Excel sheet (1 048 576 rows with the
  headings) goes on in the next sheet, `<name> (2)`, under the same headings. The file Excel refused to open
  whole is now complete.

### Changed

- The parts of a workbook become bytes in pieces: a long, wide list no longer meets the longest string
  JavaScript holds, and less memory is used while the file is written.

## [2.17.1] - 2026-12-23

### Fixed

- Of two backups taken in the same second, the later one is listed first; the older one was, and "the
  newest backup" brought back what was there before the last records.

## [2.17.0] - 2026-12-22

An encrypted file holds far more, and needs less memory. A plain file is written as before.

### Added

- Journal entries older than 90 days are packed at rest into compressed blocks (`packJournal`,
  `data_journal_pack`): about 50 bytes an entry instead of about 800. The hash chain goes through the
  blocks; `journal.read`, `changedRows`, `verify` and `redact` do too. `packedEntries` reads them.
- `journal.read({ since, reason })`.
- `createDataHost({ takenWhenFull })`: the channels whose writes a full encrypted file still takes, such as
  the day's start and a destruction's first step.
- `{ type: "capacity" }`: how full an encrypted file is and how many months the room lasts (`DataCapacity`).

### Changed

- A copy of an encrypted file is written and read in parts, not as one block of memory. Files and
  backups of 2.16 and earlier open; an earlier version refuses a file of 2.17 (`SCHEMA_TOO_NEW`) and leaves
  it as it is.
- `DATA_TOO_LARGE` says what to do: destroy files past their retention, or call support.

### Fixed

- A full encrypted file could not be opened: what the program writes at a start was refused as growth, and
  so was a destruction that would have made room. Both are taken now, and so is the host's own work at rest and
  at the close.
- A full disk no longer keeps the program from opening: `markOpened` of the company registry and the host's
  open marker are let go (`ENOSPC`). A write is still refused with `DISK_FULL`.

## [2.16.0] - 2026-12-22

### Added

- An index of the journal by table and time (`data_journal_time_idx`, schema version 9): the program's journal
  of a week read all of it. With 500,000 entries its count falls from 335 to under 1 ms and its page
  from 441 to under 1 ms; a year's from 446 to 5 and from 485 to 30. The index is made once as the file
  is opened (0.7 s at 500,000 entries, 26 MB); an entry's own write takes about 0.01 ms more.
- A file that may not be written and lacks only this index is opened as it is.

## [2.15.1] - 2026-12-22

### Fixed

- A transaction whose end is refused (a deferred foreign key, as when the sample data goes while a
  record of the user's own leans on it) is undone. It was left open: the refused work stayed visible,
  and everything written after it was lost when the program closed.

## [2.15.0] - 2026-12-22

### Added

- `deleteFromSearchIndex(all, sql, ...params)`: the one way a package
  takes rows out of an FTS5 table made with `contentless_delete`. Such a delete may leave the
  connection's last rowid past 2^53, and on Node 26 node:sqlite then throws for it and for the next
  write that inserts nothing.

### Changed

- `createSearchIndex` asks only for the connection's `all`; a caller that gives `run` too still fits.

## [2.14.0] - 2026-12-22

### Added

- `wireRows(rows, { withTime })`, and the same option on the import file store's `rows`: a column of
  real date-time cells keeps its times (`2026-03-05T14:30:00`, midnight and the day's end too), a
  column of times alone gives `14:30:00`. `wireCell` cut every date cell to its day, so a toll
  file's hours were lost. Nothing changes where the times are not asked for.

## [2.13.0] - 2026-12-22

### Added

- `Database.connection`: the connection for a data context and the packages' services, every statement
  prepared once and reused (the 500 used last). Over `raw` each query prepared its text again, which was
  nearly half of a bulk change's time.

## [2.12.0] - 2026-12-22

### Added

- `createBackupService({ dataKey })` may answer null while the computer has no key (a damaged data file and
  an emptied key store): `listSound` then names the backups that ask for their code, `inspect` and
  `restore` open one with it, and `inspect().dataKey` is the key it opened with.

### Fixed

- An encrypted data file whose first bytes are gone (a zeroed sector, an empty file) was "not encrypted"
  and a restore over it failed. It is damaged now, like any other damage; only a plain SQLite file is
  "not encrypted". A journal of another key whose copy is lost is damage too: no code can open it.

## [2.11.1] - 2026-12-22

### Fixed

- A program that ended in the middle of a backup left its working copy (`.kopya-….db`, as large as the
  data) or half archive in the backup folder for good. They were never listed or restored; now they are
  removed at the next automatic backup's turn (at the start) and before the next backup: only files with
  this module's names, from before the process and untouched for a minute.

## [2.11.0] - 2026-12-22

### Added

- A backup says what it lacks: `BackupEntry.missing`, `BackupSettings.missing`, `inspect().missing` and
  the manifest's `missingAttachments` name every file the data refers to that did not get in.
- `createDataHost({ attachments })` also takes `AttachmentRef`s: a file with the name the user knows
  (`label`), or one that is made again when it is gone (`isDerived`).
- `createBackupService().listSound(limit?)`: the newest backups that would restore, read whole, from the
  backup folder and the second one: what to offer in place of a damaged file.
- The request `check-copy`, and `isChecked` on `replace-with`.
- `createDataHost({ checkCandidate })`: what the engine refuses a file for (a newer program's tables), asked
  of a backup's database while the data is still in place.
- `BackupError` code `UNREADABLE_BACKUP` (a drive taken out); a zip cut short is `DAMAGED_BACKUP` with a
  sentence of its own instead of "not a backup".

### Changed

- `isSafeAttachmentName` accepts a plain file name of any type. Word, Excel, text and XML files were left
  out of a backup without a word where a program gave no check of its own.

### Fixed

- A restore writes the attachments before it replaces the data, so a full disk or a damaged part leaves
  everything as it was. They were written after it.
- A newer or damaged backup is refused before the safety copy is taken.
- A full disk or a drive taken out while a backup is unpacked is named as such, not as a damaged backup, and
  a target that cannot be opened no longer ends the process.
- An encrypted attachment that does not open is left out and named. It went in, and the whole backup was
  then refused at its restore.
- A data file a power cut left empty is taken for damage when there are backups; it opened as a new, empty
  database.
- The sentences that sent the user to "Ayarlar › Veri ve yedek" name the section as it is: Yedekleme.

## [2.10.0] - 2026-12-22

### Added

- `DestroyedRecord.anonymized`: the columns emptied when a destroyed record's row stayed, null when
  it was deleted, so a restore's disposal is repeated the same way.
- `storeDataKey`: keeps a key with a renewed recovery code once the user has the new code, or the key
  of a data file another computer wrote.
- `OUT_OF_MEMORY` with a sentence for the user, when an encrypted file does not fit in memory.

### Fixed

- `onRestored` also named rows that had only let go of a destroyed one (`changes: { detached }`): a
  program that destroyed what it was given would have deleted a child for its parent's disposal.

## [2.9.0] - 2026-12-22

### Added

- `trim: false` on a column of a fixed-width layout (`FixedWidthColumn`): `parseFixedWidth`,
  `readSpreadsheet` and a saved import format keep the cell's spaces, for text whose places have a
  meaning (an optical form's answers). Without it cells are trimmed as before.

## [2.8.0] - 2026-12-22

### Added

- `createDataHost({ onRestored })`: after a restore, the records destroyed since the backup, to be
  destroyed again; kept on the disk until the program has taken it. Types `RestoredData`,
  `DestroyedRecord`.
- `writeCopy()` in the engine's context: an encrypted file written whole at once, without anything a
  destroyed record left (for a disposal's last step).

### Changed

- `data_journal` has a `salt` column (data schema 8). An entry's hash covers a salted digest of its
  changes and reason; entries of earlier versions verify as before.

### Fixed

- `journal.redact` (and `purgeRecord`) left the reasons of a destroyed row's entries, and a digest a
  short value could be guessed from. Both go now. The first redaction of an entry an earlier version
  wrote writes the file's chain anew once (about 7 s for a million entries) and records it as a
  `data.journal_resealed` event; a chain that was broken stays broken at the same entry.
- `purgeRecord({ anonymize })` left the old name in the `search` column and the row's version as it
  was: a search still found the person and an open form could write the old values back.
- An encrypted file's copy after a disposal could keep destroyed values in the free space of its
  pages.
- Taking two rows out of a large search index in one transaction (`createSearchIndex`: `put` of
  several known rows, `remove`) failed with "Value is too large to be represented as a JavaScript
  number", as could the next write of the same transaction.

## [2.7.0] - 2026-12-22

### Added

- An encrypted data file, for programs that keep health records: `createDataHost({ encrypted: true })`
  with a `dataKey` in `init`. The database runs in memory; the disk holds an AES-256-GCM copy and a
  journal each request is synced into before it is answered. Copies, probes, restores, resets and
  the copy before a migration work on it and are encrypted too. Without the option nothing changes.
- `createBackupService({ dataKey })`: encrypted backups; `inspect` and `restore` take a
  `recoveryCode` for a backup of another computer. `BackupError` codes `RECOVERY_CODE_NEEDED`,
  `RECOVERY_CODE_MISTYPED`, `RECOVERY_CODE_WRONG`.
- `resolveDataKey`, `createDataKey`, `renewRecoveryCode`, `unwrapDataKey`, `readRecoveryEnvelope`:
  the key in the operating system's key store and the recovery code that is printed once.
- `sealFile`, `openSealedFile`, `isSealed` for attachments; `openEncryptedCopy`.
- `createDataClient`'s `init` may be a function that resolves to the request.
- `DATA_TEXTS.encryption`; types `DataKey`, `RecoveryEnvelope`, `CreatedDataKey`, `KeyVault`,
  `ResolvedDataKey`.

## [2.6.2] - 2026-12-22

### Fixed

- The `READ_ONLY` refusal's text spoke of a subscription. It now says that the license key is not
  valid, that the records stay readable, and to contact Han Dijit.

## [2.6.1] - 2026-12-22

### Fixed

- An undo step tracked inside a transaction that was undone afterwards stayed on the stack. The
  journal numbers of its lost writes went to the next ones, so "Geri al" took back an unrelated
  later write (an untracked one included). Such a step now leaves the stack with its writes; the
  steps before it stay and can be taken back.

## [2.6.0] - 2026-12-20

### Added

- `isSampleable(table)`: whether rows of a table can be sample data. Data's own bookkeeping
  (`data_journal`, `data_sample`, `data_schema`, `data_node`, `data_legacy_map`,
  `data_legacy_origin`, `data_company_logo`) cannot.

### Fixed

- Removing the sample data left the journal's chain broken when the sample's journal entries had
  been marked as sample rows (the service engine marks every new row of a one-key table): the
  removal deleted them. `markSample` no longer marks data's bookkeeping, `countSamples` leaves an
  older version's such marks out, and `removeSampleData` drops them and keeps the entries.
- A chain an earlier removal broke is relinked once when the file opens (`createDataContext`):
  only when every gap is entries a `purge` of `data_journal` names and every entry left still
  hashes to itself; a `data.journal_relinked` event records the first relinked seq, the entries
  removed and the chain's last hash before. Any other break stays for `verify` to report.
- A number series the sample started started again at 1 with the removal even when a real record
  had drawn a number from it since, so that number was given again (a later save hit the unique
  code). `markSample` keeps a marked series' value in the journal (`data.sample_series`); the
  removal starts the series again only when no number was drawn after, and lets it count on
  otherwise. A series marked by an older version starts again only when nothing but the sample
  was inserted after its mark.

## [2.5.0] - 2026-12-20

### Added

- `data_company` keeps the address's district (`district`), province (`city`) and postal code
  (`postal_code`) and, for a sole proprietorship identified by its owner's TCKN, the owner's
  `first_name` and `last_name`: the parts GİB's UBL-TR e-invoice requires of its issuer. Schema
  step 7 adds the columns (empty on an existing company); `CompanyRow` and `CompanyInput` carry
  them.

## [2.4.1] - 2026-12-19

### Changed

- Doc comments and the `data_sample` table description name the license (D43), not a trial or a
  subscription: a read-only program is one whose license is revoked, expired or released;
  `notSampleSql` is a plain helper for a count that skips sample rows.

## [2.4.0] - 2026-12-16

### Added

- **An SVG logo** (the owner, 16 Dec 2026: Ayarlar › Firma takes PNG, JPG or SVG).
  `writeCompanyLogo` keeps an SVG (`image/svg+xml`) whose root is `<svg>` after an optional BOM,
  XML prolog, comments and doctype, and which only draws: a script, an event attribute, a
  `javascript:` or remote reference, or a foreign object refuses it (`logoNotImage`, whose text
  now names SVG). The data schema's sixth step makes `data_company_logo` anew with the wider
  check and carries a kept logo over.

## [2.3.0] - 2026-12-14

### Added

- **`createSyncServiceDispatcher`** (and `SyncServiceDispatcher`): the service bridge's
  dispatcher for the data process's `ops`, which answer at once. Same options and refusals as
  `createServiceDispatcher`; it answers the `ServiceReply` itself, and a method that answers a
  promise is a `TypeError` (its rejection is kept quiet). `isThenable` and `internalFailure`
  are exported with it.
- `DATA_TEXTS.host.internal`: the sentence of a request whose answer could not be sent.

### Fixed

- **One bad answer no longer ends the data process** (oto-servis audit DA01). An op that
  answered a promise, or an answer structured clone refuses (a function, a class instance),
  made `serveDataProcess`'s `postMessage` throw and the whole process stop. Now the data host
  answers a promise as an `INTERNAL` `ServiceError` (and keeps its rejection from ending the
  process), `serveDataProcess` sends any answer it cannot copy as the same failure (option
  `texts`), and `createDataClient` logs an `INTERNAL` failure's details (request, channel,
  reason). Only that request fails.

## [2.2.0] - 2026-12-13

### Added

- **The company's logo for printouts** (D30): `readCompanyLogo(context)` answers `{ bytes, mime }`
  (or null) in the data process, `writeCompanyLogo(context, bytes | null)` keeps a PNG, JPEG or
  WebP image (its type read from its bytes, at most `COMPANY_LOGO_MAX_BYTES`, 1 MB; anything
  else `INVALID` with `logoNotImage` or `logoTooLarge`). It lives in the new auxiliary table
  `data_company_logo` (schema step 5 of `data`), so a backup carries it. `logo_document_id`
  stays as it is.

### Fixed

- **Two backups started together no longer collide.** `createBackupService` named its
  intermediate copy by the millisecond and the backup by the second, so a second backup started
  at the same moment failed ("table … already exists") or overwrote the first. Backups now run
  one at a time, every intermediate copy (and a restore's) has a random name of its own, and a
  backup name already taken in that second is numbered (`…_2_elle.zip`).

## [2.1.0] - 2026-12-12

### Added

- **Undo steps may name a record by its UUIDv7.** `ImportRecordId` (`number | string`) is the id
  of an `ImportUndoEntry` and an `ImportSkip`; `createImportPipeline` and
  `createImportBatchStore` take any step whose `id` is one, so a package whose records are keyed
  by UUIDv7 (`@handijitcom/domain-party`'s contact import) plugs its own steps in. Batch ids stay
  whole numbers. A program that read `ImportSkip.id` as a number narrows it with `typeof`.

## [2.0.0] - 2026-12-12

Owner's decision (2026-12-12): Han Dijit desktop programs keep no "sensitive data" and no
backup password. A program's data lives on the customer's computer and in its backups; every
value, a TC kimlik no included, is a plain column like any other, and a backup is always a
plain zip file. Field encryption and the backup password are removed whole: no deprecated
names are left. [The README's migration table](./README.md#migrating-from-handijitcomdata-10)
lists each change.

### Removed

- **Sensitive columns**: `ColumnSpec.sensitive` and `TableDefinition.sensitiveColumns`, with
  `defineTable`'s checks that only existed for them (a sensitive column is text or json, a
  business key or the column it folds is not sensitive, a search field is not sensitive).
- **Digest columns**: `ColumnSpec.digestOf` and its checks (a hash of a sensitive text
  column, neither a bond nor a reference, local and nullable with its column, only in tables
  with common columns). The `hash` column type stays (content tables).
- **Field encryption** (`@handijitcom/data/sqlite`): `createFieldCipher`, `generateFieldKey`,
  `isEncryptedValue`, the `FieldCipher` type and its `digest`; the `enc:v1:` value format.
- **The field key in the context**: `DataContextOptions.cipher` and `DataContext.cipher`.
  `createStore` no longer encrypts, decrypts or makes digests, and no longer refuses a table
  without a cipher; `purgeRecord` no longer seals an `anonymize` placeholder or empties and
  rebuilds digest columns; the undo stack writes a journal value back as it is.
- **Keyed import**: `KeyedUndoEntry.sealed`; `applyKeyedRows` keeps a previous value in
  `previous` as it was and no longer refuses a sensitive key column, a digest column or a store
  that cannot seal; `undoKeyedEntry` no longer opens sealed values.
- **Open archive**: `exportDataArchive`'s `plainSensitive` option and `ArchiveColumn.sensitive`;
  `restoreDataArchive` no longer seals, opens or checks values by a sensitive label or rebuilds
  digest columns. Every value travels as the file holds it.
- **Codes and texts of field encryption**: `FIELD_UNREADABLE`, `ARCHIVE_KEY_MISMATCH`,
  `DATA_TEXTS.store.fieldUnreadable` and `DATA_TEXTS.store.archiveKeyMismatch`.
- **The backup password** (`@handijitcom/data/node`): `createBackupService`'s `password`
  option (`get`, `set`, `cost`), `setPassword`, `hasPassword`, `restore`'s `password` option,
  `inspect`'s `encrypted`, `BackupManifest.encryption` and the `BackupEncryption` type; the
  scrypt + AES-256-GCM sealing and opening of the database and attachments.
- **Codes and texts of the backup password**: `PASSWORD_REQUIRED` and `WRONG_PASSWORD` from
  `BackupErrorCode`, `DATA_TEXTS.backup.passwordRequired`, `DATA_TEXTS.backup.wrongPassword`
  and `DATA_TEXTS.backup.passwordWarning`.
- `extractArchiveEntry`'s fifth parameter, the streams a part passed through (it opened a
  sealed part).
- The `field-encryption` keyword.

### Changed

- A file 1.0.0 wrote with sensitive columns keeps its `enc:v1:` values; they now read as the
  text they are. A backup 1.0.0 sealed with a password is refused as `DAMAGED_BACKUP` by the
  full check before the swap, and the data stays as it was.
- Backups (the zip layout, the `.yaziliyor` name while written, the full check before a
  restore, the atomic swap, the safety backups before a restore or a reset, a damaged file set
  aside, the daily automatic backup), `purgeRecord` and its tombstones, the journal's SHA-256
  chain and everything else are unchanged.

## [1.0.0] - 2026-12-12

First release under the `@handijitcom` scope: previously `@handijit/data` 0.9.4, unpublished.
The five entries (`@handijitcom/data`, `/node`, `/sqlite`, `/sheet`, `/electron`) have the same
exports and signatures as 0.9.4; an archive build and this one answer the same random calls of
the pure and sheet entries identically apart from the fixes below.
[The README's migration table](./README.md#migrating-from-handijitdata) lists them.

### Changed

- **Renamed** to `@handijitcom/data`; the entries import each other by the new name.
- **Peers**: `@handijitcom/decimal` ^1.0.0 (was `@handijit/decimal` ^0.1.0) and
  `@handijitcom/tr` ^1.1.0 (was `@handijit/tr` ^1.3.0).
- **Turkish folding** comes from `@handijitcom/tr`'s `foldTurkish` (was `foldText`) in
  `searchText`, `searchWords`, `ftsQuery`, `uniqueKey` and `normalizeHeader`. Over every code
  point and a million random Turkish and Latin texts the stored `search` text, the FTS5 text,
  the unique keys and the import headers are the same; they differ only where a combining mark
  outside U+0300–U+036F appears (Cyrillic, Hebrew, Arabic and Indic marks, marks for symbols),
  which is now removed as well instead of splitting a word or staying in a key.
- **Turkish order** of the company registry and of saved import formats comes from
  `@handijitcom/tr`'s `compareTr` (was `compareTurkish`).
- The tooling comes from `@handijitcom/config`; `verify` adds a build check (each entry imports
  only what its process can load, ESM and CommonJS export the same names) and the tarball smoke
  test installs the peers from npm.

### Fixed

- `buildTree` overflowed the call stack on a chain about 50,000 records deep, and of records
  sharing an id kept only the last; it now places every record at any depth (the first of
  such records is the parent).
- `readAllPages(fetch, NaN)` asked for the same empty page forever; NaN is the default 500.
- `columnLetter(Infinity)` never returned and `columnLetter(NaN)` was `""`; a non-finite index
  is a `RangeError`.
- `canonicalJson` wrote a sparse array as invalid JSON (`[1,,2]`) and overflowed the stack on a
  value that contains itself; both are a `TypeError` now. Every other value is written as
  before, so journal hashes are unchanged.
- `defineTable` read `Object.prototype` members as columns (`search: ["constructor"]`,
  `key: ["toString"]` passed, a real column named `constructor` was refused as common);
  `missingRequired` took a required field keyed `constructor` as mapped; the service client
  threw a plain object for a failure named like an `Object` member. Own properties only.
- A store or keyed-import column named `constructor`, `toString` or `__proto__` reached SQL as
  a raw SQLite error; it is a `TypeError` naming the column.
- `purgeRecord` stored an `anonymize` placeholder for a sensitive column as plain text, after
  which every read of the row failed with `FIELD_UNREADABLE`; it is sealed like every sensitive
  value and its digest is made from it.
- `applyKeyedRows` previewed rows with digest, local or bond columns as updates that the commit
  then refused; they are refused up front with a `TypeError`.
- A `bigint` equal to the stored number counted as a change (a new version and journal entry,
  "update" in a keyed import); it is unchanged now.
- The data host left the file open and served requests, without its open marker, when the
  program's `createEngine` or `onOpen` failed on `init`; it now closes what it opened.
- A backup restore read the attachments only after the data was replaced, so a damaged
  attachment left the backup's data with the old attachments, and a plain or 1.x backup's
  damage came out as a bare `SheetError`. Every attachment is now read whole first; a damaged
  one is `DAMAGED_BACKUP` and the data stays as it was.
- `writeZip` (and so every xlsx and backup) threw a `RangeError` for a time after 2107; the DOS
  date holds at 2107.
- `writeXlsx`/`buildXlsx` wrote an invalid date or a non-finite number in a `text` column as
  `NaN.NaN.NaN`, `NaN` or `Infinity`, and `width: NaN` as `width="NaN"`; such a cell is left
  empty, and the width falls back to the estimate.

### Removed

- The `contract` step (`@handijit/program-tools`) and `vendor/`; the data contract's checks are
  the package's own unit tests.
- `test:electron` and its real-Electron app: the package has unit tests only (Electron is a fake
  passed in). The program's smoke test covers a real utility process.
- `docs/PROGRAM_MIGRATION.md`, the switch-over notes of one program to 0.1.0.
- Code no input could reach: an always-true date check in `isInstant`, the unused failure
  message fallback of `copyInThread`, the error branch of the scrypt callback (Node throws bad
  parameters synchronously), a `toLowerCase` of ids that are lower case by `isId`, and an
  unreachable `undefined` check in keyed import.

## [0.9.4] - 2026-11-14

Review findings of 0.9.3.

### Added

- **Digest columns** (data contract §13, "ayrı karma sütunla tam eşleşme"):
  `digestOf: "<sensitive column>"` on a `hash` column declares a keyed lookup digest
  (`pin_digest: { type: "hash", nullable: true, digestOf: "pin" }`). The store writes it on every
  write of that column as `cipher.digest(value, "<table>.<column>")` (null for null) and
  refuses it as input; `restoreDataArchive` rebuilds it with the file's own cipher, as it
  rebuilds folded keys and `search`, and never takes the archive's (a digest without its column
  is `ARCHIVE_INVALID`). `defineTable` refuses a digest of a column that is not sensitive text,
  a digest column that is not `hash` or is sensitive, a business key, a bond or a reference,
  one whose locality differs from its column's, or a non-nullable one over a nullable column. A
  store or restore over digest columns needs a cipher with `digest` (`TypeError`).
  `purgeRecord`'s `anonymize` empties a digest column with the column it digests (it is that
  value's too) and lists it in the `purge` entry's `anonymized`.

### Fixed

- **A keyed digest is bound to the field key, and nothing said so** (review of 0.9.3): a
  `plainSensitive` archive restored into another company file seals the sensitive values again
  under that file's key, but a digest column, plain `TEXT`, was copied as the source file's
  digest, so every PIN or fingerprint lookup there missed without an error (a plain SHA-256
  had no such trap). `FieldCipher.digest`, `createFieldCipher` and the README now say the digest
  must be made again when the key changes, and a `digestOf` column is rebuilt by the restore.
  A digest column kept by hand stays its owner's to rebuild.

### Changed

- **Size budgets: the pure entry 24 kB → 24.5 kB, `/sqlite` 37.5 kB → 38.5 kB gzip.** Measured
  24,163 B and 38,322 B with the digest columns (the check in `defineTable`; the store's,
  the restore's and the purge's handling and their documentation); 0.9.3 measured 23,908 B and
  37,347 B.

## [0.9.3] - 2026-11-14

Requests of the wave 1 packages.

### Added

- **A keyed digest in the field cipher** (data contract §13, "ayrı karma sütunla tam eşleşme";
  `domain-entry-control`'s PIN and fingerprint lookup): `FieldCipher.digest(value, context?)`,
  HMAC-SHA-256 under a key derived from the field key with HKDF-SHA-256 (RFC 5869, info
  `handijit-field-digest-v1`), 64 lower-case hex characters bound to `context`. A short PIN's
  digest can no longer be found by trying every PIN without the key. Optional on the
  `FieldCipher` type (a cipher made elsewhere still fits); `createFieldCipher` always gives it.

### Fixed

- **A ledger row renamed on an earlier restore** (data contract §11.5; `domain-sla`):
  `restoreDataArchive` refused the whole restore with `ARCHIVE_LEDGER_CHANGED` when a ledger row
  differed only by a business key the unique key rule had renamed (`<key>-<node>`), so the same
  archive could not come back and a renamed row could not go back to its node. It is now
  unchanged, as a main record already was. Both directions count, for main records too: the file
  holding `<key>-<source node>` for the archive's `<key>`, or the archive giving
  `<key>-<this node>` for the file's `<key>`; the file keeps its own key.
- **`build/` is swapped in whole** (sibling packages' tests and dependency checks failed while
  `data` rebuilt): `npm run build` writes to `build.next/` and renames it over `build/` at the
  end instead of deleting `build/` first.

### Changed

- **Size budget of `/sqlite`: 37 kB → 37.5 kB gzip.** Measured 37,347 B with the keyed digest
  and the restore's renamed keys; 0.9.2 measured 36,659 B.

## [0.9.2] - 2026-11-14

Wave 1 review fixes.

### Fixed

- **A sensitive column's previous value in a keyed import's undo step** (data contract §13):
  `applyKeyedRows` kept the decrypted value of a sensitive column a row updated in the step's
  `previous`, so the pipeline's `import_batch.undo` JSON (and every backup) held a TC kimlik no
  or a health note in plain. The value is now sealed with the store's field cipher (`enc:v1`)
  and the step's new optional `sealed` names those columns; `undoKeyedEntry` opens them again.
  A step written by 0.9.1 (plain, no `sealed`) still undoes as before. A store that
  `createStore` did not make cannot seal: a row with a sensitive column is then refused
  (`TypeError`) instead of leaking.

### Added

- **The watched folder of a saved import format** (bookkeeping engine §4 `data_import_profile`
  "izlenen klasör", `imports.watchFolder.set {folder, profileId}`): a local column
  `data_import_profile.watched_folder` (data contract §2.6: a path of this installation, never
  synced, outside the archive, no `version` change), `ImportProfile.watchedFolder`,
  `ImportProfiles.setWatchedFolder(id, folder | null)` and `watched()` (the live formats with a
  folder, of every kind). `DATA_SCHEMA_STEPS` gets step 4
  (`ALTER TABLE data_import_profile ADD COLUMN watched_folder TEXT`).

### Changed

- **Size budget of `/sqlite`: 36.5 kB → 37 kB gzip.** Measured 36,659 B with the sealed undo
  values (the store's internal sealer, the seal and open paths of `applyKeyedRows` and
  `undoKeyedEntry`) and `setWatchedFolder`/`watched()`; 0.9.1 measured just under 36.5 kB.

## [0.9.1] - 2026-11-14

Wave 1 engine requests: `engine-bookkeeping-and-finance` §7.3 (`data` row, K33, K43) and
`engine-membership-courses-and-dues` G5. The watched folder (`createWatchedFolder`) and the
import batch undo (`createImportPipeline`'s `undoBatch`) they also name were already here.

### Added

- **User grants in the company registry** (bookkeeping K33): `grants()` (the folded key of the
  sign-in name, `uniqueKey`, → company ids), `grant(userKey, companyId)`,
  `revoke(userKey, companyId)` and `listFor(userKey, { archived? })`. Kept in
  `companies.json` as an optional `grants` field (format 1 unchanged; a file without it grants
  nothing, and it is written only while a grant exists). Granting twice and revoking what was
  never granted change nothing; an unknown company throws. A malformed grant list makes the
  file damaged like any other field (its backup copy is read); folders rebuilt without a
  readable registry grant nothing.
- **`attachCompanies(db, files)`** in `/node` (data contract §6.5): company files `ATTACH`ed
  to the open connection read-only as `file:` URIs with `mode=ro`, each as
  `company_<id without dashes>`; `queryEach((schema) => sql, params?)` runs a SELECT per file
  and tags rows with `company_id` and `company_name`, joins across files work, `detach()`. A
  file that cannot be attached detaches the ones before it and throws SQLite's error.
- **Snapshot imports** (bookkeeping K43, `imports.apply` in `snapshot` mode):
  `importSnapshotTableSql(table?, batchTable?)` and `createImportSnapshotStore(db, …)` in
  `/node` keep each batch's row keys under its source; `missing(sourceKey, keys)` answers the
  rows of the latest batch of the same source that is not undone and that the new list lacks
  (an empty list is a snapshot too, so nothing is closed twice). `createImportPipeline` takes
  `snapshot: { store, keysOf }` and records the keys in the commit's transaction.
  `ImportSnapshotStore` type in the pure entry.
- **Update by key** (catalog §6 "anahtarla güncelleme", membership G5): `applyKeyedRows(store,
{ key, rows, existing?, missing?, apply, reason? })` in `/sqlite` finds each row's live
  record by one or more key columns and updates only the fields that differ, or adds a
  record; an empty key, a key repeated in the file, a key that finds two records and (with
  `missing: "error"`) one that finds none are row errors. The report fits
  `ImportReportBase` and its undo steps are plain JSON; `undoKeyedEntry(store, entry)` takes
  one back through the store and skips a record changed or deleted since. Types
  `KeyedImportOptions`, `KeyedImportReport`, `KeyedRowOutcome`, `KeyedUndoEntry`;
  `DATA_TEXTS.importer` `keyMissing`, `keyRepeated`, `keyAmbiguous`, `keyNotFound`,
  `changedSince`.
- **Key fields in a saved import profile**: `ImportProfileSettings.keyFields` (optional,
  mapped fields only; `toImportProfile({ …, keyFields })`), so a fixed-width optical, deduction
  or meter file is updated by key without the wizard's questions. A profile without it reads
  as before.
- **Twenty concurrent writers measured** (membership G5, M31): `scripts/concurrent-writes.mjs`
  sends 20 devices × 25 numbered, journaled writes through one data process queue on a file on
  disk; `npm run bench` holds the slowest write, queue wait included, to 50 ms (measured 9.6 ms,
  p95 9.1 ms) and a test checks that no write is lost (rows, gapless receipts, the journal).

### Changed

- Size budgets, measured: `/node` 26.5 kB gzip (was 24 kB; the build is 25.96 kB: grants,
  ATTACH, the snapshot store and their documentation), `/sqlite` 36.5 kB (was 34.5 kB; the
  build is 35.94 kB: update by key).
- `scripts/verify-build.mjs` lets `/node` import `node:url` (`pathToFileURL` for the read-only
  ATTACH URI).

### Not done

- **Whole-file database encryption** (membership G25, `dbEncryption`) is not in this release:
  `node:sqlite` cannot encrypt pages, so it needs a driver decision (SQLCipher or SQLite3
  Multiple Ciphers, a native build per platform and Electron ABI) written against that
  library's official documentation. See the backlog.

## [0.9.0] - 2026-11-13

Stock extraction Ö1: what the 1.x migration needs of `data` (`legacyKeyId` and `fixedId` came
in 0.8.2).

### Added

- **`mapLegacyIds` maps a shipped row to its fixed id**: a row with `fixedId` (stock extraction
  SÇ8: a seeded unit, a virtual warehouse, a ready role) writes its map row with that id, so a
  file made new in 2.0 and one moved from 1.x hold the same "Adet" on the same id.
- **`mapLegacyIds` streams**: `collect: false` builds no `Map` and answers the count, `onRow`
  sees each pair; the two statements are prepared once per connection (not per call), and a
  new pair costs one insert (a row is read back only when it was mapped before). Five million
  movements map from a paged reader in constant memory (migration review #4).
- **The origin record** (`data_legacy_origin`, one row, schema step 3, declared in
  `DATA_TABLES.legacyOrigin`): `writeLegacyOrigin(db, origin)` and `readLegacyOrigin(db)` keep
  the company id, the oldest instant, the first warehouse's instant, `stable`, the source
  program and version (stock extraction §7.2). Writing the same origin again keeps the record;
  another one throws unless `replace` says so. An old 1.x backup restored into this company, or
  a branch copy of the file, maps onto the same ids through it instead of deriving them again
  (migration review #5, §8.1); `renewNode` leaves it as it is.
- **`importLegacyJournal(context, { rows, eventPrefix, actorOf, deviceOf, targetOf? })`**: a 1.x
  `audit_log` becomes `<eventPrefix>.<action>` events (`stock.audit.approve`) in old id order,
  by the mapped user, with the device and the 1.x facts in the event and the original instant in
  `legacy_at`. An instant at or before the one ahead of it moves 1 ms after it, so the journal's
  instants only grow. The 1.x events open the chain from its first hash; entries the journal
  already held follow them, numbered and chained again. Reads `{ table }` page by page (columns
  v5 and v8 added are read when present), writes through one statement, ends with
  `journal.verify()` and undoes everything when the chain does not verify.
- **`runLegacyMigration(db, work, { onProgress, userVersion })`**: `PRAGMA foreign_keys = OFF`
  outside any transaction (a call inside one throws before anything runs), one
  `BEGIN IMMEDIATE … COMMIT`, `PRAGMA foreign_key_check` before the commit: rows found roll it
  all back and a `LegacyMigrationError` names them (`violations`). `user_version` is written in
  the same transaction; foreign keys come back on whatever happened. `work` reports
  `progress(done, total, phase)`; `onProgress` sees it with the elapsed and remaining time, at
  most every `intervalMs` (250) and on each phase's first and last step.
- **A 1.x backup is upgraded while it is restored**: `restore(path, { upgrade })` opens a
  backup whose manifest names no `schemas` into a folder of its own; when its database's
  `user_version` is at most `legacyUpTo` (21), the `gorseller/` attachments are taken out there
  too (opened with the password when sealed) and `upgrade(databasePath, { legacyAttachments,
manifest })` brings the copy up. The data is replaced only when the upgrade resolved; a
  failure leaves it as it was (its own `BackupError`, or `UPGRADE_FAILED` with the cause), and
  the folder goes either way. A 1.x backup's attachments are left to the upgrade (the document
  store), not written to the old folder. `inspect` answers `legacy` for a 1.x manifest. Without
  `upgrade` a restore is what it was.
- `BackupErrorCode` `UPGRADE_FAILED`, `DATA_TEXTS.backup.upgradeFailed`; `BackupError` keeps a
  `cause`.
- `vendor/SOURCES.md` names the commit and digest of each vendored sibling.

### Changed

- Size budgets: `/sqlite` 34.5 kB gzip (was 30 kB; the build is 34.0 kB, most of it the new
  functions' documentation), the pure entry and `/node` 24 kB (were 23.5 kB).

## [0.8.2] - 2026-11-13

### Added

- `legacyKeyId({ companyId, table, key, oldestAt, offset })` in `/sqlite`: the deterministic
  UUIDv7 of a 1.x row without an integer id (data contract §10.2, stock extraction SÇ9), the
  time field `oldestAt + offset` with the offset the caller's (never read from the key, so a
  barcode of digits keeps its id). It gives exactly the ids `@handijit/domain-product` 0.1.0 and
  `@handijit/domain-stock` 0.1.1 gave with their own copy at offset 0, and the connect packages'
  at their key's integer (backlog: "A legacy id for a 1.x row keyed by text").
- `fixedId(entity, key)` in `/sqlite`: the fixed id of a row a package ships or names by a key
  alone (stock extraction SÇ8), time 0 and `SHA-256("<entity>|<key>")`. It moves here from
  `@handijit/domain-product` 0.1.0 with the same ids, so `domain-stok`, the engines and
  `domain-hatirlatma`'s keyed ids stop carrying their own copies.

### Changed

- The `/sqlite` entry's size budget is 30 000 B gzip (was 29 500 B): the two functions take it
  to 29 505 B.

## [0.8.1] - 2026-11-12

Round 5: the checker's remaining problems with `restoreDataArchive`'s left-out rows and the
`json` column's refusals closed, each with a test that failed before the fix.

### Fixed

- **In a reference cycle the restore named the wrong reason**: with A pointing at B, B at A,
  and B's unique value taken, the second pass found A left out before B's insert could report
  `unique`, so each was listed as `dependent` on the other and the real cause never appeared.
  A row an earlier pass left out now keeps its reason: B stays `unique`, A is `dependent` on
  B (`data-archive.test.ts`; the earlier test covered a tree only).
- **A chain left out from its root cost one restore pass per level** (quadratic: depth 400
  took 14.8 s, the write hook ran again on every pass). A pass that added rows before what
  they point at was left out now leaves out every row pointing at those in turn, so the next
  pass is the last: a chain of any depth takes two (`data-archive.test.ts`, depth 60, one
  write hook call per row; a cycle of added rows reached from a left-out row goes out with
  it, each row once).
- **A `json` column still changed some values without a word**: an invalid `Date` became
  `null`, a `RegExp`, `WeakMap` or class instance `{}` or its own fields, `undefined` in an
  array `null`, and what a `toJSON` returned was never checked (a `Map` from it became `{}`,
  `NaN` `null`). Each is now a `TypeError` naming the column; an `undefined` object field is
  still left out, as JSON does, and reads back the same (`store.test.ts`).

### Changed

- The test of a folded key also restores an archive with neither the key nor its column (an
  older table), which comes in with both empty; it pins the `given.has(column)` guard.
- `store.ts` loses an orphaned JSDoc line above `noJsonForm`.
- The `sqlite` entry's size budget is 29.5 kB gzip (was 28.5 kB; the build is 29.0 kB): the
  left-out rows' closure and the fuller json rule, with their comments.
- The README names the commit each vendored sibling build is packed from (all three
  byte-identical to fresh packs of those commits).

## [0.8.0] - 2026-11-12

Round 4 of the data contract's alignment: the checker's remaining problems closed, each fix
with a test that failed before it, and the vendored siblings brought to their latest commits.

### Changed

- **`compareLedgerRows` moves `version` on when the local bond changes** (§2.1: a bond written
  is a write): the row's version is the larger of the two and at least one past the local
  row's. In a double reversal the archive (or a sync) wins, the row went from bond A at v2 to
  bond B still at v2, and the journal held two v2 updates; it is now v3 (`merge-rows.test.ts`,
  `data-archive.test.ts`).
- **A `json` column refuses nested values without a JSON form** too: bytes inside an object
  were stored as an object of indexes (`{"0":1,"1":2}`), a `Buffer` as its `toJSON` form, a
  `Map` or `Set` as `{}`, a function or symbol left out, and a nested bigint threw the engine's
  own sentence without the column; each is now a `TypeError` naming the column. A top-level
  function or symbol in a `json` column is "has no JSON form" (`store.test.ts`).
- **Only a `json` column takes an object**: any other column stored an object as JSON text
  (a `Date` in an `instant` column became a quoted JSON string); it is now a `TypeError`
  naming the column (`store.test.ts`).
- **An archive with a folded key but not the column it is made of is `ARCHIVE_INVALID`**
  (`details.table`/`column`): `restoreDataArchive` took such a key (`alias_key: "FORGED"`
  without `alias`) as it was, past the live unique index (`data-archive.test.ts`).
- The README and `restoreDataArchive`'s JSDoc say what a second restore records: a rename once;
  `different`, `unique`, `dependent` and a `link` the file's bond wins on every restore, since
  the file and the archive still disagree on them.
- The vendored `@handijit/program-tools` is 0.8.1 (was 0.7.0) and `@handijit/tr` 1.1.0 comes
  from `vendor/` (was 1.0.0 from the registry; the peer range stays `^1.0.0`). The README
  names the release order the data ⇄ program-tools and decimal ⇄ program-tools dev-dependency
  cycles need.
- The `sqlite` entry's size budget is 28.5 kB gzip (was 27.5 kB): the restore's passes, the
  folded key's source check and the nested json refusals.

### Fixed

- **A tree's child ahead of a parent the restore left out** (rows go in archive order) was
  inserted before the parent went out, and the reference check refused the whole restore with
  `ARCHIVE_REFERENCE`. Rows a pass added before the record they point at was left out now go
  out too (`dependent`) on another pass, until nothing changes; a reference cycle is handled
  the same way (`data-archive.test.ts`).
- **The journal entry of a bond an archive fills in took the archive's `updated_at`**, so the
  journal's instants went backwards (insert 2026-11-13, then update 2026-11-12); it takes the
  file's clock (§5.3), the row keeps the winning side's `updated_at` (`data-archive.test.ts`).
- The test of a second restore after a rename sets the record's key and search text with its
  code, so `-0`, `-07`, `-x` and `-ZZZ` are told apart from `-7` by the code alone.

## [0.7.0] - 2026-11-12

Round 3 of the data contract's alignment: the checker's remaining problems closed, each fix
with a test that failed before it.

### Added

- `ArchiveRestore.linked`: the ledger rows (and final documents) whose bond column the
  archive's later value filled in.
- `ArchiveConflict` reasons `dependent` (with `on`, the left-out record it points at) and
  `link` (with `columns`, a double reversal).
- `DATA_TEXTS.store.archiveLedgerChanged` and `archiveReference`, and the
  `ARCHIVE_LEDGER_CHANGED` and `ARCHIVE_REFERENCE` codes.

### Changed

- **`restoreDataArchive` follows the ledger rule of §11.5** for a ledger row (or a document
  final on both sides) the file holds under its id: content is compared without the bond
  columns, `version` and `updated_at`. A row reversed after the export is no longer a
  `different` conflict with a journal event on every restore; an archive's later bond fills
  the file's row last writer wins (`linked`, journaled as an update); two different bonds keep
  the later one and are listed as `link`. Different content under one id refuses the restore
  (`ARCHIVE_LEDGER_CHANGED`, `details.table`/`id`/`fields`) and writes nothing; before, it was
  a `different` conflict (`data-archive.test.ts`).
- **A `json` column refuses what has no JSON form** (§4): `NaN`, `Infinity` and `-Infinity`
  (anywhere in the value) were stored as the JSON text `null`, a bigint as an INTEGER and bytes
  as a BLOB; each is now a `TypeError` naming the column (`store.test.ts`).

### Fixed

- **A row pointing at a row the restore left out** (a taken unique column without a declared
  business key) made the commit fail with SQLite's own `FOREIGN KEY constraint failed`; it is
  now left out too and recorded (`dependent`). A reference still dangling (one the declaration
  does not name, or a damaged archive) refuses the restore with `ARCHIVE_REFERENCE` before the
  commit, the transaction rolled back (`data-archive.test.ts`).
- **A restore run again after a rename** reported the renamed record as `different` and wrote a
  second `data.archive_conflict` event; a record whose key is the archive's made distinct by
  this source node (`-<short name>`, `-<short name>-<n>`) with nothing else changed now counts
  as unchanged (`data-archive.test.ts`).
- **The archive's folded key and search text are no longer trusted**: a forged `code_key`
  went in as it was, so the live unique index no longer held the code; both are rebuilt from
  the values (`uniqueKey`, `searchText`) before the unique key rule runs
  (`data-archive.test.ts`).
- The vendored `@handijit/program-tools` is 0.7.0 (was 0.6.0).

## [0.6.0] - 2026-11-12

Round 2 of the data contract's alignment: the checker's remaining problems closed, each fix
with a test that failed before it.

### Added

- `ColumnSpec.businessKey` (data contract §8.4, §11.5): `true` on a text column a unique index
  holds as it is (a barcode), or on a folded key column the name of the column it folds
  (`code_key: { type: "text", businessKey: "code" }`); `defineTable` refuses one that is not a
  plain text column. `data_import_profile.name_key` declares `businessKey: "name"`
  (`tables.test.ts`).
- `nodeShortName(nodeId)`: the source node's short name `collisionKey` appends, the last three
  hex digits of the node id, upper case (`keys-json-tree.test.ts`).
- `checkFixedWidthLayout(layout)` in the pure entry (it moved from the sheet entry's internals),
  now also refusing a layout that is not an object, a column that is not one and a column
  name that is not text (`fixed-width.test.ts`).
- `DATA_TEXTS.store.archiveKeyMismatch` and the `ARCHIVE_KEY_MISMATCH` code.

### Changed

- **`restoreDataArchive` follows the unique key rule of §11.5** (§12.4): a record whose
  declared business key another record holds is added with the key made distinct
  (`<key>-<source node's short name>`, then `-2`, `-3`…; its folded key and `search` rebuilt)
  and listed as `renamed` with `keys`; each record that meets another (`renamed`,
  `different`, `unique`) is recorded in the journal as a `data.archive_conflict` event with the
  source node and the archive's values, so nothing is lost silently. A same-id row with other
  values stays as the file has it (an archive carries no common ancestor for the three-way
  merge); a unique column without a declared business key still leaves the row out. The
  `conflicts` entries are now `ArchiveConflict` (`data-archive.test.ts`).
- **`restoreDataArchive` decides sensitivity by the program's declaration, not by the
  archive's label** (§13): a declared sensitive column is stored only sealed with the file's
  key (a plain value is encrypted whatever the label says; a sealed one must open), an
  undeclared one is stored plain (a sealed value is opened). An archive with plain text in a
  sensitive column and its label removed no longer leaves plain text in the file; a column the
  archive marks `plain` that the program does not declare sensitive is no longer encrypted.
  Plain text labelled `encrypted`, or a number in a sensitive column, is `ARCHIVE_INVALID`
  (`data-archive.test.ts`).
- **An archive sealed with another company file's key is refused** (`ARCHIVE_KEY_MISMATCH`,
  `details.table`/`column`) before anything is written; before, it went in and every read was
  `FIELD_UNREADABLE` (`data-archive.test.ts`).
- `readDataArchive` requires `node_id` to be a UUIDv7.
- A `json` column writes a boolean or a number as JSON text (`true`, `12.5`); a sensitive
  `json` column seals it instead of refusing it with "a number was given" (`store.test.ts`).

### Fixed

- **Undo stack (§9.3): someone else's change between two tracked steps is caught.** The stack
  kept only the version after its own latest write, so after taking back step 2 it wrote step
  1's old value over another writer's change made between the steps. It now keeps each row's
  journal position too, marks a step whose rows someone else wrote since the stack's previous
  write, and refuses the older steps once that step is taken back (`VERSION_CONFLICT`). A local
  column's write by someone else, which moves no version, now counts as well
  (`undo-stack.test.ts`).
- `checkImportProfile` (and so `createImportProfiles`' `save` and `update`) checks the
  fixed-width layout: `fixedWidth: 42` or `{ columns: [] }` can no longer be saved and synced to
  branches to fail later in `readSpreadsheet` (`import-profile.test.ts`,
  `import-profiles.test.ts`).

### Dependencies

- Vendored siblings refreshed to their latest commits: `@handijit/decimal` 0.1.1,
  `@handijit/program-tools` 0.6.0 (its stricter contract gate passes).

## [0.5.0] - 2026-11-12

Round 1 of the data contract's alignment: the review's problems closed and the catalog's data
row (catalog §6) complete, each fix with a test that failed before it.

### Added

- **The undo stack** (data contract §9.3): `createUndoStack(context, { tables, limit? })` with
  `track(label, work)`, `undo`, `peek`, `steps`, `clear`. It works from the journal: an insert
  goes back by a soft delete, a soft delete by a restore and the other way round, a field change
  by its old values (sensitive ones encrypted again, bytes restored), a local column without
  moving the version, a bond column cleared. Someone else's write since the stack's own last
  write to a record stops the undo with `VERSION_CONFLICT` and writes nothing; a ledger row, a
  disposed record or a final document is `UNDO_NOT_POSSIBLE` or `DOCUMENT_FINAL`
  (`undo-stack.test.ts`).
- **The open-format full archive** (data contract §12.4, §4.4): `exportDataArchive`,
  `readDataArchive`, `restoreDataArchive`. One zip with `schema.json` (each table's class, each
  column's type, scale, reference and sensitivity, each module's schema version) and one raw
  CSV per main, ledger, document, content and package table; local columns and derived,
  auxiliary and reference tables stay out. A restore keeps ids, versions and instants,
  journals each row, refuses a newer schema and lists conflicts instead of overwriting
  (`data-archive.test.ts`).
- **Saved import formats** ("kayıtlı biçim profili"): `toImportProfile`, `applyImportProfile`,
  `pickImportProfile`, `profileReadOptions`, `checkImportProfile` in the pure entry and
  `createImportProfiles(context)` over the new `data_import_profile` table (main, synced, one
  live name per kind) (`import-profile.test.ts`, `import-profiles.test.ts`).
- **Fixed-width import** ("sabit genişlik"): `parseFixedWidth` in the sheet entry and
  `readSpreadsheet`'s `fixedWidth` option for a text file of any extension; a `delimiter` option
  for a CSV whose delimiter a profile knows (`fixed-width.test.ts`).
- `WatchedFolder.check()`: look now and resolve when the look is done (a running look is joined).
- **The contract gate in `verify`**: `program-tools verify contract` (data contract §14, C0 G11)
  passes 11 of 11 checks with `program-tools.config.json`; `contract.test.ts` writes the sample
  database and the migration and round-trip evidence. `@handijit/program-tools` 0.5.0 is a dev
  dependency from `vendor/`.
- `npm run bench`: the performance budgets (xlsx 100 000 rows in 8 s, a search over 100 000
  records in 50 ms), measured on the build outside the tests.

### Changed

- `data_schema` version 2 (`DATA_SCHEMA_STEPS` gains the `data_import_profile` step); a 0.4.0
  file migrates forward and keeps its rows.
- `DATA_TEXTS.store` gains `undoNotPossible`, `undone`, `archiveInvalid`, `archiveRestored`,
  `profileNameTaken`.
- The `sqlite` entry imports the codec (`@handijit/data/sheet`, the archive's zip) and
  `@handijit/tr`; the `node` entry imports `@handijit/tr`. Size budgets: pure 22.5 kB, `sqlite`
  23.5 kB.

### Fixed

- **A sensitive column took a non-text value in plain** (data contract §13): `store.update(id,
v, { tckn: 22222222222 })` wrote `22222222222.0` into the file and the journal, and the row
  could not be read after. A sensitive column now takes text or null only; anything else is a
  `TypeError` before a byte is written. A value in a sensitive column that does not open
  (plain, malformed, another key's) reads as `FIELD_UNREADABLE` with the context's sentence,
  never a `TypeError` (`store.test.ts`).
- A soft delete took the clock twice: `deleted_at` was 1 ms before `updated_at`. It is one
  write instant now (data contract §9.1).
- The company list sorted with `localeCompare(…, "tr")` instead of `tr.compareTurkish`, the
  one helper of data contract §8.3 (ICU puts "Ahmet-Ltd" before "Ahmet&Co").
- Flaky tests: the watched folder's tests waited on real 20–30 ms timers and failed under load;
  they await `check()` with fake timers now. The xlsx and search tests no longer assert wall
  times (moved to `npm run bench`).
- The consolidated read's test now proves a write behind `WITH` is refused by the read-only
  file and changes no byte (it passed with read-write files before).

## [0.4.0] - 2026-11-12

The data contract's layer (data contract 1.1, catalog 1.1, tier K0): what every package of the
portfolio shares, in one place.

### Added

- **A new entry, `@handijit/data/sqlite`**: the contract layer over the program's own
  connection, importing only the pure entry and `node:crypto`.
  - `migrateModule(db, { name, steps, adopt?, transaction? })` and `moduleSchemaVersion`: the
    one module migration (`<name>_schema`, the same table `@handijit/connect/sqlite`'s
    `migrateSchema` writes); tables newer than the steps throw `SchemaTooNewError`
    (`migrate-module.test.ts`).
  - `migrateDataTables` and `DATA_SCHEMA_STEPS`: `data_company` (main, one row),
    `data_node`, `data_journal`, `data_merge_map` and `data_tombstone` (ledger),
    `data_sample`, `data_sequence`, `data_legacy_map`; `COMMON_COLUMNS_SQL`,
    `SEARCH_COLUMN_SQL`, `liveUniqueIndexSql`.
  - `createDataContext` (the file's node, a clock seeded from the journal, the journal, the
    `beforeWrite` hook) and `createStore(context, table)`: common columns, the optimistic lock
    (`VERSION_CONFLICT` with `details.currentVersion`, `NOT_FOUND`, `DELETED`,
    `DOCUMENT_FINAL`), soft delete and restore, local columns (`setLocal`), bond columns
    (`link`), the folded `search` column, encrypted sensitive columns, one journal entry per
    write, sample marking (`store.test.ts`).
  - `createJournal`: the SHA-256 hash chain of the audit trail with `event`, `read`,
    `changedRows`, `verify` and `redact` (a disposed row's values leave without breaking the
    chain) (`journal.test.ts`).
  - `createSequences`: gapless number series in the caller's transaction, with the node's
    number prefix; `ensureAtLeast` takes over an old counter.
  - `createTree`: ancestors, descendants, path, depth and the cycle check (`TREE_CYCLE`).
  - `initCompany`, `readCompany`, `updateCompany`, `createCompanyStore`; `readNode`,
    `ensureNode`, `renewNode`, `setNumberPrefix` (`series-tree-company.test.ts`).
  - `createFieldCipher`, `generateFieldKey`, `isEncryptedValue`: AES-256-GCM
    `enc:v1:<nonce>:<ciphertext>` bound to its column (`FIELD_UNREADABLE` otherwise).
  - `legacyCompanyId`, `legacyId`, `mapLegacyIds`, `legacyIdOf`: the deterministic UUIDv7s of a
    1.x file's integer ids (data contract §10.2) (`cipher-legacy.test.ts`).
  - `seedSampleData`, `markSample`, `isSample`, `countSamples`, `notSampleSql`,
    `removeSampleData`; `mergeRecords`, `mergedId`, `purgeRecord` (`sample-merge.test.ts`).
- **The pure entry**:
  - `ServiceError<Code>` (`{ name, code, message, fields, details }`, `toJSON`),
    `isServiceError`, `isServiceFailure`, `toServiceFailure`, `serviceErrorFrom`: the base the
    domain packages' error classes extend (`service-errors.test.ts`).
  - The service bridge: `createServiceClient`, `createServiceDispatcher` (unknown methods,
    malformed arguments and writes while read-only refused without calling; refusals keep
    their class, code, fields and details) and `createLocalClient` (`service-bridge.test.ts`).
  - `newId` (UUIDv7, RFC 9562, growing within a process), `Id<Entity>`, `isId`, `idTime`,
    `createIdGenerator`, `uuidV7From`; `nowUtc`, `createUtcClock`, `toInstant`, `isInstant`,
    `isCalendarDate` (`ids-and-time.test.ts`).
  - `defineTable`, `createTableRegistry` (sync order, cross-table problems), `columnsOf`,
    `COMMON_COLUMNS`, `DATA_TABLES`, `schemaTable`: table declarations with their class
    (`main`, `ledger`, `document`, `derived`, `auxiliary`, `content`, `reference`, `package`),
    local, sensitive, bond and scaled columns, checked against the contract (`tables.test.ts`).
  - `mergeRows` (the three-way merge) and `compareLedgerRows` (`merge-rows.test.ts`).
  - `uniqueKey` (instead of `COLLATE NOCASE`), `collisionKey`, `canonicalJson`, `buildTree`
    (`keys-json-tree.test.ts`).
  - `SchemaTooNewError` lives here now (the node entry re-exports it) and takes what it names.
  - `DATA_TEXTS.service` and `DATA_TEXTS.store`.
- **The node entry**: `createCompanyRegistry` (`companies.json` with a backup copy, one folder
  per company), `createWatchedFolder` (the one watched folder, polling), `queryCompanies` (a
  read-only `SELECT` over several company files) (`company-registry.test.ts`,
  `watched-folder.test.ts`, `consolidated-read.test.ts`).
- **The electron entry**: `serveServiceOverIpc` (main's handler with the sender check) and
  `ipcInvoke` (the preload's half) (`service-ipc.test.ts`).
- The Electron smoke test writes through the contract store in the utility process and sees a
  stale version and a package's refusal reach main with their codes and fields.

### Changed

- **Breaking:** a second peer, `@handijit/decimal` ^0.1.0: a scaled column's scale is its
  `ScaleKind` (`ScaleName` is that type), and `defineTable` checks against its scales.
- **Breaking:** `DataError` extends `ServiceError`; its `code` is `"DATA_ERROR"` when none is
  given (it was `undefined`), and it carries `fields` and `details`.
- **Breaking (TypeScript):** `DataRequest`'s `actorId` and `EngineContext.actor` are
  `string | number | null` (an `access` user id is text).
- A `ServiceError` thrown by an engine crosses the data process with its `name`, `fields` and
  `details` (`DataFailure`); the client's `DataError` keeps them. The host's own failures are
  unchanged on the wire.
- Size budgets (gzip): pure 21 kB (was 8 kB; tree-shaken in a page), `node` 23.5 kB (was
  21 kB), `electron` 3.2 kB (was 2.6 kB), `sqlite` 16.5 kB (new).

## [0.3.0] - 2026-11-11

### Added

- **A backup password** (optional): `createBackupService({ password: { get, set, cost? } })`,
  `setPassword(password | null)`, `hasPassword()`, `inspect(path).encrypted` and
  `restore(path, { password })`. While a password is set every backup is sealed: scrypt
  (N = 2^15, r = 8, p = 3, an OWASP Password Storage Cheat Sheet setting) derives the key, each
  part (the database, every attachment) is compressed and sealed with AES-256-GCM under a
  random IV with its name as additional data; the manifest records `encryption` (version,
  salt, parameters, a check seal, each part's IV and tag) and stays readable. A missing
  password fails with `PASSWORD_REQUIRED`, a wrong one with `WRONG_PASSWORD`, both before
  anything changes; backups without a password restore as before (`backup-encryption.test.ts`,
  `backup-crypto.test.ts`). New texts: `DATA_TEXTS.backup.passwordRequired`, `wrongPassword`,
  `passwordWarning`; new `BackupErrorCode`s `PASSWORD_REQUIRED`, `WRONG_PASSWORD`; new types
  `BackupEncryption`, `RestoreOptions`.
- `backups.reset()`: starts over with empty data, backing sound data up first
  (`before-reset`) and setting a damaged file aside without a copy: the way out of a damaged
  file when no backup exists (`backup-reset.test.ts`).
- `READ_ONLY`: a data folder, data file or volume that may not be written (`EACCES`, `EPERM`,
  `EROFS`, `SQLITE_READONLY`) fails the init and every later request with this code and
  `DATA_TEXTS.host.readOnly`, a sentence with the remedy; a backup folder that may not be
  written answers it with `DATA_TEXTS.host.backupReadOnly`. `isReadOnly(error)` names it
  (`read-only.test.ts`).
- `ArchiveInput.stored` (a part written without deflating) and `extractArchiveEntry`'s
  `through` streams.
- The Electron smoke test takes a backup with a password, refuses a wrong one and restores it
  with the right one, in a real Electron.

### Changed

- **Breaking:** `ImportBatchStore` has `keepUndo(id, undo)`; `createImportBatchStore` provides
  it. A store of a program's own adds it.
- A data file from a newer program: the init answers `SCHEMA_TOO_NEW` with
  `DATA_TEXTS.host.schemaTooNew` ("…programı güncelleyin") instead of a developer's sentence,
  and every later request answers the same instead of `NOT_INITIALISED`, so a recovery screen
  can tell the user to update (`newer-file.test.ts`). `NOT_INITIALISED` has a Turkish text too
  (`DATA_TEXTS.host.notInitialised`).
- `restrict` only ever takes permissions away: it no longer made a read-only data folder or
  file writable again behind the user's back.
- `flush` throws when a file cannot be synced, and a path that is not there.
- The `node` entry's size budget is 21 kB (it was 16 kB): the backup password and the damage
  marker.

### Fixed

Found by the pre-1.0 review; each has a regression test that failed before the fix:

- A damaged data file too large for the start-up check (over 128 MB, or 1 GB after a crash)
  never reached a recovery screen: damage met by the init's summary or the program's `onOpen`
  failed the init, so the `manifest` request failed too, at every start, and a restore was
  refused. That damage now makes the manifest `health: "corrupt"`, a damage marker
  (`stok.db.hasarli`, `files.damageMarker`) keeps the file known as damaged at every start
  whatever its size, a restore's capture hook that meets the damage sets the file aside, and
  the backup service restores without the current manifest when it cannot be read
  (`corrupt-large.test.ts`).
- The copy taken before a migration, cut short by a full disk, stayed in the backup folder
  with its journal: it ate the room the user freed, and a retry within the same second failed
  with a raw SQLite error over the leftover. The copy and its journal are removed, the start
  fails with `DISK_FULL` and `DATA_TEXTS.host.migrationDiskFull`, and the next start migrates
  (`migrate-diskfull.test.ts`).
- A partly undone import ran the steps it had already taken back again on every retry and
  never closed. The batch keeps only the steps still to take back, so a retry runs those and
  closes it (`import-pipeline.test.ts`, "undoBatch runs only the remaining steps…").
- A read-only data folder was made writable again by the host, and a read-only file opened
  read-only, so the program started and every write failed with SQLite's English "attempt to
  write a readonly database" (`read-only.test.ts`).
- On Windows `flush` opened the file read-only, where `FlushFileBuffers` needs write access,
  and swallowed the failure: a restored file was never synced. A file is opened `r+` and a
  failure throws; only a folder's sync stays best effort (`private-files.test.ts`).

### Removed

- `docs/PROGRAM_MIGRATION.md`, a one-time switching note for a program.

## [0.2.1] - 2026-11-11

### Fixed

Found while switching Stok Takip Programı to the package, against the backups its users
already have (each has a regression test):

- A manifest put the summary's keys before `schemaVersion`; the program wrote
  `schemaVersion` first. The manifest (the `manifest` answer, a copy's snapshot and a backup's
  `manifest.json`) keeps the program's order again: `schemaVersion`, the summary's keys,
  `health` (`data-host.test.ts`, "writes the manifest's keys in the order…").

### Added

- `createBackupService({ attachments: { manifestKey } })`: the manifest key the attachment
  list is written under (default `attachments`). Stok Takip Programı passes `images`, the key
  of every backup it took before the package, so a backup's `manifest.json` stays the same
  text and an older build of the program still restores its photos. `inspect` reads that
  key, then `attachments`, then `images` (`backup-service.test.ts`, "writes the attachment
  list under the program's own manifest key").

## [0.2.0] - 2026-11-11

### Changed

- `@handijit/tr` moved from `dependencies` to `peerDependencies` (`^1.0.0`). Sibling
  `@handijit/*` packages are peers, so a program holds one copy of each; `@handijit/connect-e-document`
  and `@handijit/forms` already take it as a peer. A program installs it beside this package.

### Added

- `buildXlsx(tables, now?, fallbackName?)` and `sanitizeSheetNames(names, fallbackName?)`: a
  sheet left without a name is named by the caller (default `Sayfa<n>`, as before), so a
  program with its own texts (`@handijit/connect-accounting`) uses the codec instead of a copy.
  `buildXlsx`, `buildCsv` and `writeZip` accept read-only arrays.
- An Electron smoke test (`npm run test:electron`, `.github/workflows/electron-smoke.yml`, run
  by `ci.yml` and before every release by `publish.yml`, on macOS and Windows): the built
  package in a real Electron 45, with a CommonJS and an ES module main and data worker.
  `forkDataProcess` starts the worker as a utility process; `serveDataProcess` opens and
  migrates a new file on Electron's `node:sqlite`, answers operations, an FTS5 search and a
  `read-sheet`; main takes a backup (the copy on a worker thread of the utility process),
  changes the data and restores it; a process killed from outside is logged and started again
  on the same file; `stop` closes the file cleanly (no open marker, no WAL left) and the
  process exits. It passed on macOS (Electron 45.3.0) with no change to the package; it found
  that Electron reports exit code 0 for `UtilityProcess.kill()` (so the client, which kills on
  purpose, logs only exits with a code), now written in the README's Semantics.

## [0.1.0] - 2026-11-11

First release, extracted from the data core of Stok Takip Programı (its database, spreadsheet
codec, data process and client, backups, import pipeline, list export and search helpers),
made program-independent: the program supplies its migrations,
its engine's operations, what its manifest counts and its file names. The file names, the
backup archive and the `import_batch` and FTS tables stay those of the program, so its users'
data opens as it is.

### Added

- `@handijit/data` (pure): `DataError`, `BackupError`, `DATA_TEXTS` (every user-facing sentence,
  Turkish, replaceable through `texts` options); Turkish-folded search text (`searchText`,
  `searchWords`, `ftsQuery`); an import wizard's column mapping (`suggestMapping`,
  `carryMapping`, `detectHeaderRow`, `matchScore` and the rest); the import pipeline
  (`createImportPipeline`: dry-run preview, whole-or-nothing commit, undo by batch); picked
  files by token (`createImportFileStore`, `displayCell`, `wireCell`); `readAllPages`; the data
  process protocol's types.
- `@handijit/data/node`: `openDatabase` (WAL, full sync, foreign keys, forward migrations by
  `user_version`, nesting savepoints), `SchemaTooNewError`, `copyDatabaseTo`, `checkIntegrity`,
  `openReadOnlyDatabase`; `createDataHost` (integrity check at start, open marker, copies on a
  thread, verified atomic restore, damaged files set aside, probes on a candidate file, restore
  hooks); `createBackupService` (one-file zip with manifest, rotation, second-copy folder,
  verified restore with a program's own check); the streamed archive (`writeArchive` and its
  readers); `createImportBatchStore`; `createSearchIndex` with `searchIndexTableSql`.
- `@handijit/data/sheet`: the dependency-free xlsx, CSV and zip codec (`readSpreadsheet`,
  `readSpreadsheetFile`, `writeXlsx`, `writeCsv`, `exportTables`, `buildDataArchive`, `listZip`,
  `extractZip`, `writeZip`, `SheetError`) with size caps.
- `@handijit/data/electron`: `createDataClient`, `forkDataProcess`, `serveDataProcess`, over an
  injected `utilityProcess` and parent port.

### Fixed

Compared with the program's data core (each has a regression test):

- A restore took any error whose message held the word "version" for a backup from a newer
  program; the data host's `SCHEMA_TOO_NEW` code decides now
  (`backup-service.test.ts`, "names a backup from a newer program by its code").
- The second copy of a backup was written under its final name: a drive pulled out mid-copy
  left a broken file that looked whole, and rotation could keep it over a good one. It is
  written as `.yaziliyor` and renamed ("a second copy cut short").
- A process killed after a timeout reported its exit after the next process had taken new
  requests, and that late exit failed the new process's requests too; an exit fails only its
  own process's requests now (`data-client.test.ts`, "a late exit of a killed process").
- An import file was read whole before its size was checked: a file of gigabytes was loaded
  into the data process's memory, or failed past Node's 2 GiB limit with an error the user
  could not read. `readSpreadsheetFile` checks the size first (`export-tables.test.ts`).
- A date-formatted cell whose serial is past any date (or Infinity) became an Invalid Date,
  which threw wherever it was formatted (the wizard's sample, the wire to the data process);
  it stays a number, and `displayCell`/`wireCell` read an Invalid Date as empty
  (`edge-cases.test.ts`, `import-files.test.ts`).
- A file that is not a database failed at its first pragma outside the guard that closes the
  connection; the handle stayed open (on Windows it kept the file locked, so it could not be
  set aside) (`database.test.ts`).
- More than 65 535 parts in a zip (a backup with that many photos, an export) overflowed the
  16-bit entry count with a `RangeError`; the archive refuses them with `ArchiveTooLargeError`
  (a backup's "too large" sentence) and `writeZip` with `SheetError` `TOO_LARGE`
  (`archive-edges.test.ts`, `export-tables.test.ts`).
- An empty part stored without compression (a backup re-zipped by another tool) threw a
  `RangeError` when read; it reads as empty (`archive-edges.test.ts`).
- An `op` request looked its channel up through the prototype: `constructor` or `toString`
  ran as operations. Only the engine's own channels answer now (`UNKNOWN_CHANNEL`).
- A second `init` left the first database open; it is closed first.

[Unreleased]: https://github.com/handijit/data/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/handijit/data/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/handijit/data/releases/tag/v1.0.0
[0.9.4]: https://github.com/handijit/data/compare/v0.7.0...v0.9.4
[0.7.0]: https://github.com/handijit/data/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/handijit/data/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/handijit/data/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/handijit/data/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/handijit/data/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/handijit/data/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/handijit/data/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/handijit/data/releases/tag/v0.1.0
