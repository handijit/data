import { describe, expect, test } from "vitest";

import * as electron from "../lib/electron";
import * as pure from "../lib/index";
import * as node from "../lib/node";
import * as sheet from "../lib/sheet";
import * as sqlite from "../lib/sqlite";

// The public surface of every entry, name for name (NPM_PACKAGE.md section 12): a name missing
// or added here is a breaking change or a new feature, never an accident. The lists are those of
// @handijit/data 0.9.4, which this package carries over unchanged.

const PURE_EXPORTS = [
  "applyImportProfile",
  "assignColumn",
  "BackupError",
  "buildTree",
  "canonicalJson",
  "carryMapping",
  "checkFixedWidthLayout",
  "checkImportProfile",
  "collisionKey",
  "columnCount",
  "columnLabel",
  "columnLetter",
  "columnsOf",
  "COMMON_COLUMNS",
  "compareLedgerRows",
  "createIdGenerator",
  "createImportFileStore",
  "createImportPipeline",
  "createLocalClient",
  "createServiceClient",
  "createServiceDispatcher",
  "createSyncServiceDispatcher",
  "createTableRegistry",
  "createUtcClock",
  "DATA_TABLES",
  "DATA_TEXTS",
  "DataError",
  "defineTable",
  "deleteFromSearchIndex",
  "detectHeaderRow",
  "displayCell",
  "exampleValue",
  "ftsQuery",
  "headersOf",
  "idTime",
  "internalFailure",
  "isCalendarDate",
  "isId",
  "isInstant",
  "isServiceError",
  "isServiceFailure",
  "isThenable",
  "matchScore",
  "mergeRows",
  "missingRequired",
  "newId",
  "nodeShortName",
  "normalizeHeader",
  "nowUtc",
  "pickImportProfile",
  "profileReadOptions",
  "readAllPages",
  "schemaTable",
  "SchemaTooNewError",
  "searchText",
  "searchWords",
  "ServiceError",
  "serviceErrorFrom",
  "suggestMapping",
  "toHeaderMapping",
  "toImportProfile",
  "toInstant",
  "toRequestMapping",
  "toServiceFailure",
  "uniqueKey",
  "uuidV7From",
  "wireCell",
  "wireRows",
] as const;

const NODE_EXPORTS = [
  "ArchiveTooLargeError",
  "attachCompanies",
  "checkIntegrity",
  "copyDatabaseTo",
  "copyInThread",
  "CRASH_CHECK_MAX_BYTES",
  "createBackupService",
  "createCompanyRegistry",
  "createDataHost",
  "createDataKey",
  "createImportBatchStore",
  "createImportSnapshotStore",
  "createSearchIndex",
  "createWatchedFolder",
  "dataFileNames",
  "extractArchiveEntry",
  "fileStamp",
  "flush",
  "hasNoRoom",
  "importBatchTableSql",
  "importSnapshotTableSql",
  "isCorruption",
  "isDiskFull",
  "isReadOnly",
  "isSafeAttachmentName",
  "isSealed",
  "openDatabase",
  "openEncryptedCopy",
  "openReadOnlyDatabase",
  "PRIVATE_FILE",
  "PRIVATE_FOLDER",
  "openSealedFile",
  "queryCompanies",
  "QUICK_CHECK_MAX_BYTES",
  "readArchiveEntries",
  "readArchiveEntry",
  "readRecoveryEnvelope",
  "relieveMemory",
  "renewRecoveryCode",
  "resolveDataKey",
  "storeDataKey",
  "restrict",
  "SAFE_ATTACHMENT_NAME",
  "SchemaTooNewError",
  "schemaVersion",
  "sealFile",
  "searchIndexTableSql",
  "unwrapDataKey",
  "writeArchive",
] as const;

