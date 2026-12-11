// The contract layer over a program's own node:sqlite connection. The list below IS the entry's
// public contract; this file holds no logic.
import {
  createCompanyStore,
  initCompany,
  readCompany,
  updateCompany,
} from "./sqlite/company";
import type { CompanyInput, CompanyRow } from "./sqlite/company";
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
} from "./sqlite/data-schema";
import {
  createFieldCipher,
  generateFieldKey,
  isEncryptedValue,
} from "./sqlite/field-cipher";
import type { FieldCipher } from "./sqlite/field-cipher";
import { sha256Hex } from "./sqlite/hash";
import { createImportProfiles } from "./sqlite/import-profiles";
import type { ImportProfile, ImportProfiles } from "./sqlite/import-profiles";
import { createJournal, GENESIS_HASH } from "./sqlite/journal";
import type {
  Journal,
  JournalEntry,
  JournalInput,
  JournalOp,
  JournalVerification,
} from "./sqlite/journal";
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
  applyKeyedRows,
  COMMON_COLUMNS_SQL,
  countSamples,
  createCompanyStore,
  createDataContext,
  createFieldCipher,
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
  generateFieldKey,
  GENESIS_HASH,
  hasTable,
  identifier,
  importLegacyJournal,
  initCompany,
  isEncryptedValue,
  isSample,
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
  CompanyRow,
  DataArchive,
  DataContext,
  DataContextOptions,
  DeletedFilter,
  FieldCipher,
  ForeignKeyViolation,
  ImportLegacyJournalOptions,
  ImportProfile,
  ImportProfiles,
  Journal,
  JournalEntry,
  JournalInput,
  JournalOp,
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
