// The contract layer over a program's own node:sqlite connection. The list below IS the entry's
// public contract; this file holds no logic.
import {
  COMPANY_LOGO_MAX_BYTES,
  createCompanyStore,
  initCompany,
  readCompany,
  readCompanyLogo,
  updateCompany,
  writeCompanyLogo,
} from "./sqlite/company";
import type {
  CompanyInput,
  CompanyLogo,
  CompanyLogoMime,
  CompanyRow,
} from "./sqlite/company";
import {
  hasTable,
  identifier,
  savepointTransaction,
} from "./sqlite/connection";
import type {
  SqlConnection,
  SqlStatement,
  SqlValue,
  Transaction,
} from "./sqlite/connection";
import { createDataContext } from "./sqlite/context";
import type {
  DataContext,
  DataContextOptions,
  WriteEvent,
} from "./sqlite/context";
import {
  exportDataArchive,
  readDataArchive,
  restoreDataArchive,
} from "./sqlite/data-archive";
import type {
  ArchiveColumn,
  ArchiveConflict,
  ArchiveRenamedKey,
  ArchiveRestore,
  ArchiveSchema,
  ArchiveTable,
  DataArchive,
} from "./sqlite/data-archive";
import {
  COMMON_COLUMNS_SQL,
  DATA_SCHEMA_STEPS,
  liveUniqueIndexSql,
  migrateDataTables,
  SEARCH_COLUMN_SQL,
  journalEventSql,
} from "./sqlite/data-schema";
import { sha256Hex } from "./sqlite/hash";
import { createImportProfiles } from "./sqlite/import-profiles";
import type { ImportProfile, ImportProfiles } from "./sqlite/import-profiles";
import { createJournal } from "./sqlite/journal";
import { GENESIS_HASH } from "./sqlite/journal-entry";
import { packedEntries, packJournal } from "./sqlite/journal-pack";
import type {
  Journal,
  JournalEntry,
  JournalInput,
  JournalVerification,
} from "./sqlite/journal";
import type { JournalOp } from "./sqlite/journal-entry";
import type { PackedQuery } from "./sqlite/journal-pack";
import { applyKeyedRows, undoKeyedEntry } from "./sqlite/keyed-import";
import type {
  KeyedImportOptions,
  KeyedImportReport,
  KeyedRowOutcome,
  KeyedUndoEntry,
} from "./sqlite/keyed-import";
import {
  fixedId,
  legacyCompanyId,
  legacyId,
  legacyIdOf,
  legacyKeyId,
  mapLegacyIds,
} from "./sqlite/legacy-id";
import type {
  LegacyIdInput,
  LegacyKeyIdInput,
  LegacyRow,
  LegacyTime,
  MapLegacyIdsInput,
} from "./sqlite/legacy-id";
import { importLegacyJournal } from "./sqlite/legacy-journal";
import type {
  ImportLegacyJournalOptions,
  LegacyAuditRow,
  LegacyJournalReport,
} from "./sqlite/legacy-journal";
import {
  LegacyMigrationError,
  runLegacyMigration,
} from "./sqlite/legacy-migration";
import type {
  ForeignKeyViolation,
  LegacyMigrationOptions,
  LegacyMigrationProgress,
  LegacyMigrationStep,
} from "./sqlite/legacy-migration";
import { readLegacyOrigin, writeLegacyOrigin } from "./sqlite/legacy-origin";
import type { LegacyOrigin, LegacyOriginInput } from "./sqlite/legacy-origin";
import { migrateModule, moduleSchemaVersion } from "./sqlite/migrate-module";
import type {
  ModuleAdoption,
  ModuleMigration,
  ModuleStep,
} from "./sqlite/migrate-module";
import {
  ensureNode,
  readNode,
  renewNode,
  setNumberPrefix,
} from "./sqlite/node-record";
import type { NodeOrigin, NodeRecord } from "./sqlite/node-record";
import { mergedId, mergeRecords, purgeRecord } from "./sqlite/record-merge";
import type {
  MergeRecordsOptions,
  MergeReference,
  PurgeOptions,
} from "./sqlite/record-merge";
import {
  countSamples,
  isSample,
  markSample,
  notSampleSql,
  removeSampleData,
  seedSampleData,
} from "./sqlite/sample-data";
import type { SampleSeeder } from "./sqlite/sample-data";
import { isSampleable } from "./sqlite/sample-marks";
import { createSequences } from "./sqlite/sequences";
import type {
  SequenceFormat,
  SequenceNumber,
  Sequences,
} from "./sqlite/sequences";
import { createStore } from "./sqlite/store";
import type {
  DeletedFilter,
  ListOptions,
  Store,
  WriteOptions,
} from "./sqlite/store";
import { createTree } from "./sqlite/tree";
import type { Tree, TreeOptions } from "./sqlite/tree";
import { createUndoStack } from "./sqlite/undo-stack";
import type {
  UndoStack,
  UndoStackOptions,
  UndoStep,
} from "./sqlite/undo-stack";