const SQLITE_EXPORTS = [
  "applyKeyedRows",
  "COMMON_COLUMNS_SQL",
  "countSamples",
  "COMPANY_LOGO_MAX_BYTES",
  "createCompanyStore",
  "createDataContext",
  "createImportProfiles",
  "createJournal",
  "createSequences",
  "createStore",
  "createTree",
  "createUndoStack",
  "DATA_SCHEMA_STEPS",
  "ensureNode",
  "exportDataArchive",
  "fixedId",
  "GENESIS_HASH",
  "hasTable",
  "identifier",
  "importLegacyJournal",
  "initCompany",
  "isSample",
  "isSampleable",
  "journalEventSql",
  "legacyCompanyId",
  "legacyId",
  "legacyIdOf",
  "legacyKeyId",
  "LegacyMigrationError",
  "liveUniqueIndexSql",
  "mapLegacyIds",
  "markSample",
  "mergedId",
  "mergeRecords",
  "migrateDataTables",
  "migrateModule",
  "moduleSchemaVersion",
  "notSampleSql",
  "packedEntries",
  "packJournal",
  "purgeRecord",
  "readCompany",
  "readCompanyLogo",
  "readDataArchive",
  "readLegacyOrigin",
  "readNode",
  "removeSampleData",
  "renewNode",
  "restoreDataArchive",
  "runLegacyMigration",
  "savepointTransaction",
  "SEARCH_COLUMN_SQL",
  "seedSampleData",
  "setNumberPrefix",
  "sha256Hex",
  "undoKeyedEntry",
  "updateCompany",
  "writeCompanyLogo",
  "writeLegacyOrigin",
] as const;

const SHEET_EXPORTS = [
  "BACKUP_MAX_ENTRY_BYTES",
  "buildCsv",
  "buildDataArchive",
  "buildXlsx",
  "dateToSerial",
  "decodeCsvBytes",
  "decodeWindows1254",
  "detectDelimiter",
  "dosDateTime",
  "escapeAttr",
  "escapeText",
  "exportTables",
  "extractZip",
  "listZip",
  "MAX_ENTRIES",
  "MAX_ENTRY_BYTES",
  "MAX_TOTAL_BYTES",
  "parseCsv",
  "parseFixedWidth",
  "parseZipDirectory",
  "readSpreadsheet",
  "readSpreadsheetFile",
  "readXlsx",
  "sanitizeSheetNames",
  "serialToDate",
  "SheetError",
  "sheetFailure",
  "stripInvalidXml",
  "writeCsv",
  "writeXlsx",
  "writeZip",
  "ZIP",
  "zipDirectoryOf",
] as const;

const ELECTRON_EXPORTS = [
  "createDataClient",
  "forkDataProcess",
  "ipcInvoke",
  "serveDataProcess",
  "serveServiceOverIpc",
] as const;

const ENTRIES = [
  ["@handijitcom/data", pure, PURE_EXPORTS],
  ["@handijitcom/data/node", node, NODE_EXPORTS],
  ["@handijitcom/data/sqlite", sqlite, SQLITE_EXPORTS],
  ["@handijitcom/data/sheet", sheet, SHEET_EXPORTS],
  ["@handijitcom/data/electron", electron, ELECTRON_EXPORTS],
] as const;

describe("public entry points", () => {
  test.each(ENTRIES)(
    "%s should expose exactly the documented surface",
    (_name, entry, expected) => {
      expect(Object.keys(entry).sort()).toEqual([...expected].sort());
    }
  );

  test.each(ENTRIES)("%s should export no undefined name", (_name, entry) => {
    for (const [name, value] of Object.entries(entry)) {
      expect([name, value]).not.toEqual([name, undefined]);
    }
  });

  test("should share one error class and one text table between the entries", () => {
    // /node re-exports the pure entry's class: a refusal thrown by any entry passes one instanceof.
    expect(node.SchemaTooNewError).toBe(pure.SchemaTooNewError);
    const error = new node.SchemaTooNewError(5, 3);
    expect(error).toBeInstanceOf(pure.DataError);
    expect(error.code).toBe("SCHEMA_TOO_NEW");
  });

  test("should work through the barrels", () => {
    const table = pure.defineTable({
      name: "shop_item",
      prefix: "shop_",
      class: "main",
      columns: { name: { type: "text" } },
      search: ["name"],
    });
    expect(pure.columnsOf(table).name).toEqual({ type: "text" });
    expect(pure.searchText("ŞİŞE", "Işık")).toBe("sise isik");
    expect(sheet.parseCsv("a;b\r\n1;2", ";", 10)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(sqlite.sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    expect(typeof electron.createDataClient).toBe("function");
    expect(node.isSafeAttachmentName("a1b2.jpg")).toBe(true);
  });
});
