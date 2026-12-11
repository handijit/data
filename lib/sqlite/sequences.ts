import type { DataContext } from "./context";
import { readNode } from "./node-record";

/** How a number reads: `prefix` + the value padded to `width` digits (`C` and 5 → `C00001`). */
export type SequenceFormat = {
  prefix?: string;
  /** The least number of digits; default 1 (no padding). */
  width?: number;
  /** Whether the node's number prefix comes first (data contract §11.5). Default true. */
  node?: boolean;
};

/** A number given: the value and its text. */
export type SequenceNumber = { value: number; text: string };

/** Number series of one file (`createSequences`). */
export type Sequences = {
  /**
   * The next number of a series, in the caller's transaction: if the write that uses it fails,
   * the number is given again, so a series has no gaps (catalog Ç26). Series start at 1.
   */
  next: (key: string, format?: SequenceFormat) => SequenceNumber;
  /** The last number given (0 when none). */
  peek: (key: string) => number;
  /**
   * Moves a series so the next number is above `value` (never back): taking over a counter of a
   * 1.x file or a package's own counter table (`party_counter`, a program's own `counter`).
   */
  ensureAtLeast: (key: string, value: number) => void;
  /** Formats a value as `next` would. */
  format: (value: number, format?: SequenceFormat) => string;
};

const KEY = /^[a-z][a-z0-9_.:-]{0,79}$/;

const assertKey = (key: string): void => {
  if (typeof key !== "string" || !KEY.test(key))
    throw new TypeError(
      `sequences: ${JSON.stringify(key)} is not a series key (lower-case, e.g. "commercialdocument.invoice")`
    );
};

/**
 * Number series in `data_sequence` (data contract §1 auxiliary; catalog Ç26): document
 * numbers, receipt numbers, contact codes. The mechanism only; each owner names its series
 * (`commercialdocument.invoice.2026`, `party.contact`) and its format. Numbers are per file, and so
 * per node: the node's number prefix (`setNumberPrefix`) keeps two branches' numbers apart.
 */
export const createSequences = (context: DataContext): Sequences => {
  const { db } = context;
  const format = (
    value: number,
    { prefix = "", width = 1, node = true }: SequenceFormat = {}
  ): string => {
    if (!Number.isInteger(width) || width < 1 || width > 18)
      throw new TypeError("sequences: width is 1 to 18");
    const nodePrefix = node ? (readNode(db)?.numberPrefix ?? "") : "";
    return `${nodePrefix}${prefix}${String(value).padStart(width, "0")}`;
  };
  const peek = (key: string): number => {
    assertKey(key);
    return (
      (
        db.prepare("SELECT value FROM data_sequence WHERE key = ?").get(key) as
          { value: number } | undefined
      )?.value ?? 0
    );
  };
  return {
    next: (key, options) =>
      context.transaction(() => {
        assertKey(key);
        const { value } = db
          .prepare(
            "INSERT INTO data_sequence (key, value) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET value = value + 1 RETURNING value"
          )
          .get(key) as { value: number };
        return { value, text: format(value, options) };
      }),
    peek,
    ensureAtLeast: (key, value) => {
      assertKey(key);
      if (!Number.isSafeInteger(value) || value < 0)
        throw new TypeError("sequences: value is a whole number from 0");
      context.transaction(() => {
        db.prepare(
          "INSERT INTO data_sequence (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = max(value, excluded.value)"
        ).run(key, value);
      });
    },
    format,
  };
};
