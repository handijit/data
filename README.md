# @handijitcom/data

[![npm version](https://img.shields.io/npm/v/@handijitcom/data.svg)](https://www.npmjs.com/package/@handijitcom/data)
[![npm downloads](https://img.shields.io/npm/dm/@handijitcom/data.svg)](https://www.npmjs.com/package/@handijitcom/data)
[![license](https://img.shields.io/npm/l/@handijitcom/data.svg)](./LICENSE)

> Formerly `@handijit/data` 0.9.4 (never published to npm). See
> [Migrating from @handijit/data](#migrating-from-handijitdata).

Local data for Han Dijit's desktop programs, in plain TypeScript on `node:sqlite`: a database
that migrates forward and survives a power cut, a data process that owns the file (and is
restarted when it dies), one-file backups with verified, atomic restore, a spreadsheet codec
for import and export, an import pipeline that takes a file whole or not at all and can undo
it, and full-text search that folds Turkish letters. It is also the layer of the data contract
that every package shares: UUIDv7 ids and instants, table declarations with their classes, a
record store with common columns and the optimistic lock, a hash-chained change journal, one
module migration, number series, a tree helper, the company and node records, sample data, the three-way merge of the sync, the undo stack, the open-format full
archive with its `schema.json`, saved import formats and fixed-width import, and a service
bridge that carries a package's errors across Electron IPC with their codes.

- **No dependencies, two peers** (`@handijitcom/tr` ^1.1 for Turkish folding and sorting,
  `@handijitcom/decimal` ^1 for the scale kinds of scaled columns). The Electron entry takes
  `utilityProcess`, `ipcMain` and the parent port as arguments instead of importing `electron`.
- **Five entries by environment**: `@handijitcom/data` (pure: main, the data process, a
  preload, a page), `@handijitcom/data/node` (`node:sqlite`, files, backups, the company
  registry, the watched folder), `@handijitcom/data/sqlite` (the contract layer over the
  program's own connection), `@handijitcom/data/sheet` (the xlsx, CSV and zip codec),
  `@handijitcom/data/electron` (main's client, the utility process's entry, a service's IPC
  halves).
- **One implementation of each shared rule**: `migrateModule` is every package's module
  migration, `ServiceError` and the service bridge replace each package's error class plumbing
  and IPC client, `uniqueKey` replaces `COLLATE NOCASE`, `createWatchedFolder` is the one
  folder watcher.
- **Program-independent**: the program supplies its migrations, its engine's operations, what
  its manifest counts and its file names; every sentence a user may read is Turkish by default
  and replaceable (`DATA_TEXTS`, `texts` options).
- **A program's 1.x data moves in**: integer ids become deterministic UUIDv7s, the audit log
  becomes the journal, and a 1.x backup is upgraded while it is restored.
- **822 tests, 100 % coverage** of statements, branches, functions and lines, unit tests only:
  real SQLite files in a temporary folder, a power cut (a WAL left behind), damaged pages, a
  full disk and a read-only folder (injected file-system errors), a restore that fails half
  way, a tampered journal, the optimistic lock and soft delete, forward-only migrations and
  `SCHEMA_TOO_NEW`, an import and its undo, and the CSV, xlsx and zip codec. Electron is a fake passed in; no test starts it.
- **Size** (gzip, unminified ESM, comments included): 24.1 kB pure (tree-shaken: a page pays
  for what it imports), 23.6 kB `node`, 34.4 kB `sqlite`, 19.6 kB `sheet`, 3.0 kB `electron`.

## Table of contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [When to use it](#when-to-use-it)
- [API reference](#api-reference)
- [Guides](#guides)
- [Tables](#tables)
- [Semantics](#semantics)
- [Performance](#performance)
- [Bundle size](#bundle-size)
- [TypeScript](#typescript)
- [FAQ and troubleshooting](#faq-and-troubleshooting)
- [Migrating from @handijitcom/data 1.0](#migrating-from-handijitcomdata-10)
- [Migrating from @handijit/data](#migrating-from-handijitdata)
- [Contributing](#contributing)
- [Releasing](#releasing)
- [License](#license)

## Requirements

- Node.js 24 or later (`node:sqlite` with FTS5 and `contentless_delete`), or Electron 43+ (its
  main and utility processes).
- The pure entry runs anywhere, a preload and a page included. Electron itself is never
  imported: the Electron entry takes its objects as arguments, so it has no peer on it.

| Entry                        | Runs in                              | Needs                                     |
| ---------------------------- | ------------------------------------ | ----------------------------------------- |
| `@handijitcom/data`          | anywhere                             | `@handijitcom/tr`, `@handijitcom/decimal` |
| `@handijitcom/data/node`     | 44.7 kB                              | 45.5 kB                                   |
| `@handijitcom/data/sqlite`   | 42.9 kB                              | 43.7 kB                                   |
| `@handijitcom/data/sheet`    | Node, the data process               | the pure entry                            |
| `@handijitcom/data/electron` | main, the utility process, a preload | the pure entry                            |

## Installation

```sh
npm install @handijitcom/data @handijitcom/tr @handijitcom/decimal
# or
yarn add @handijitcom/data @handijitcom/tr @handijitcom/decimal
# or
pnpm add @handijitcom/data @handijitcom/tr @handijitcom/decimal
```

`@handijitcom/tr` and `@handijitcom/decimal` are peers: a program holds one copy of each,
shared with its own Turkish formatting and its own arithmetic.

## Quick start

The data process (an Electron utility process) owns the database; main talks to it.

```ts
// src/main/workers/data.worker.ts: the utility process's entry
import { serveDataProcess } from "@handijitcom/data/electron";
import { createDataHost } from "@handijitcom/data/node";

import { createEngine, MIGRATIONS } from "@main/engine";

const host = createDataHost({
  databaseFile: "veri.db",
  migrations: MIGRATIONS,
  // { ops: { "products:save": (input) => …, … } }
  createEngine: ({ db, now, actor }) => createEngine({ db, now, actor }),
  summarize: (db) =>
    db.get<{ products: number }>("SELECT COUNT(*) AS products FROM product")!,
  emptySummary: { products: 0 },
});
serveDataProcess(process.parentPort, host, {
  onExit: (close) => process.on("exit", close),
});
```

```ts
// src/main/index.ts: main
import { app, utilityProcess } from "electron";
import { join } from "node:path";

import { createDataClient, forkDataProcess } from "@handijitcom/data/electron";
import { createBackupService } from "@handijitcom/data/node";

const start = async (): Promise<void> => {
  const dataDirectory = join(app.getPath("userData"), "veri");
  const backupDirectory = join(app.getPath("userData"), "yedekler");

  const data = createDataClient({
    spawn: () =>
      forkDataProcess(
        utilityProcess,
        join(import.meta.dirname, "data-worker.js"),
        { serviceName: "Program veri" }
      ),
    init: { type: "init", dataDirectory, backupDirectory },
    logger,
  });

  const saved = await data.request({
    type: "op",
    channel: "products:save",
    input: product,
    actorId: user.id,
  });

  const backups = createBackupService({
    data,
    backupDirectory,
    program: { slug: "ornek-program", productName: "Örnek Program", version },
    extension: "yedek",
    settings, // { get, set } over the program's settings store
    attachments: { directory: join(dataDirectory, "files") },
  });
  await backups.runAutomatic(); // one a day, rotated; a second copy to a USB folder if set
};

// Electron emits `ready` once the main module has been evaluated: never await it at the top.
app.whenReady().then(start).catch(onStartFailure);
```

## When to use it

Use it in a Han Dijit desktop program, or a package such a program is built from, that keeps
its records on the user's computer: one SQLite file per company, backed up and restored by the
user, imported from and exported to Excel. It is not an ORM: packages write their own DDL and
queries, and use the store for the writes the data contract rules (common columns, the lock,
soft delete, the journal). It is not the sync either: a sync package builds change packages
and applies them with the merge helpers and the journal here.

## API reference

### Pure (`@handijitcom/data`)

| Name                                                                                                                                                                                                                                      | What it does                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DataError`, `BackupError`, `SchemaTooNewError`                                                                                                                                                                                           | A failure with a sentence for the user (`message`) and a `code`. One class for every entry.                                                                                                                                                                            |
| `ServiceError<Code>`, `isServiceError(value, name?)`, `toServiceFailure`, `serviceErrorFrom`, `isServiceFailure`                                                                                                                          | The base of every package's error class: `{ name, code, message, fields, details }`, plain data with `toJSON`. `DataError` extends it.                                                                                                                                 |
| `createServiceClient({ methods, invoke, errors? })`, `createServiceDispatcher({ methods, service, writes?, readOnly?, isRefusal?, texts? })`, `createSyncServiceDispatcher` (the data process's ops), `createLocalClient`                 | A service bridge: one method list gives the page's client and main's dispatcher; refusals keep their class, code, fields and details.                                                                                                                                  |
| `newId<Entity>()`, `isId`, `idTime`, `createIdGenerator`, `uuidV7From`, `Id<Entity>`                                                                                                                                                      | UUIDv7 ids (RFC 9562, growing within a process), branded by entity for the type checker.                                                                                                                                                                               |
| `nowUtc()`, `createUtcClock({ now?, after? })`, `toInstant`, `isInstant`, `isCalendarDate`                                                                                                                                                | Instants as `2026-11-12T07:05:31.123Z`, never going back; calendar days `YYYY-MM-DD`.                                                                                                                                                                                  |
| `defineTable(spec)`, `createTableRegistry(...tables)`, `columnsOf`, `COMMON_COLUMNS`, `DATA_TABLES`, `schemaTable(prefix)`                                                                                                                | Table declarations with their class, local, bond and scaled columns, checked against the contract; a registry in sync order.                                                                                                                                           |
| `mergeRows({ table, base, local, incoming, mergedAt })`, `compareLedgerRows(table, local, incoming)`                                                                                                                                      | The sync's three-way merge of a changed row and the ledger row comparison, losing values returned as conflicts.                                                                                                                                                        |
| `uniqueKey(text)`, `collisionKey(key, node)`, `nodeShortName(nodeId)`                                                                                                                                                                     | The Turkish-folded, upper-case key of a code or name for a live-rows unique index (instead of `COLLATE NOCASE`).                                                                                                                                                       |
| `canonicalJson(value)`, `buildTree(rows, { id, parent })`                                                                                                                                                                                 | JSON with one spelling (hashes, signatures); records with a parent column as a tree, orphans and cycles kept.                                                                                                                                                          |
| `DATA_TEXTS`, `DataTexts`                                                                                                                                                                                                                 | Every user-facing sentence (Turkish); each factory takes `texts` to replace any of them.                                                                                                                                                                               |
| `searchText(...parts)`                                                                                                                                                                                                                    | Folds Turkish letters, lowers case, punctuation to spaces: what the search index stores.                                                                                                                                                                               |
| `searchWords(input, max?)`, `ftsQuery(input, maxWords = 8)`                                                                                                                                                                               | The words of a query; an FTS5 prefix query (`"sise"* "su"*`), or `null` when nothing is searchable.                                                                                                                                                                    |
| `deleteFromSearchIndex(all, sql, ...params)`                                                                                                                                                                                              | Takes rows out of an FTS5 table made with `contentless_delete`: such a delete may leave the connection's last rowid past 2^53, which node:sqlite refuses to report from Node 26 on. `all` runs a statement and gives its rows. `createSearchIndex` deletes through it. |
| `suggestMapping`, `carryMapping`, `detectHeaderRow`, `matchScore`, `normalizeHeader`, `assignColumn`, `missingRequired`, `toRequestMapping`, `toHeaderMapping`, `headersOf`, `columnCount`, `columnLetter`, `columnLabel`, `exampleValue` | An import wizard's column mapping: headers matched to `ImportField`s by label and aliases, a mapping carried to a file whose columns moved.                                                                                                                            |
| `createImportPipeline({ db, process, undo, batches, onCommit?, onUndo? })`                                                                                                                                                                | `preview` (a dry run), `commit` (whole or nothing), `undoBatch`, `listBatches`.                                                                                                                                                                                        |
| `toImportProfile`, `applyImportProfile(settings, sheets, fields)`, `pickImportProfile(profiles, sheets, fields)`, `profileReadOptions`, `checkImportProfile`, `checkFixedWidthLayout`                                                     | Saved import formats: a wizard's choices kept by header names, applied to the next file (sheet, header row, mapping, what is missing).                                                                                                                                 |
| `createImportFileStore({ keep?, sampleRows? })`                                                                                                                                                                                           | Picked files by token between a wizard's preview and commit; `displayCell`, `wireCell`; `wireRows(rows, { withTime })` keeps a column's times.                                                                                                                         |
| `readAllPages(fetch, pageSize = 500)`                                                                                                                                                                                                     | A paged list read to the end (exports).                                                                                                                                                                                                                                |

Types: `CellValue`, `WireCell`, `Sheet`, `SheetInfo`, `ReadResult`, `DataTable`, `WriteColumn`,
`ColumnKind`, `ImportField`, `ColumnMapping`, `HeaderMapping`, `ImportReportBase`,
`ImportProfileSettings`, `ImportDelimiter`, `FixedWidthLayout`, `FixedWidthColumn`,
`AppliedProfile`, `SampledSheet`,
`ImportUndoEntry`, `ImportRecordId`, `ImportBatch`, `ImportBatchStore`, `ImportCommitResult`, `UndoOutcome`,
`DataRequest`, `DataMessage`, `DataReply`, `DataFailure`, `DataManifest`, `DataSnapshot`,
`DataHostApi`, `FieldIssue`, `JsonValue`, `ServiceFailure`, `ServiceErrorOptions`,
`ServiceClient`, `ServiceDispatcher`, `ServiceReply`, `ServiceInvoke`, `ErrorReviver`,
`MethodName`, `Id`, `TableSpec`, `TableDefinition`, `TableClass`, `ColumnSpec`, `ColumnType`,
`ScaleName`, `MergeRule`, `TableRegistry`, `Row`, `MergeResult`, `MergeConflict`,
`LedgerComparison`, `TreeNode`, `TreeKeys`, `UtcClockOptions`, `IdGeneratorOptions`.

### Node (`@handijitcom/data/node`)

| Name                                                                                                                                                                                                                                   | What it does                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openDatabase({ path, migrations, beforeMigrate? })`                                                                                                                                                                                   | Opens, creates or migrates a file: WAL, `synchronous = FULL`, foreign keys, one transaction per migration with `user_version`. `transaction` nests through savepoints.                                                                                                                 |
| `SchemaTooNewError`                                                                                                                                                                                                                    | The file was written by a newer program (`code: "SCHEMA_TOO_NEW"`).                                                                                                                                                                                                                    |
| `openReadOnlyDatabase`, `schemaVersion`, `copyDatabaseTo` (`VACUUM INTO`), `checkIntegrity(db, thorough?)`, `relieveMemory`                                                                                                            |                                                                                                                                                                                                                                                                                        |
| `createDataHost(options)`                                                                                                                                                                                                              | The data process's state: opening and checking the file, the open marker, copies, restore, reset, `read-sheet`, probes. See [Semantics](#semantics).                                                                                                                                   |
| `createBackupService(options)`                                                                                                                                                                                                         | `create`, `list`, `listSound(limit?)`, `inspect` (with `legacy` and `missing`), `restore(path, { verify?, upgrade?, legacyUpTo? })`, `reset`, `runAutomatic`. Backups run one at a time, each through a copy of its own; a name taken in the same second is numbered (`…_2_elle.zip`). |
| `writeArchive`, `readArchiveEntries`, `readArchiveEntry`, `extractArchiveEntry`, `ArchiveTooLargeError`                                                                                                                                | The streamed zip a backup is: a database of gigabytes never sits in memory.                                                                                                                                                                                                            |
| `createImportBatchStore(db, { table? })`, `importBatchTableSql(table?)`                                                                                                                                                                | The pipeline's batches in SQLite (`import_batch`).                                                                                                                                                                                                                                     |
| `createImportSnapshotStore(db, { table?, batchTable? })`, `importSnapshotTableSql(table?, batchTable?)`                                                                                                                                | A snapshot import's row keys by source (`import_batch_key`): `record`, `previous`, `missing(sourceKey, keys)` (the previous batch's rows the new list lacks; undone batches skipped).                                                                                                  |
| `createSearchIndex(db, table)`, `searchIndexTableSql(table)`                                                                                                                                                                           | A contentless FTS5 index of folded text: `put`, `remove`, `match`, `clear`.                                                                                                                                                                                                            |
| `createCompanyRegistry({ root, now? })`                                                                                                                                                                                                | `companies.json` and `companies/<id>/{data.sqlite, attachments, backups}`: `list`, `get`, `create`, `rename`, `archive`, `unarchive`, `markOpened`, `paths`; user grants by folded sign-in name: `grants`, `grant`, `revoke`, `listFor(userKey)`.                                      |
| `createWatchedFolder({ directory, accept?, minAgeMs?, maxFiles?, doneFolder?, intervalMs? })`                                                                                                                                          | A folder another program saves into, as an inbox: `list`, `pathOf`, `done`, `start`/`stop` polling and `check` (look now, resolved when done).                                                                                                                                         |
| `queryCompanies({ files, sql, params? })`                                                                                                                                                                                              | One `SELECT` over several company files, each opened read-only, rows tagged `company_id`, `company_name`.                                                                                                                                                                              |
| `attachCompanies(db, files)`                                                                                                                                                                                                           | Company files `ATTACH`ed read-only (`mode=ro`) to the open connection as `company_<id>`: `queryEach((schema) => sql, params?)` tags rows with the company, joins across files work, `detach()`.                                                                                        |
| `copyInThread`, `isCorruption`, `isDiskFull`, `isReadOnly`, `hasNoRoom`, `restrict`, `flush`, `fileStamp`, `PRIVATE_FILE`, `PRIVATE_FOLDER`, `isSafeAttachmentName`, `dataFileNames`, `QUICK_CHECK_MAX_BYTES`, `CRASH_CHECK_MAX_BYTES` | The parts the host is made of. `restrict` only ever takes permissions away; `flush` throws when a file cannot be synced.                                                                                                                                                               |

An [encrypted data file](#an-encrypted-data-file) adds:

| Name                                                                                                           | What it does                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createDataHost({ …, encrypted: true })`                                                                       | The same host over an encrypted file; `init` then carries `dataKey`.                                                                                                                                                                                  |
| `createBackupService({ …, dataKey })`                                                                          | Every part of a backup encrypted; `inspect(path, { recoveryCode? })` and `restore(path, { recoveryCode? })` open one of another computer. `dataKey` may answer null while the computer has no key: `inspect().dataKey` is then the key the code gave. |
| `resolveDataKey({ vault, dataFile, name? })`                                                                   | A start's key: `ready`, `created` (with `recoveryCode` and `confirm`) or `needs-code` (with `recover(code)`).                                                                                                                                         |
| `storeDataKey({ vault, dataKey, name? })`                                                                      | Keeps a key as this computer's with its code taken as printed: a renewed code once it is confirmed, or a key `unwrapDataKey` gave for a file this computer's key does not open.                                                                       |
| `createDataKey()`, `renewRecoveryCode(dataKey)`, `unwrapDataKey(recovery, code)`, `readRecoveryEnvelope(path)` | The parts of it: a new key, a new code for the same key, the key back from a file's envelope and its code.                                                                                                                                            |
| `sealFile(dataKey, name, bytes)`, `openSealedFile(dataKey, name, bytes)`, `isSealed(bytes)`                    | An attachment, encrypted and bound to its file name.                                                                                                                                                                                                  |
| `openEncryptedCopy(path, dataKey, migrations?)`                                                                | A copy that stands alone (`copy-to`, the copy before a migration) as an in-memory database; the file is only read.                                                                                                                                    |

### SQLite contract layer (`@handijitcom/data/sqlite`)

Every function takes the program's own connection (a node:sqlite `DatabaseSync`, or the `raw` or
`connection` of `openDatabase`; `connection` prepares a statement once and reuses it) or a data context made from it; the entry imports the pure entry and the
codec by name, `@handijitcom/tr` and `node:crypto`.

| Name                                                                                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrateModule(db, { name, steps, adopt?, transaction? })`, `moduleSchemaVersion`                              | A package's tables to their latest version in one transaction, recorded in `<name>_schema`; tables newer than the steps throw `SchemaTooNewError`.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `migrateDataTables(db)`, `DATA_SCHEMA_STEPS`, `COMMON_COLUMNS_SQL`, `SEARCH_COLUMN_SQL`, `liveUniqueIndexSql`  | `data`'s own tables (see [Tables](#tables)); the DDL of the common columns and of a live-rows unique index.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `createDataContext(db, { actor?, transaction?, now?, beforeWrite?, texts? })`                                  | One file's context: its node, its clock (seeded from the journal), its journal, the write hook (a closed period refuses there). A chain an earlier sample removal broke (the load's journal entries removed, each named by a `purge` of `data_journal`) is relinked once on open and the relink recorded (`data.journal_relinked`); any other break is left for `verify`.                                                                                                                                                                                                              |
| `createStore(context, table)`                                                                                  | `insert`, `get`, `require`, `list`, `count`, `update(id, version, patch)`, `remove`, `restore`, `setLocal`, `link`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `createUndoStack(context, { tables, limit? })`                                                                 | `track(label, work)`, `undo`, `peek`, `steps`, `clear`: the undo stack from the journal, under the optimistic lock (data contract §9.3).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `exportDataArchive(context, tables, { now? })`, `readDataArchive`, `restoreDataArchive`                        | The open-format full archive (§12.4): `schema.json` and one raw CSV per synced table; back into the same engine with ids kept, conflicts listed.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `createImportProfiles(context)`                                                                                | `save`, `update`, `remove`, `get`, `list(kind)`, `setWatchedFolder(id, folder)`, `watched()`: saved import formats in `data_import_profile` (synced, soft-deleted, unique name per kind; the watched folder local).                                                                                                                                                                                                                                                                                                                                                                    |
| `applyKeyedRows(store, { key, rows, existing?, missing?, apply })`, `undoKeyedEntry(store, entry)`             | Update by key: each row finds the live record by its key column(s) and updates what differs or adds one; empty, repeated and ambiguous keys are errors; the report and undo steps fit the import pipeline.                                                                                                                                                                                                                                                                                                                                                                             |
| `createJournal(db, …)`, `GENESIS_HASH`, `sha256Hex`                                                            | The journal on its own: `append`, `event`, `read`, `changedRows`, `lastSeq`, `verify`, `redact`. A context has one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `packJournal(db, transaction, { before, limit })`, `packedEntries(db, query?)`                                 | Entries before an instant into compressed blocks (an encrypted host does it at rest), and the packed ones back as they were, for a question the journal's own `read` does not answer. A chain that does not verify is not packed.                                                                                                                                                                                                                                                                                                                                                      |
| `createSequences(context)`                                                                                     | `next(key, { prefix?, width?, node? })`, `peek`, `ensureAtLeast`, `format`: gapless series in the caller's transaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `createTree(db, { table, parentColumn?, idColumn?, liveOnly? })`                                               | `ancestors`, `descendants`, `path`, `depth`, `wouldCycle`, `assertParent` (`TREE_CYCLE`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `initCompany`, `readCompany`, `updateCompany`, `createCompanyStore`                                            | The file's `data_company` row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `readCompanyLogo`, `writeCompanyLogo`, `COMPANY_LOGO_MAX_BYTES`                                                | The company's logo as a printout embeds it (`data_company_logo`, one row): `{ bytes, mime }` or null; a write takes the image's bytes (PNG, JPEG, WebP or a drawing-only SVG (2.4: no script, event attribute or remote reference), read from the bytes, at most 1 MB; otherwise `INVALID`) or null to remove it.                                                                                                                                                                                                                                                                      |
| `readNode`, `ensureNode`, `renewNode`, `setNumberPrefix`                                                       | The file's `data_node` row: node id, origin, number prefix.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `seedSampleData`, `markSample`, `isSample`, `isSampleable`, `countSamples`, `notSampleSql`, `removeSampleData` | Sample data marked in `data_sample`, skipped by counts, removed in one step. Data's own bookkeeping (the journal, the marks, the node, the schema version, a 1.x file's maps, the logo) is never sample data (`isSampleable`): the journal stays whole and the removal appends a `purge` per row after it. A number series the sample started (`markSample(context, "data_sequence", keys)`) keeps its value in the journal (`data.sample_series`) and starts again at 1 with the removal only when no number was drawn from it since; else it counts on, so no number is given twice. |
| `mergeRecords`, `mergedId`, `purgeRecord`                                                                      | Two records into one (`data_merge_map`); disposal with a journal redaction and a tombstone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `legacyCompanyId`, `legacyId`, `mapLegacyIds`, `legacyIdOf`                                                    | The deterministic UUIDv7s of a 1.x file's integer ids (`data_legacy_map`); a shipped row maps to its `fixedId`; `collect: false` streams millions of rows without a map.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `legacyKeyId`, `fixedId`                                                                                       | A 1.x row keyed by text (`oldestAt + offset`, the offset the caller's); a shipped row's fixed id (time 0, `SHA-256("<entity>\|<key>")`).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `writeLegacyOrigin`, `readLegacyOrigin`                                                                        | A moved file's origin record (`data_legacy_origin`, one row): company id, oldest instant, first warehouse's instant, `stable`, source program and version.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `importLegacyJournal(context, { rows, eventPrefix, actorOf, deviceOf, targetOf? })`                            | A 1.x `audit_log` into the journal as `<prefix>.<action>` events in old id order, the original instant in `legacy_at`, the chain rebuilt from its start.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `runLegacyMigration(db, work, { onProgress?, userVersion? })`, `LegacyMigrationError`                          | One `BEGIN … COMMIT` with foreign keys off outside it, `foreign_key_check` before the commit, `user_version`, progress with the time left.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `savepointTransaction(db, name?)`, `identifier`, `hasTable`                                                    | The helpers they are built on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Types: `SqlConnection`, `SqlStatement`, `SqlValue`, `Transaction`, `DataContext`,
`DataContextOptions`, `WriteEvent`, `Store`, `ListOptions`, `DeletedFilter`, `WriteOptions`,
`Journal`, `JournalEntry`, `JournalInput`, `JournalOp`, `JournalVerification`, `PackedQuery`,
`ModuleMigration`, `ModuleStep`, `ModuleAdoption`, `Sequences`, `SequenceFormat`,
`SequenceNumber`, `Tree`, `TreeOptions`, `CompanyRow`, `CompanyInput`, `NodeRecord`,
`NodeOrigin`, `SampleSeeder`, `MergeRecordsOptions`, `MergeReference`,
`PurgeOptions`, `LegacyIdInput`, `LegacyKeyIdInput`, `LegacyRow`, `LegacyTime`,
`MapLegacyIdsInput`, `LegacyOrigin`, `LegacyOriginInput`, `LegacyAuditRow`,
`ImportLegacyJournalOptions`, `LegacyJournalReport`, `LegacyMigrationOptions`,
`LegacyMigrationProgress`, `LegacyMigrationStep`, `ForeignKeyViolation`, `UndoStack`, `UndoStackOptions`,
`UndoStep`, `ArchiveSchema`, `ArchiveTable`, `ArchiveColumn`, `DataArchive`, `ArchiveRestore`,
`ImportProfile`, `ImportProfiles`, `KeyedImportOptions`, `KeyedImportReport`, `KeyedRowOutcome`,
`KeyedUndoEntry`.

### Sheet (`@handijitcom/data/sheet`)

| Name                                                                                                                                                                                                                                                                        | What it does                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readSpreadsheet(bytes, fileName, { maxBytes?, maxRows?, fixedWidth?, delimiter?, texts? })`                                                                                                                                                                                | xlsx/xlsm and CSV/TSV/TXT into sheets; never throws for the file. Old `.xls` and password-protected files are named as such. Defaults: 50 MB, 200 000 rows.                                                                               |
| `parseFixedWidth(text, { columns, skipLines? }, maxRows?)`                                                                                                                                                                                                                  | A fixed-width text cut into cells at character positions; `readSpreadsheet`'s `fixedWidth` reads such a file of any extension.                                                                                                            |
| `readSpreadsheetFile(path, options?)`                                                                                                                                                                                                                                       | The same from disk, its size checked before a byte is read (for the data process).                                                                                                                                                        |
| `writeXlsx(tables)`, `writeCsv(columns, rows, { delimiter? })`, `exportTables(tables, format)`                                                                                                                                                                              | Excel with a frozen bold header, autofilter and number formats; CSV that Turkish Excel opens by double-click (BOM, `;`, decimal comma, formula injection neutralised). A table longer than a sheet goes on in the next one, `<name> (2)`. |
| `buildDataArchive(files, { readme? })`                                                                                                                                                                                                                                      | Every table a CSV in one zip: the open-format dump of all data.                                                                                                                                                                           |
| `listZip`, `extractZip`, `writeZip`, `SheetError`                                                                                                                                                                                                                           | An in-memory zip with zip-bomb caps (`MAX_ENTRY_BYTES` 100 MB, `MAX_TOTAL_BYTES` 300 MB).                                                                                                                                                 |
| `parseCsv`, `detectDelimiter`, `decodeCsvBytes`, `decodeWindows1254`, `buildCsv`, `readXlsx`, `buildXlsx`, `serialToDate`, `dateToSerial`, `sanitizeSheetNames`, `escapeAttr`, `escapeText`, `stripInvalidXml`, `zipDirectoryOf`, `parseZipDirectory`, `dosDateTime`, `ZIP` | The codec's parts. `buildXlsx(tables, now?, fallbackName?)` names a sheet left without a name (default `Sayfa<n>`).                                                                                                                       |

### Electron (`@handijitcom/data/electron`)

| Name                                                                     | What it does                                                                                                                                                               |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createDataClient({ spawn, init, logger, slowMs?, timeoutMs?, texts? })` | One promise per request; a dead process is started again on the next request. `init` may be a function that resolves to the request (a key that comes from the key store). |
| `forkDataProcess(utilityProcess, modulePath, { serviceName })`           | The `spawn` for it, with `--expose-gc`.                                                                                                                                    |
| `serveDataProcess(parentPort, host, { restAfterMs?, onExit?, texts? })`  | The utility process's entry: answers, copies on a thread, rests when idle; an answer it cannot send fails as `INTERNAL`.                                                   |
| `serveServiceOverIpc({ ipcMain, channel, dispatch, allow, context? })`   | A service's handler in main: the sender check, then the dispatcher.                                                                                                        |
| `ipcInvoke(ipcRenderer, channel)`                                        | The preload's `invoke` for `createServiceClient`.                                                                                                                          |

## Guides

### An import

```ts
import { createImportPipeline } from "@handijitcom/data";
import { createImportBatchStore } from "@handijitcom/data/node";

const imports = createImportPipeline({
  db,
  batches: createImportBatchStore(db),
  // Reads and checks every row; with `apply`, writes it and returns how to take it back.
  process: (request, rows, apply) => readProducts(request, rows, apply),
  undo: (entry) => takeBack(entry), // { done, skipped }
  onCommit: (batchId, request, { report }, at) =>
    audit(at, "import", batchId, report),
});

const report = imports.preview(request, rows); // nothing written
const result = imports.commit(request, rows); // { ok: false, code: "HAS_ERRORS" } or the batch
imports.undoBatch(result.batchId); // newest step first; a step that fails rolls back alone
```

A recurring file (a bank's statement, a supplier's list) is read and mapped the same way each
time: save the wizard's choices as a format and apply it to the next file. A fixed-width file
(an older system's export) is read by its column layout. Cells are trimmed; a column with
`trim: false` keeps its spaces (`{ start: 12, width: 40, name: "Cevap", trim: false }`), so a blank
first answer of an optical form does not move the others. A line that ends early gives a shorter
cell. The saved format carries the option.

```ts
import {
  applyImportProfile,
  pickImportProfile,
  profileReadOptions,
  toImportProfile,
} from "@handijitcom/data";
import { readSpreadsheetFile } from "@handijitcom/data/sheet";
import { createImportProfiles } from "@handijitcom/data/sqlite";

const profiles = createImportProfiles(context);
profiles.save({
  kind: "banka-ekstre",
  name: "Ziraat",
  settings: toImportProfile({
    headerRow,
    mapping,
    headers,
    fixedWidth: {
      columns: [
        { start: 0, width: 10, name: "Tarih" },
        { start: 10, width: 30, name: "Açıklama" },
        { start: 40, width: 12, name: "Tutar" },
      ],
    },
  }),
});

const saved = profiles.list("banka-ekstre");
const sheets: SampledSheet[] = pickedSheets; // the picked file's sheets, first rows as text
const profile = pickImportProfile(saved, sheets, FIELDS); // the bank whose headers it finds
const read = readSpreadsheetFile(path, profileReadOptions(profile.settings));
const { sheetIndex, headerRow, mapping, missing } = applyImportProfile(
  profile.settings,
  sheets,
  FIELDS
);
// missing is empty: import without the wizard's questions
```

A file that updates records it names (an optical reader's student numbers, a deduction file's
member numbers, a meter file's meter and period) is imported by key. The profile keeps the key
fields (`toImportProfile({ …, keyFields: ["number"] })`), and `applyKeyedRows` is the
pipeline's `process`:

```ts
import { applyKeyedRows, undoKeyedEntry } from "@handijitcom/data/sqlite";

const results = createImportPipeline({
  db,
  batches: createImportBatchStore(db),
  process: (request, rows, apply) =>
    applyKeyedRows(students, { key: "number", rows, missing: "error", apply }),
  undo: (entry) => undoKeyedEntry(students, entry), // skipped when changed since
});
```

A watched folder (`createWatchedFolder` in `/node`) is tied to its format with
`profiles.setWatchedFolder(profile.id, folder)` (null unties it). The folder is a path of this
computer, so it is a local column: it changes no `version`, is never synced and stays out of
the archive. `profiles.watched()` lists the live formats with a folder, of every kind, for the
watcher to start one per folder.

A snapshot import compares a recurring list with its previous batch from the same source and
closes what is gone (an open-items list from the accounting program):

```ts
import {
  createImportSnapshotStore,
  importSnapshotTableSql, // in the migration, after importBatchTableSql()
} from "@handijitcom/data/node";

const snapshots = createImportSnapshotStore(db);
const openItems = createImportPipeline({
  db,
  batches: createImportBatchStore(db),
  snapshot: {
    store: snapshots,
    keysOf: (request, rows) => ({
      sourceKey: `open-items:${request.accountId}`,
      keys: rows.map((row) => row.ref),
    }),
  },
  process: (request, rows, apply) => {
    const gone = snapshots.missing(
      `open-items:${request.accountId}`,
      rows.map((row) => row.ref)
    );
    return writeAndClose(rows, gone, apply); // undo steps reopen what was closed
  },
  undo,
});
```

### Undo

```ts
import { createUndoStack } from "@handijitcom/data/sqlite";

const undo = createUndoStack(context, { tables: registry });
undo.track("Cari kart düzenlendi", () => contacts.update(id, version, patch));
undo.undo(); // the old values back, journaled "Geri alındı: Cari kart düzenlendi"
// someone else changed the record in between → VERSION_CONFLICT, nothing written, the stack emptied
```

An insert is taken back by a soft delete, a soft delete by a restore, a field change by its old
values, a local column without moving the version. A ledger
row, a disposed record and a final document cannot be taken back (`UNDO_NOT_POSSIBLE`,
`DOCUMENT_FINAL`): those are corrected by a reversing row. "In between" means any write the
stack did not make, a local column's included: after the stack's last write to the record, or
between two of its steps (step 1 sets A→B, someone sets B→Z, step 2 sets Z→C: step 2 goes back
to Z, step 1 is then refused instead of writing A over Z).

### The open archive

```ts
import {
  exportDataArchive,
  restoreDataArchive,
} from "@handijitcom/data/sqlite";

const zip = exportDataArchive(context, registry); // schema.json + tables/<table>.csv
const { inserted, unchanged, linked, conflicts, unknownTables } =
  restoreDataArchive(context, zip, registry);
```

Main, ledger, document, content and package tables travel; derived, auxiliary and reference
tables and local columns do not (data contract §12.4). Each CSV holds the stored values: whole
numbers raw, text quoted, NULL empty, bytes base64; `schema.json` names each column's type,
scale and reference and each module's schema version. Every value travels as the file holds
it. A restore keeps every id, version and
instant, journals each row, refuses an archive of a newer schema and writes over nothing
(data contract §11.5, each meeting listed in `conflicts` and recorded in the journal as a
`data.archive_conflict` event with the archive's values):

- a record whose business key (`businessKey` in its declaration) another record holds is added
  with the key made distinct, `<key>-<source node's short name>` (`C00002-A3F`, then
  `C00002-A3F-2`), as `renamed`;
- a record the file holds under the same id with other values stays as the file has it
  (`different`): the three-way merge needs the common ancestor a sync keeps, an archive has none;
- a unique column no declaration names a business key leaves the record out (`unique`), and a
  record that points at a left-out one (a declared `references` column) is left out with it
  (`dependent`, `on` naming the record it needs), wherever it stands in the archive: a tree's
  child ahead of its parent, or a reference cycle, goes out too: when a pass added rows before
  what they point at was left out, the restore runs once more with those rows, and every row
  pointing at them in turn, left out from the start, each keeping its reason (in a cycle the
  row whose unique value is taken stays `unique`, the other is `dependent` on it), so a chain
  of any depth costs one more pass; the write hook sees the rows of each pass, the file only
  the last one;
- a ledger row (or a document final on both sides) follows the ledger rule: its content is
  compared without the bond columns (`reversed_by`), `version` and `updated_at`. The same
  content is unchanged; a bond merges last writer wins (`linked` counts the rows whose bond
  the archive filled in), and two different bonds (a double reversal) are also listed as
  `link`. A bond written is a write (§2.1): the row's `version` goes past the file's (the
  larger of the two, at least one more), its `updated_at` is the winning side's, and the
  journal entry takes the file's own clock, so the journal's instants only grow (§5.3). Different content under one id is an integrity error: the restore is refused with
  `ARCHIVE_LEDGER_CHANGED` and nothing is written.

The folded key column and `search` are rebuilt from the values, never taken from the archive,
so a forged key cannot slip past the live unique index (§8.4); an archive that gives a folded
key without the column it is made of is `ARCHIVE_INVALID` (`details.table`/`column`). A record
an earlier restore renamed counts as unchanged, so a rename is recorded once however often the
same archive comes back; that holds both ways and for ledger rows too (a ledger row differing
only by the renamed key is not `ARCHIVE_LEDGER_CHANGED`): the file holding `<key>-<source node>`
for the archive's `<key>`, or an archive taken back from a node that renamed this file's record
giving `<key>-<this node>` for the file's `<key>` (the file keeps its own key); the other meetings (`different`, `unique`, `dependent`, a `link` the
file's bond wins) are what the file and the archive still disagree on, so each restore lists
them in `conflicts` and records them in the journal again. A row that still points
at a record neither the archive nor the file gives (a reference the declaration does not name,
or a damaged archive) refuses the restore with `ARCHIVE_REFERENCE` before the commit, instead
of SQLite's own "FOREIGN KEY constraint failed".

### Search

```ts
// In a migration:
db.exec(searchIndexTableSql("product_search"));
// In the engine:
const search = createSearchIndex(db, "product_search");
search.put(product.id, product.code, product.name, product.brand);
search.match("şişe su"); // ids, best first; null for an empty query
```

### An encrypted data file

For a program that keeps health records. SQLite has no encryption of its own, so the database runs
in the data process's memory and the disk holds only AES-256-GCM: a copy of the whole database
(`veri.db`) and a journal of what each request wrote since (`veri.db-gunluk`). The program's
engine, its operations and its migrations stay as they are.

```ts
// The data process: one option.
const host = createDataHost({ ...options, encrypted: true });

// Main, once the window is up (the key store may ask the user).
const secrets = createSecretStore(); // @handijitcom/electron/main, 2.2 or later
const found = await resolveDataKey({ vault: secrets, dataFile });
if (found.status === "created") {
  await showAndPrint(found.recoveryCode); // once; it is stored nowhere
  await found.confirm(); // until then, every start gives a new code
}
const dataKey =
  found.status === "needs-code"
    ? await found.recover(await askForCode()) // RECOVERY_CODE_MISTYPED, RECOVERY_CODE_WRONG
    : found.dataKey;

const data = createDataClient({
  spawn,
  logger,
  init: { type: "init", dataDirectory, backupDirectory, dataKey },
});
const backups = createBackupService({
  ...backupOptions,
  dataKey: () => dataKey,
});
```

A backup of another computer answers `RECOVERY_CODE_NEEDED`; ask for the code printed there and
call `restore(path, { recoveryCode })`. The restored data and attachments come under this
computer's key, so its own printed code is the one that counts from then on. The program encrypts
its attachments with `sealFile` when it writes them and opens them with `openSealedFile`. When the
operating system offers no encryption, `resolveDataKey` rejects with the vault's error: nothing is
created and nothing is written plain.

### A damaged file: a sound backup, or starting over

```ts
const manifest = await data.request<DataManifest>({ type: "manifest" });
if (manifest.health === "corrupt") {
  const [newest] = await backups.listSound(); // read whole: these would restore
  if (newest === undefined)
    await backups.reset(); // the program opens empty
  else await backups.restore(newest.path);
  // Either way the damaged file is renamed aside and kept.
}
```

### Restoring with a program's own check

```ts
await backups.restore(path, {
  verify: async (databasePath) => {
    const hasUsers = await data.request<boolean>({
      type: "probe",
      path: databasePath,
      name: "users-enabled",
    });
    if (!hasUsers)
      throw new BackupError(
        "Bu yedeği yalnızca yönetici geri yükleyebilir.",
        "REFUSED"
      );
  },
});
```

### The data contract in a package

A package declares its tables, migrates them with `migrateModule` from the host's migration
chain, and writes through stores:

```ts
import { defineTable, uniqueKey } from "@handijitcom/data";
import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  createSequences,
  createStore,
  liveUniqueIndexSql,
  migrateDataTables,
  migrateModule,
  SEARCH_COLUMN_SQL,
} from "@handijitcom/data/sqlite";

export const CARI_CONTACT = defineTable({
  name: "party_contact",
  prefix: "party_",
  class: "main",
  columns: {
    code: { type: "text", specName: "kod" },
    // The unique business key (§8.4, §11.5): uniqueKey(code), renamed on a collision.
    code_key: { type: "text", businessKey: "code" },
    name: { type: "text", specName: "unvan" },
    tckn: { type: "text", nullable: true },
  },
  search: ["code", "name"],
});

// A step of the program's migration chain: data's tables first, then each package's.
migrateDataTables(db.raw);
migrateModule(db.raw, {
  name: "party",
  steps: [
    `CREATE TABLE party_contact (${COMMON_COLUMNS_SQL}, code TEXT NOT NULL, code_key TEXT NOT NULL,
       name TEXT NOT NULL, tckn TEXT, ${SEARCH_COLUMN_SQL});
     ${liveUniqueIndexSql("party_contact_code_idx", "party_contact", ["code_key"])};`,
  ],
});

// In the engine: one context per open file.
const context = createDataContext(db.connection, {
  transaction: db.transaction,
  actor: () => currentUserId, // an access user id, or null
  beforeWrite: (event) => periodLock.check(event), // throw to refuse
});
const contacts = createStore(context, CARI_CONTACT);
const code = createSequences(context).next("party.contact", {
  prefix: "C",
  width: 5,
}).text;
const contact = contacts.insert({
  code,
  code_key: uniqueKey(code),
  name: "Ayşe Işık",
});
contacts.update(contact.id, contact.version, { name: "Ayşe Yılmaz" }); // VERSION_CONFLICT if stale
contacts.remove(contact.id, 2); // soft delete; restore(id, 3) brings it back
```

A ledger table's rows are only added; its bond column (`reversed_by`) is written once with
`link`. A document's rows change until its `final` column is set, then only its bond columns.

### A service across Electron IPC

One method list gives both halves; a refusal arrives with its class, code and fields:

```ts
// shared: the package's error class and method list
export class CariError extends ServiceError<"INVALID" | "NOT_FOUND"> {
  constructor(
    message: string,
    code: "INVALID" | "NOT_FOUND",
    fields: FieldIssue[] = []
  ) {
    super(message, code, { fields });
    this.name = "CariError";
  }
}
export const CARI_METHODS = ["listContacts", "saveContact"] as const;

// main
const dispatch = createServiceDispatcher<
  CariApi,
  (typeof CARI_METHODS)[number],
  string
>({
  methods: CARI_METHODS,
  service: (actorId) => cariFor(actorId),
  writes: ["saveContact"],
  readOnly: () => !license.isWritable(), // READ_ONLY without calling the service
});
serveServiceOverIpc({
  ipcMain,
  channel: "cari",
  dispatch,
  allow: isOwnFrame,
  context: userOf,
});

// preload
contextBridge.exposeInMainWorld("cariInvoke", ipcInvoke(ipcRenderer, "cari"));

// renderer
const cari = createServiceClient<CariApi>({
  methods: CARI_METHODS,
  invoke: window.cariInvoke,
  errors: {
    CariError: (f) => new CariError(f.message, f.code as never, [...f.fields]),
  },
});
```

A `ServiceError` thrown in the data process reaches main whole too: the data host sends its
name, fields and details, and the client rebuilds them on the `DataError` it rejects with.

A service answered **in the data process** goes through an `op` channel, and the data host
posts what an op returns at once: use `createSyncServiceDispatcher` there (same options, it
answers the `ServiceReply` itself, and a method that answers a promise is a `TypeError`):

```ts
// data process: one op channel carries { method, args }
const dispatch = createSyncServiceDispatcher<Records>({
  methods,
  service: store,
});
const ops = {
  records: (input: unknown) => {
    const { method, args } = (input ?? {}) as {
      method?: unknown;
      args?: unknown;
    };
    return dispatch(method, args);
  },
};
```

An answer the data process cannot send (a promise, a function, anything structured clone
refuses) fails only its request, as an `INTERNAL` `ServiceError` (`DATA_TEXTS.host.internal`)
whose details main's client logs; the process stays up.

### Moving a 1.x file

The pieces of a 1.x migration (data contract §10.2): the engine orders the
packages; `data` keeps the id map, the origin, the audit log and the transaction.

```ts
runLegacyMigration(
  db,
  ({ progress }) => {
    migrateDataTables(db);
    writeLegacyOrigin(db, {
      ...origin,
      sourceProgram: "ornek-program",
      sourceVersion: "v21",
    });
    mapLegacyIds(db, { companyId, table: "unit", oldestAt, rows: units }); // seeds carry fixedId
    let done = 0;
    mapLegacyIds(db, {
      companyId,
      table: "movement",
      oldestAt,
      rows: pagedMovements(db), // a generator over `WHERE id > ? LIMIT 1000`
      collect: false, // no Map of 5 million entries
      onRow: () => progress(++done, movementCount, "movement"),
    });
    importLegacyJournal(createDataContext(db), {
      rows: { table: "audit_log" },
      eventPrefix: "stock.audit",
      actorOf: (userId) => legacyIdOf(db, "app_user", userId),
      deviceOf: (deviceId) => legacyIdOf(db, "lan_device", deviceId),
    });
    // … every package copies its own tables …
  },
  { userVersion: 22, onProgress: show } // foreign_key_check before the commit
);
```

A 1.x backup is brought up while it is restored, in a folder of its own; the data is replaced
only when the whole upgrade worked:

```ts
await backups.restore(path, {
  upgrade: async (databasePath, { legacyAttachments }) => {
    // the frozen v1–v21 steps and the contract migration, on this copy (closed when done);
    // the stored origin of this company (readLegacyOrigin) when the backup is of it;
    // legacyAttachments: [{ name, path }] of `gorseller/`, for the document store
  },
});
```

### The journal, the sync and disposal

```ts
context.journal.event({
  type: "approval.decided",
  table: "approval_request",
  rowId,
  data: { step },
});
context.journal.verify(); // { ok: true, count, lastHash } or the first break
context.journal.changedRows({ after: peer.lastSentSeq }); // what a sync package carries

const merged = mergeRows({
  table,
  base,
  local,
  incoming,
  mergedAt: context.now(),
});
// merged.conflicts → sync_conflict; never a silent loss

purgeRecord(context, { table: CARI_CONTACT, id, reason: "KVKK" }); // row, journal values and reasons, tombstone
```

### Companies, the watched folder, sample data

```ts
const companies = createCompanyRegistry({ root: app.getPath("userData") });
const company = companies.create({ name: "Merkez" });
const { database } = companies.paths(company.id); // open it, then initCompany(context, { id: company.id, name })
companies.grant("Ayşe", company.id); // folded: "AYSE" → [company.id]
companies.listFor("ayse"); // the files the signed-in user may open

// A consolidated report reads other company files next to the open one, read-only.
const attached = attachCompanies(db, [{ id, name, path }]);
const totals = attached.queryEach(
  (schema) => `SELECT SUM(total) AS total FROM ${schema}.sale`
); // rows with company_id, company_name
attached.detach();

const inbox = createWatchedFolder({
  directory: scanFolder,
  accept: (name) => /\.(pdf|jpe?g)$/i.test(name),
});
inbox.start((files) => notify(files));

seedSampleData(context, [seedContacts, seedProducts]); // every insert marked
removeSampleData(context, registry); // only the marked rows, references first; the journal stays whole
```

## Tables

`@handijitcom/data` owns these tables (data contract §1.1); `migrateDataTables` makes them and
`DATA_TABLES` declares them. Register them first in a program's registry.

| Table                 | Class               | Synced | What                                                                                                                                                                                                                                          | Contract name                                        |
| --------------------- | ------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `data_company`        | main (one row)      | yes    | The company the file is: name, legal name, tax office and number, address with its district, province and postal code, a sole proprietor's first and last name, phone, e-mail, logo, `time_zone` (`Europe/Istanbul`), `base_currency` (`TRY`) | `firma` (no `firma_id` anywhere)                     |
| `data_node`           | auxiliary           | no     | This installation: `node_id`, `created_at`, `origin` (`new`, `restored`, `moved`, `branch_copy`), `restored_from_backup`, `number_prefix`                                                                                                     | `data_node`                                          |
| `data_journal`        | auxiliary           | no     | The audit trail: `seq`, `at`, `actor_user_id`, `actor_node_id`, `table_name`, `row_id`, `op`, `version`, `changes`, `reason`, `prev_hash`, `hash`, `salt`                                                                                     | `data_journal`                                       |
| `data_merge_map`      | ledger              | yes    | Merged records: `table_name`, `old_id`, `new_id`                                                                                                                                                                                              | `data_merge_map`                                     |
| `data_tombstone`      | ledger              | yes    | Destroyed records: `table_name`, `row_id`, `purged_at`                                                                                                                                                                                        | `data_tombstone`                                     |
| `data_sample`         | auxiliary           | no     | Sample rows: `table_name`, `row_id`                                                                                                                                                                                                           | `data_sample`                                        |
| `data_sequence`       | auxiliary           | no     | Number series: `key`, `value`                                                                                                                                                                                                                 | sayaç                                                |
| `data_legacy_map`     | auxiliary           | no     | A 1.x file's integer ids and their UUIDv7s: `table_name`, `old_id`, `new_id`                                                                                                                                                                  | `legacy_map` (with the `data_` prefix, catalog §2.6) |
| `data_legacy_origin`  | auxiliary (one row) | no     | Where a file moved from 1.x came from: `company_id`, `oldest_at`, `first_depot_at`, `stable`, `source_program`, `source_version`, `recorded_at`                                                                                               | köken kaydı (stock extraction §7.2)                  |
| `data_company_logo`   | auxiliary (one row) | no     | The company's logo as a printout embeds it: `mime`, `bytes`, `updated_at` (in the file, so a backup carries it)                                                                                                                               | logo                                                 |
| `data_import_profile` | main                | yes    | Saved import formats: `kind`, `name`, `name_key` (unique per kind among live rows), `settings` (JSON), `watched_folder` (local)                                                                                                               | kayıtlı biçim profili                                |
| `data_schema`         | auxiliary           | no     | The version of these tables (4)                                                                                                                                                                                                               | `<önek>_schema`                                      |

Common columns, as everywhere: `id` (UUIDv7), `version` (`surum`), `created_at`
(`olusturma_zamani`), `updated_at` (`guncelleme_zamani`), `deleted_at` (`silindi`, an instant).

## Semantics

- **Power cut**: WAL with `synchronous = FULL`; a committed transaction survives a crash and a
  power cut.
- **Migrations**: forward only, `version` 1, 2, 3…; before a migration changes a file that has
  data, `beforeMigrate` (the host: a `VACUUM INTO` copy in the backup folder,
  `surum-<from>-<to>-oncesi-<time>.db`). A copy cut short (a full disk) is removed with its
  journal and the start fails with `DISK_FULL`; the next start tries again. A file newer than
  the migrations is refused untouched: the init and every later request fail with
  `SCHEMA_TOO_NEW` and a sentence that says to update the program.
- **Integrity**: a file up to 128 MB is checked (`quick_check`) at every start; a larger one
  only after a session that did not close (the open marker `veri.db.acik` is left behind) and
  up to 1 GB. Damage found then, or met by any query later (the summary, the program's
  `onOpen`, an operation), closes the file and writes the damage marker `veri.db.hasarli`:
  from then on, at every start and whatever the file's size, the manifest says
  `health: "corrupt"` and every request but `manifest`, `replace-with` and `reset` answers
  `DATA_CORRUPT`, until a restore or a reset sets the file aside.
- **A folder that may not be written**: the data folder and file are checked before SQLite
  opens them (SQLite would open a read-only file read-only without a word). A read-only
  folder, file or volume fails the init and every later request with `READ_ONLY` and a
  sentence with the remedy; nothing is written and no mode is changed (`restrict` never adds a
  permission). A backup folder that may not be written answers `READ_ONLY` too.
- **Restore**: the candidate is opened on its own connection and checked whole
  (`integrity_check`) before anything changes; it is copied beside the data file, synced and
  renamed over it, so a crash at any moment leaves the old file or the new one (the next start
  finishes or drops a half-done restore). A damaged file is renamed aside (`.bozuk-<time>`),
  never deleted; without a safety backup the replaced file stays as `.onceki-<time>`. The
  service asks for the current manifest only to decide on the safety backup: a host that
  cannot answer it does not block the restore.
  `checkCandidate(db)` asks the engine about the backup's database first, while the data is in place.
  The backup's attachments are written before the data is replaced: a full disk or a damaged part
  stops the restore while nothing has changed.
- **A backup brings destroyed records back.** With `onRestored(engine, { at, destroyed, complete })`
  the host names, after a restore, every `purge` entry of the replaced data that the restored data
  does not have: destroy those records again; `anonymized` names the columns when the row itself stayed.
  A row that only let go of a destroyed one (`changes: { detached: [...] }`) is not named. The note is kept beside the data
  (`veri.db.geri-yuklendi`, encrypted for an encrypted file) until the call has returned, so a program
  that stopped is told at its next start. `complete: false`: the replaced file was damaged and its
  disposals are unknown. On another computer nothing is known of disposals after the backup.
- **An encrypted file** (`encrypted: true`):
  - A request's changes (a SQLite session's changeset) are appended to the journal and synced before
    it is answered. When the disk refuses, the request fails (`DISK_FULL`) and the file is opened
    again as the disk has it, so memory never shows work that was not saved. What an
    engine writes after its answer (a step it awaited) is saved with the next request or at rest.
  - A new copy is written instead of a journal record for what a session does not record (a schema
    change, a table without a primary key, a `NULL` key), for a request of more than 100,000 rows or
    256 MB, once the journal passes 256 MB (16 MB and a tenth of the database at rest), and after a
    `purge` entry in `data_journal`. After a `purge` the search indexes are merged first; a copy holds
    rows, not pages, so the destroyed values are in no file.
  - `writeCopy()` in the engine's context does the same on demand, outside a transaction, and has
    reached the disk when it returns: call it when a disposal ends (`afterPurge`).
  - The copy and the journal are replaced by renames of whole, synced files, and a copy names the one
    it replaced, so a stop at any moment leaves one matching pair. A last record cut while it was
    written (never answered) is dropped at the next start. Any other break is damage
    (`health: "corrupt"`): a changed byte, a record moved, repeated, left out or brought from another
    file, a journal of another copy, a copy without its journal. Only the last record of a session
    that did not close cannot be told apart from a cut one, nor whole records removed from the end.
  - Search indexes (FTS5) replay with the journal and are the same as before, not rebuilt.
  - The key: 32 random bytes; each file is encrypted under its own key derived from it (HKDF-SHA-256)
    with a random nonce per record. The recovery code (130 random bits and two check letters)
    wraps it through scrypt; that envelope is in every file's header. `ENCRYPTION_KEY_MISSING`,
    `ENCRYPTION_KEY_WRONG` and `NOT_ENCRYPTED` leave the files as they are.
  - A sort never spills to a temporary file. What the operating system itself writes of the
    process's memory (swap, hibernation) is outside the package's reach.
  - `OUT_OF_MEMORY`: the computer's memory did not suffice; nothing is lost.
  - A copy is written and read in parts of 32 MB, so neither needs the whole database a second time in
    memory (see [Performance](#performance)). The indexes are not in the copy; opening makes them.
    A file or a backup of an earlier version opens; an earlier version refuses one of 2.17
    (`SCHEMA_TOO_NEW`) and leaves it as it is.
  - The largest database is 1,900 MB; an operation that grows it further is refused with
    `DATA_TOO_LARGE`, while opening, reading, exporting, destroying and the channels of `takenWhenFull`
    go on. `{ type: "capacity" }` answers `DataCapacity` (`bytes`, `maxBytes`,
    `monthsLeft` at the pace of the last 90 days; null for a plain file): warn before it is full.
  - Journal entries older than 90 days are packed at rest (`packJournal`) into compressed blocks of
    1,000 (`data_journal_pack`, a table only such a file has). `journal.read`, `changedRows`, `verify`
    and `redact` go through them; a statement over `data_journal` sees the last 90 days only. A break
    in the chain is then named by its block's first entry. A plain file's journal stays rows. `queryCompanies`, `attachCompanies` and a restore's `upgrade` do
    not read encrypted files.
- **Backups**: one zip (`manifest.json`, `veri.db`, `gorseller/…`), written as `.yaziliyor`
  and renamed once whole, in the backup folder and in the second folder alike. The manifest
  is the data's manifest (`schemaVersion`, the summary's keys, `health`), then `program`,
  `productName`, `version`, `createdAt`, `kind` and the attachment list under
  `attachments.manifestKey` (default `attachments`; a program whose backups said `images`
  keeps that key). `inspect` reads that key, `attachments` or `images`. Automatic
  backups rotate (`keepAuto`); a backup dated in the future is never deleted. A plain zip
  without ZIP64: up to 4 GiB per part and 65 535 parts. An encrypted program's `manifest.json`
  says only whose backup it is; the data's manifest is encrypted beside it (`manifest.sifreli`).
- **A backup never drops a file silently.** Every file the data host's `attachments` names is in the
  backup or in `missing` (the entry `create` returns, the settings' `missing`, the manifest's
  `missingAttachments`): one that is not on the disk, may not be read, whose name is not a plain
  `<name>.<extension>`, or when the service was given no `attachments` folder. Name a file the way
  the user knows it, and say which ones are made again when they are gone:

  ```ts
  attachments: (db) => [
    { name: "9f2c….docx", label: "Sözleşme.docx" },
    { name: "9f2c…-thumb.jpg", isDerived: true },
  ];
  ```

- **Answers**: a failure crosses as `{ message, code }` only (no path, no SQL), plus `name`,
  `fields` and `details` for a package's `ServiceError`; the client rejects with a `DataError`
  that keeps them. The host's codes: `DATA_CORRUPT`, `DISK_FULL`, `READ_ONLY`,
  `SCHEMA_TOO_NEW`, `NOT_INITIALISED`, `DAMAGED_BACKUP`, `UNKNOWN_CHANNEL`, `UNKNOWN_PROBE`;
  the program's own codes pass through.
- **Record store**: every write runs in the context's transaction, calls `beforeWrite` first
  and appends one journal entry whose `at` is the row's `updated_at`. `update` reads the row,
  refuses a stale `version` (`VERSION_CONFLICT`, `details.currentVersion`), a deleted row
  (`DELETED`), a final document (`DOCUMENT_FINAL`) and a missing one (`NOT_FOUND`), writes
  only the fields that changed and rebuilds `search` when a search field changed. A ledger
  row's `update` or `remove` is a programmer's mistake (`TypeError`). Local columns change with
  `setLocal` only, without `version` or `updated_at`. Every value is stored and journaled as
  it is: there are no encrypted columns (the data stays on the customer's computer and its
  backups). A `json` column holds JSON text: an object, an array, a boolean or a finite number
  is written as JSON (`true`, `12.5`); what JSON would change without a word is refused anywhere in the value, at the top or
  nested (`TypeError` naming the column): a bigint, bytes (any typed array, a `Buffer`, an
  `ArrayBuffer`, a `DataView`), an invalid `Date`, an object that is neither plain nor has a
  `toJSON` (a `Map`, `Set`, `WeakMap`, `RegExp` or class instance), a function or symbol,
  `undefined` in an array, `NaN` and `±Infinity`. A value with its own `toJSON` (a valid
  `Date`) is written as JSON writes it, and what the `toJSON` returns is held to the same
  rule (a `Map` or `NaN` from it is refused). An `undefined` field of an object is left out,
  as JSON does; it reads back the same (`undefined`). Any other column refuses an
  object, a `Date` too (`TypeError`): JSON text is a json column's form only. A soft delete is
  one write instant: `deleted_at` equals `updated_at`.
- **Clock**: a context's clock starts after the journal's last instant, so the file's instants
  only grow even when the computer's clock is turned back; ids from `newId` only grow within
  a process (the 12-bit counter borrows the next millisecond).
- **Journal**: each entry's hash is `SHA-256(prev_hash + "\n" + canonical JSON of the entry)`,
  where the changes and the reason count by one SHA-256 over them and the entry's random `salt`.
  `redact` replaces a disposed row's changes with `{"$redacted": <that digest>}`, empties the reason
  and drops the salt: `verify` still passes and no guess can be tested. Entries without a salt (an
  earlier version's) are rewritten once, at the first redaction of one of them. The first entry
  follows `GENESIS_HASH` (64 zeros).
- **Module migration**: `<name>_schema (id = 1, version)`, one row per module.
- **Series**: `INSERT … ON CONFLICT DO UPDATE SET value = value + 1 RETURNING value` in the
  caller's transaction: a failed write gives its number back. The node's `number_prefix` comes
  first unless `node: false`.
- **Service bridge**: refusals are `ServiceError`s (and what `isRefusal` accepts, as
  `INVALID_INPUT`); a name outside the list is `UNKNOWN_METHOD`, arguments that are not a list
  `INVALID_INPUT`, a write while `readOnly()` `READ_ONLY`, a sender `allow` refuses
  `FORBIDDEN`; anything else is thrown in main for the host to log.
- **Client**: after `slowMs` (2 min) a request is logged, after `timeoutMs` (30 min) the
  process is stopped, which undoes the unfinished write, and the request fails with `TIMEOUT`.
- **A process that ends**: its pending requests fail with `PROCESS_EXIT` and the next request
  starts a new one. An exit with a code (a crash, the system killing it) is logged; Electron
  reports code 0 for its own `kill()`, which the client uses on purpose (a timeout, `stop`).

## Performance

`npm run build && npm run bench` measures the built package; the run fails over a budget.

| Scenario                                           | Time     | Budget  |
| -------------------------------------------------- | -------- | ------- |
| xlsx: write and read 100,000 rows × 5 columns      | 644.6 ms | 8000 ms |
| search: the first 50 of 100,000 records (FTS5)     | 8.0 ms   | 50 ms   |
| writes: 20 devices × 25, 95th percentile per write | 2.8 ms   | 50 ms   |

An encrypted file of a clinic's ten years: 210,000 visits with their appointments, charges and payments, 3.9 million
journal entries (all but the last 90 days packed). The data process alone, its peak whatever the system swaps:

| Database | Visits  | On the disk | Open  | Save, median / 95th | New copy | Memory at work | Peak   |
| -------- | ------- | ----------- | ----- | ------------------- | -------- | -------------- | ------ |
| 629 MB   | 70,000  | 420 MB      | 1.9 s | 3.9 / 4.1 ms        | 0.5 s    | 0.9 GB         | 1.2 GB |
| 1,879 MB | 210,000 | 1,256 MB    | 5.6 s | 3.9 / 4.1 ms        | 1.7 s    | 2.5 GB         | 2.9 GB |

Node 26.11.0 on an Apple M5 (macOS). The concurrent writes are a store insert and a series
number in one transaction each, queued in front of one data process as a program's local
network devices are; every row and every number arrives, and the journal verifies.

## Bundle size

| Entry                        | Gzip    | Budget  |
| ---------------------------- | ------- | ------- |
| `@handijitcom/data`          | 25.7 kB | 26 kB   |
| `@handijitcom/data/sheet`    | 19.6 kB | 20.5 kB |
| `@handijitcom/data/node`     | 44.7 kB | 45.5 kB |
| `@handijitcom/data/sqlite`   | 42.9 kB | 43.7 kB |
| `@handijitcom/data/electron` | 3.5 kB  | 3.7 kB  |

`npm run size` measures them, unminified with their comments. The pure entry has no side
effects and its module-level calls are marked pure, so a renderer bundles only what it imports
(`searchText` alone is half a kilobyte); the others load from disk.

## TypeScript

Types ship with the package for ESM and CommonJS. The `node` and `sheet` declarations name
`Buffer` and `node:sqlite`, so a TypeScript consumer has Node's types (`"types": ["node"]`;
TypeScript 7 adds none by itself). The `sqlite` declarations need nothing but the pure entry's.
`Id<"party.account">` brands an id for the type checker only; `ServiceError<Code>` types a
package's codes; `ServiceClient<Api, Methods>` is the promised version of a service.

## FAQ and troubleshooting

**`DataError` with code `UNKNOWN_CHANNEL`.** The engine's `ops` has no own property by that
name; prototype names (`constructor`) are never operations.

**A restore says the backup is from a newer program.** The backup's schema is past the
program's migrations (`SCHEMA_TOO_NEW` → `BackupError` `NEWER_BACKUP`): update the program. When an
earlier version took it (a major version started its schema over) the error is `OLDER_BACKUP`: it does not
open in this version.

**The program does not start: `SCHEMA_TOO_NEW`.** The data file was written by a newer build:
install the newer build. The file is left as it is.

**The program does not start: `READ_ONLY`.** The data folder, the data file or the volume may
not be written by this user: give the folder write permission or move it to a writable disk.
The program can show the folder's path beside `DATA_TEXTS.host.readOnly`.

**The program does not start: `ENCRYPTION_KEY_WRONG`.** The encrypted file was written on another
computer, or this one's key store was reset: `resolveDataKey` answers `needs-code` when there is no
key; ask for the printed recovery code. Without the key store and the code the data cannot be read
by anyone.

**The file is damaged and there is no backup.** `backups.reset()` sets the damaged file aside
(renamed, never deleted) and opens empty data.

**`VERSION_CONFLICT` on a save.** The record changed since the screen read it (another window,
a LAN screen, a sync): read it again and show both versions; `details.currentVersion` is the
version now.

**A refusal arrives in the page as a bare `ServiceError`.** Pass the package's reviver in the
client's `errors` (`{ CariError: (failure) => new CariError(…) }`); without one the name,
code, fields and details are kept on a `ServiceError`.

**Inside VS Code Electron behaves like Node.** `ELECTRON_RUN_AS_NODE=1` is set there.

## Migrating from @handijitcom/data 1.0

2.0.0 removes field encryption and the backup password (ORTAK §9): a Han
Dijit desktop program's data lives on the customer's computer and in its backups, and every
value, a TC kimlik no included, is a plain column like any other. Backups are always plain zip
files. Nothing else changed.

| Was (1.0.0)                                                                                                     | Now (2.0.0)                                                                                  |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `sensitive: true` on a column; `table.sensitiveColumns`                                                         | Removed: declare the column without it; its values are stored as given                       |
| `digestOf` digest columns (`pin_digest`)                                                                        | Removed: look the value up in its own column, or keep a hash column by hand                  |
| `createFieldCipher`, `generateFieldKey`, `isEncryptedValue`, `FieldCipher`                                      | Removed                                                                                      |
| `createDataContext(db, { cipher })`, `context.cipher`                                                           | Removed: no key is passed or kept                                                            |
| `exportDataArchive(context, tables, { plainSensitive })`; `ArchiveColumn.sensitive`                             | Removed: the archive holds every value as the file does                                      |
| `KeyedUndoEntry.sealed`                                                                                         | Removed: `previous` holds the values as they were                                            |
| `FIELD_UNREADABLE`, `ARCHIVE_KEY_MISMATCH`; `DATA_TEXTS.store.fieldUnreadable`, `archiveKeyMismatch`            | Removed                                                                                      |
| `createBackupService({ password })`, `setPassword`, `hasPassword`                                               | Removed: backups are plain zip files                                                         |
| `restore(path, { password })`, `inspect(path).encrypted`, `BackupManifest.encryption`, `BackupEncryption`       | Removed                                                                                      |
| `PASSWORD_REQUIRED`, `WRONG_PASSWORD`; `DATA_TEXTS.backup.passwordRequired`, `wrongPassword`, `passwordWarning` | Removed                                                                                      |
| `extractArchiveEntry(path, entry, target, mode, through)`                                                       | `extractArchiveEntry(path, entry, target, mode)`: the streams were for opening a sealed part |

A file that 1.0.0 wrote with sensitive columns keeps its `enc:v1:` values as text; 2.0.0 does
not open them. A backup 1.0.0 sealed with a password is not opened either: its database does
not pass the full check before the swap, so a restore refuses it as `DAMAGED_BACKUP` and the
data stays as it was.

## Migrating from @handijit/data

`@handijit/data` 0.9.4 was never published to npm. `@handijitcom/data` 1.0.0 has the same five
entries, the same exports and the same signatures; replace the scope in imports and in
`package.json`, together with the peers (`@handijit/tr` → `@handijitcom/tr` ^1.1,
`@handijit/decimal` → `@handijitcom/decimal` ^1). An archive build and this one answered the
same random calls of the pure and sheet entries identically, apart from the fixes below.

| Was (0.9.4)                                                                                               | Now (1.0.0)                                                                                             |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Turkish folding by `@handijit/tr`'s `foldText`: combining marks U+0300–U+036F removed                     | `@handijitcom/tr`'s `foldTurkish`: every combining mark removed (only non-Latin scripts differ)         |
| Names sorted by `compareTurkish`                                                                          | `compareTr` (the platform's Turkish collation)                                                          |
| `buildTree` overflowed the stack on a very deep chain; records sharing an id kept only the last           | Any depth; the first of them is the parent and every record is placed                                   |
| `readAllPages(fetch, NaN)` never ended                                                                    | Pages of 500                                                                                            |
| `columnLetter(Infinity)` never ended, `columnLetter(NaN)` was `""`                                        | `RangeError`                                                                                            |
| `canonicalJson` wrote a sparse array as invalid JSON and overflowed on a value that contains itself       | `TypeError` for both; every other value is written as before, so journal hashes stay                    |
| `defineTable`, `missingRequired`, `carryMapping` and the service client read `Object.prototype` members   | Own properties only (`search: ["constructor"]` is refused, a field keyed `constructor` is not "mapped") |
| A store column named `constructor`, `toString` or `__proto__` reached SQL                                 | `TypeError` naming the column                                                                           |
| `applyKeyedRows` previewed rows with local or bond columns, then the commit refused them                  | Refused up front (`TypeError`), as blob columns were                                                    |
| A bigint equal to the stored number counted as a change                                                   | Unchanged: no new version, no journal entry                                                             |
| A failed `onOpen` or engine start left the file open and served                                           | The host closes what it opened; later requests repeat the failure                                       |
| A damaged attachment left a restore half done (and a 1.x one came out as a bare `SheetError`)             | Every attachment is read whole first: `DAMAGED_BACKUP`, the data as it was                              |
| `writeZip` after the year 2107 threw `RangeError`                                                         | The DOS date holds at 2107                                                                              |
| xlsx: an invalid date or a non-finite number in a text column was written as `NaN` text; `width: NaN` too | An empty cell; the estimated width                                                                      |

## Contributing

```sh
npm install
npm run verify # lint, architecture, typecheck, tests (100 % coverage), build, build checks, size, package lint, tarball smoke
npm run bench  # after a build: the performance budgets above
```

`CI=true npm run verify` runs the same with CI's settings. The package has unit tests only
(794, 100 % of statements, branches, functions and lines): SQLite files live in a temporary
folder, file-system failures are injected through module mocks rather than permissions (so the
suite runs the same as root in a Linux container), time is a fake clock, and Electron is a fake
object passed in. What only a real Electron can show (a utility process started from both the
CommonJS and the ES module build, a backup taken and restored through it, the process killed
and started again) is the program's own smoke test.

## Releasing

Bump `version`, add the `CHANGELOG.md` section, push to `master`; `publish.yml` verifies and
publishes with the `NPM_ACCESS_TOKEN` secret and `--provenance`, tags `v<version>` and writes
the GitHub Release from the changelog. `@handijitcom/tr` and `@handijitcom/decimal` must be on
npm in the peer ranges before the first push: the smoke test installs them.

## License

[MIT](./LICENSE)
