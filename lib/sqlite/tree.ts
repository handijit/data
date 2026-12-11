import { DATA_TEXTS, DataError } from "@handijitcom/data";

import type { SqlConnection } from "./connection";
import { identifier } from "./connection";

/** Options of `createTree`. */
export type TreeOptions = {
  table: string;
  /** The column naming the parent; default `parent_id`. */
  parentColumn?: string;
  /** The key column; default `id`. */
  idColumn?: string;
  /** Whether soft-deleted rows are left out (a `deleted_at` column); default true. */
  liveOnly?: boolean;
  /** The refusal's sentence; default `DATA_TEXTS.store.treeCycle`. */
  cycleText?: string;
};

/** Tree queries over one table with a parent column (`createTree`). */
export type Tree = {
  /** The ids from the top record down to the record's parent (empty for a top record). */
  ancestors: (id: string) => string[];
  /** Every id under the record, nearest first. */
  descendants: (id: string) => string[];
  /** The ids from the top record down to the record itself. */
  path: (id: string) => string[];
  /** 0 for a top record. */
  depth: (id: string) => number;
  /** Whether making `parentId` the record's parent would make a cycle (itself or one below it). */
  wouldCycle: (id: string, parentId: string | null) => boolean;
  /** Throws `DataError` (`TREE_CYCLE`) when it would. */
  assertParent: (id: string, parentId: string | null) => void;
};

// A damaged file may hold a cycle: walks stop after this many steps instead of looping.
const MAX_DEPTH = 1000;

/**
 * The tree helper (catalog Ç16): ancestors, descendants, paths and the cycle check of a table
 * with a parent column (a category tree, a location tree, an object tree), with recursive SQL.
 * `buildTree` (pure entry) shapes the rows for a screen.
 */
export const createTree = (
  db: SqlConnection,
  {
    table,
    parentColumn = "parent_id",
    idColumn = "id",
    liveOnly = true,
    cycleText,
  }: TreeOptions
): Tree => {
  const name = identifier(table, "table name");
  const parent = identifier(parentColumn, "column name");
  const key = identifier(idColumn, "column name");
  const live = liveOnly ? " AND t.deleted_at IS NULL" : "";
  const ancestors = (id: string): string[] =>
    (
      db
        .prepare(
          `WITH RECURSIVE up(id, parent, depth) AS (
             SELECT t.${key}, t.${parent}, 0 FROM ${name} t WHERE t.${key} = ?${live}
             UNION ALL
             SELECT t.${key}, t.${parent}, up.depth + 1 FROM ${name} t JOIN up ON t.${key} = up.parent
              WHERE up.depth < ${String(MAX_DEPTH)}${live}
           )
           SELECT id FROM up WHERE depth > 0 ORDER BY depth DESC`
        )
        .all(id) as { id: string }[]
    ).map((row) => row.id);
  const descendants = (id: string): string[] =>
    (
      db
        .prepare(
          `WITH RECURSIVE down(id, depth) AS (
             SELECT t.${key}, 1 FROM ${name} t WHERE t.${parent} = ?${live}
             UNION
             SELECT t.${key}, down.depth + 1 FROM ${name} t JOIN down ON t.${parent} = down.id
              WHERE down.depth < ${String(MAX_DEPTH)}${live}
           )
           SELECT id, MIN(depth) AS depth FROM down GROUP BY id ORDER BY depth, id`
        )
        .all(id) as { id: string }[]
    ).map((row) => row.id);
  const wouldCycle = (id: string, parentId: string | null): boolean =>
    parentId !== null &&
    (parentId === id || descendants(id).includes(parentId));
  return {
    ancestors,
    descendants,
    path: (id) => [...ancestors(id), id],
    depth: (id) => ancestors(id).length,
    wouldCycle,
    assertParent: (id, parentId) => {
      if (wouldCycle(id, parentId))
        throw new DataError(
          cycleText ?? DATA_TEXTS.store.treeCycle,
          "TREE_CYCLE"
        );
    },
  };
};
