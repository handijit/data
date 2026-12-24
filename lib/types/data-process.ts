/**
 * A data key wrapped by its recovery code: useless without the code, so every encrypted file and
 * backup carries it. Hexadecimal text; `keyId` names the key without telling anything about it.
 */
type RecoveryEnvelope = {
  keyId: string;
  salt: string;
  nonce: string;
  tag: string;
  data: string;
};
/** The key of an encrypted data file (32 bytes) with its recovery envelope. Never logged. */
type DataKey = {
  key: Uint8Array;
  recovery: RecoveryEnvelope;
};
/**
 * What main asks the data process. Every request travels with an id its answer repeats
 * (`DataMessage`). A program's own work goes through `op`: the data host looks `channel` up in
 * the ops its engine supplies.
 */
type DataRequest =
  | {
      type: "init";
      dataDirectory: string;
      backupDirectory: string;
      /** The key of an encrypted host's file (`createDataHost`'s `encrypted`). */
      dataKey?: DataKey;
    }
  | {
      type: "op";
      channel: string;
      input?: unknown;
      /**
       * The signed-in user the audit log names (an `access` user id; a 1.x program's integer
       * id); null or absent while users are off.
       */
      actorId?: string | number | null;
      /**
       * 2.19: the tables in the answer, at `at` (`["value", "tables"]`), come back as the bytes of
       * one spreadsheet. The file is built here, off main's thread; an answer without tables
       * there (a refusal) comes back as it is.
       */
      sheet?: {
        format: "xlsx" | "csv";
        at: readonly string[];
      };
    }
  /** Runs one of the engine's probes on a candidate database file (a backup being restored). */
  | {
      type: "probe";
      path: string;
      name: string;
      input?: unknown;
    }
  /** A consistent copy of the database to `path`; answers with a `DataSnapshot` of the copy. */
  | {
      type: "copy-to";
      path: string;
    }
  /** Whether a candidate database file (a backup's) is sound and this program's: true, or why not. */
  | {
      type: "check-copy";
      path: string;
    }
  /**
   * `keepPrevious`: no safety backup could be taken, so the replaced file is kept aside.
   * `isChecked`: this very file has just passed `check-copy`, so it is not read whole again.
   */
  | {
      type: "replace-with";
      path: string;
      keepPrevious?: boolean;
      isChecked?: boolean;
    }
  | {
      type: "reset";
    }
  /** A spreadsheet read and parsed in the data process, off main's thread. */
  | {
      type: "read-sheet";
      path: string;
      maxBytes?: number;
      maxRows?: number;
    }
  /** The attachment file names the database refers to. */
  | {
      type: "attachments";
    }
  | {
      type: "manifest";
    }
  /** How full an encrypted file is (`DataCapacity`); null for a plain one, which has no limit. */
  | {
      type: "capacity";
    }
  | {
      type: "close";
    };
/**
 * How full an encrypted data file is: such a file is whole in memory, so it has a largest size.
 * An operation that would grow it further is refused (`DATA_TOO_LARGE`); opening, reading, exporting,
 * destroying and the host's `takenWhenFull` go on.
 */
type DataCapacity = {
  bytes: number;
  maxBytes: number;
  /** At the pace of the last 90 days; null: too little written to tell. */
  monthsLeft: number | null;
};
/**
 * A failure as the data process answers it: the sentence and code, and for a `ServiceError`
 * (a package's refusal) its class name, fields and details, so main rebuilds it whole.
 */
type DataFailure = {
  message: string;
  code?: string;
  name?: string;
  fields?: readonly {
    field: string;
    message: string;
  }[];
  details?: Readonly<Record<string, unknown>>;
};
/** A request on its way, with the id its answer repeats. */
type DataMessage = {
  id: number;
  request: DataRequest;
};
/** The answer to one request. A failure carries only a message and a code (no paths, no SQL). */
type DataReply =
  | {
      id: number;
      ok: true;
      result: unknown;
    }
  | {
      id: number;
      ok: false;
      error: DataFailure;
    };
/**
 * What the data file holds: its schema version, its health, and the summary the program's
 * engine counts (`S`, such as products and documents). `corrupt`: SQLite found the file
 * damaged; only a restore or a reset is answered then.
 */
type DataManifest<S extends object = Record<string, unknown>> = S & {
  schemaVersion: number;
  health: "ok" | "corrupt";
};
/** A file outside the database that the data refers to. */
type AttachmentRef = {
  /** Its name in the attachments folder. */
  name: string;
  /** The name the user knows it by (`Sözleşme.docx`), for saying which file is missing. */
  label?: string;
  /** Made again from another file when it is gone (a thumbnail): its absence is no loss. */
  isDerived?: boolean;
};
/** A copy's manifest and the attachments it refers to, read from the copy itself. */
type DataSnapshot<S extends object = Record<string, unknown>> = {
  manifest: DataManifest<S>;
  /** The names that are safe to read and write. */
  attachments: string[];
  /** Everything the data refers to, a name that is not safe included. */
  references?: AttachmentRef[];
};
/**
 * What the data process's entry needs of a data host (`createDataHost` in "@handijitcom/data/node"):
 * `serveDataProcess` in "@handijitcom/data/electron" drives it.
 */
type DataHostApi = {
  /** Answers a request; never throws. */
  answer: (id: number, request: DataRequest) => DataReply;
  /** Answers a `copy-to` with the copy taken on its own thread; never rejects. */
  answerCopy: (
    id: number,
    request: Extract<
      DataRequest,
      {
        type: "copy-to";
      }
    >
  ) => Promise<DataReply>;
  /** The process has been idle a while: memory goes back to the system. */
  rest: () => void;
  /** Closes the database (the process ends). */
  close: () => void;
};

export type {
  AttachmentRef,
  DataFailure,
  DataHostApi,
  DataKey,
  DataCapacity,
  DataManifest,
  DataMessage,
  DataReply,
  DataRequest,
  DataSnapshot,
  RecoveryEnvelope,
};
