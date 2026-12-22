// The Node entry: the data process's database, backups, archives, search and companies. The list
// below IS the entry's public contract; this file holds no logic.
import {
  ArchiveTooLargeError,
  extractArchiveEntry,
  readArchiveEntries,
  readArchiveEntry,
  writeArchive,
} from "./node/archive";
import type { ArchiveInput, WriteArchiveOptions } from "./node/archive";
import { createBackupService } from "./node/backup-service";
import type {
  BackupEntry,
  BackupKind,
  BackupManifest,
  BackupService,
  BackupServiceOptions,
  BackupSettings,
  DataRequester,
  LegacyAttachment,
  RestoreOptions,
} from "./node/backup-service";
import {
  createDataKey,
  renewRecoveryCode,
  unwrapDataKey,
} from "./node/data-key";
import type { CreatedDataKey } from "./node/data-key";
import { openEncryptedCopy } from "./node/encrypted-database";
import {
  isSealed,
  openSealedFile,
  readRecoveryEnvelope,
  sealFile,
} from "./node/encrypted-file";
import { resolveDataKey, storeDataKey } from "./node/resolve-data-key";
import type { KeyVault, ResolvedDataKey } from "./node/resolve-data-key";
import { createCompanyRegistry } from "./node/company-registry";
import type {
  CompanyEntry,
  CompanyPaths,
  CompanyRegistry,
} from "./node/company-registry";
import { attachCompanies, queryCompanies } from "./node/consolidated-read";
import type {
  AttachedCompanies,
  AttachedCompany,
  CompanyFile,
  ConsolidatedRow,
} from "./node/consolidated-read";
import { copyInThread } from "./node/copy-in-thread";
import {
  CRASH_CHECK_MAX_BYTES,
  createDataHost,
  dataFileNames,
  isSafeAttachmentName,
  QUICK_CHECK_MAX_BYTES,
  SAFE_ATTACHMENT_NAME,
} from "./node/data-host";
import type {
  DataEngine,
  DataFileNames,
  DataHost,
  DataHostOptions,
  DestroyedRecord,
  EngineContext,
  RestoredData,
} from "./node/data-host";
import {
  checkIntegrity,
  copyDatabaseTo,
  openDatabase,
  openReadOnlyDatabase,
  relieveMemory,
  SchemaTooNewError,
  schemaVersion,
} from "./node/database";
import type { Database, Migration, OpenOptions } from "./node/database";
import {
  createImportBatchStore,
  createImportSnapshotStore,
  importBatchTableSql,
  importSnapshotTableSql,
} from "./node/import-batch-store";
import {
  fileStamp,
  flush,
  hasNoRoom,
  PRIVATE_FILE,
  PRIVATE_FOLDER,
  restrict,
} from "./node/private-files";
import { createSearchIndex, searchIndexTableSql } from "./node/search-index";
import type { SearchIndex } from "./node/search-index";
import { isCorruption, isDiskFull, isReadOnly } from "./node/sqlite-errors";
import { createWatchedFolder } from "./node/watched-folder";
import type {
  WatchedFile,
  WatchedFolder,
  WatchedFolderOptions,
} from "./node/watched-folder";

export {
  ArchiveTooLargeError,
  attachCompanies,
  checkIntegrity,
  copyDatabaseTo,
  copyInThread,
  CRASH_CHECK_MAX_BYTES,
  createBackupService,
  createCompanyRegistry,
  createDataHost,
  createDataKey,
  createImportBatchStore,
  createImportSnapshotStore,
  createSearchIndex,
  createWatchedFolder,
  dataFileNames,
  extractArchiveEntry,
  fileStamp,
  flush,
  hasNoRoom,
  importBatchTableSql,
  importSnapshotTableSql,
  isCorruption,
  isDiskFull,
  isReadOnly,
  isSafeAttachmentName,
  isSealed,
  openDatabase,
  openEncryptedCopy,
  openReadOnlyDatabase,
  openSealedFile,
  PRIVATE_FILE,
  PRIVATE_FOLDER,
  queryCompanies,
  QUICK_CHECK_MAX_BYTES,
  readArchiveEntries,
  readArchiveEntry,
  readRecoveryEnvelope,
  relieveMemory,
  renewRecoveryCode,
  resolveDataKey,
  storeDataKey,
  restrict,
  SAFE_ATTACHMENT_NAME,
  SchemaTooNewError,
  schemaVersion,
  sealFile,
  searchIndexTableSql,
  unwrapDataKey,
  writeArchive,
};
export type {
  ArchiveInput,
  AttachedCompanies,
  AttachedCompany,
  BackupEntry,
  BackupKind,
  BackupManifest,
  BackupService,
  BackupServiceOptions,
  BackupSettings,
  CompanyEntry,
  CompanyFile,
  CompanyPaths,
  CompanyRegistry,
  ConsolidatedRow,
  CreatedDataKey,
  Database,
  DataEngine,
  DataFileNames,
  DataHost,
  DataHostOptions,
  DataRequester,
  DestroyedRecord,
  EngineContext,
  RestoredData,
  KeyVault,
  LegacyAttachment,
  Migration,
  OpenOptions,
  ResolvedDataKey,
  RestoreOptions,
  SearchIndex,
  WatchedFile,
  WatchedFolder,
  WatchedFolderOptions,
  WriteArchiveOptions,
};