export {
  COMPANY_LOGO_MAX_BYTES,
  applyKeyedRows,
  COMMON_COLUMNS_SQL,
  countSamples,
  createCompanyStore,
  createDataContext,
  createImportProfiles,
  createJournal,
  createSequences,
  createStore,
  createTree,
  createUndoStack,
  DATA_SCHEMA_STEPS,
  ensureNode,
  exportDataArchive,
  fixedId,
  GENESIS_HASH,
  journalEventSql,
  packedEntries,
  packJournal,
  hasTable,
  identifier,
  importLegacyJournal,
  initCompany,
  isSample,
  isSampleable,
  legacyCompanyId,
  legacyId,
  legacyIdOf,
  legacyKeyId,
  LegacyMigrationError,
  liveUniqueIndexSql,
  mapLegacyIds,
  markSample,
  mergedId,
  mergeRecords,
  migrateDataTables,
  migrateModule,
  moduleSchemaVersion,
  notSampleSql,
  purgeRecord,
  readCompany,
  readCompanyLogo,
  readDataArchive,
  readLegacyOrigin,
  readNode,
  removeSampleData,
  renewNode,
  restoreDataArchive,
  runLegacyMigration,
  savepointTransaction,
  SEARCH_COLUMN_SQL,
  seedSampleData,
  setNumberPrefix,
  sha256Hex,
  undoKeyedEntry,
  updateCompany,
  writeCompanyLogo,
  writeLegacyOrigin,
};
export type {
  ArchiveColumn,
  ArchiveConflict,
  ArchiveRenamedKey,
  ArchiveRestore,
  ArchiveSchema,
  ArchiveTable,
  CompanyInput,
  CompanyLogo,
  CompanyLogoMime,
  CompanyRow,
  DataArchive,
  DataContext,
  DataContextOptions,
  DeletedFilter,
  ForeignKeyViolation,
  ImportLegacyJournalOptions,
  ImportProfile,
  ImportProfiles,
  Journal,
  JournalEntry,
  JournalInput,
  JournalOp,
  PackedQuery,
  JournalVerification,
  KeyedImportOptions,
  KeyedImportReport,
  KeyedRowOutcome,
  KeyedUndoEntry,
  LegacyAuditRow,
  LegacyIdInput,
  LegacyJournalReport,
  LegacyKeyIdInput,
  LegacyMigrationOptions,
  LegacyMigrationProgress,
  LegacyMigrationStep,
  LegacyOrigin,
  LegacyOriginInput,
  LegacyRow,
  LegacyTime,
  ListOptions,
  MapLegacyIdsInput,
  MergeRecordsOptions,
  MergeReference,
  ModuleAdoption,
  ModuleMigration,
  ModuleStep,
  NodeOrigin,
  NodeRecord,
  PurgeOptions,
  SampleSeeder,
  SequenceFormat,
  SequenceNumber,
  Sequences,
  SqlConnection,
  SqlStatement,
  SqlValue,
  Store,
  Transaction,
  Tree,
  TreeOptions,
  UndoStack,
  UndoStackOptions,
  UndoStep,
  WriteEvent,
  WriteOptions,
};
