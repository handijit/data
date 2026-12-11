import { foldTurkish } from "@handijitcom/tr";

/**
 * The key that makes a name or code unique without regard to case, in Turkish (data contract
 * §8.4): Turkish letters folded ("IŞIK", "ışık" and "Isik" give one key), then upper case,
 * surrounding space trimmed and runs of space made one. Punctuation stays, so "A-1" and "A1"
 * are different codes. Kept in a `code_key` or `name_key` column with
 * `CREATE UNIQUE INDEX … (code_key) WHERE deleted_at IS NULL` instead of `COLLATE NOCASE`,
 * which knows only ASCII letters.
 */
export const uniqueKey = (value: string): string => {
  if (typeof value !== "string")
    throw new TypeError(
      `uniqueKey: expected a string, received ${typeof value}`
    );
  return foldTurkish(value.normalize("NFC"))
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
};

/**
 * A unique key made distinct for a sync collision (data contract §11.5): the incoming record
 * keeps its row and its code gets the source node's short name (`C00012-A3F`,
 * `nodeShortName`).
 */
export const collisionKey = (key: string, nodeShortName: string): string =>
  `${key}-${nodeShortName}`;

/**
 * A node's short name for `collisionKey` (data contract §11.5, "kaynak düğüm kısa adı"): the
 * last three hex digits of its node id, upper case (`…-4a7c2e19ba3f` → `A3F`). They come from
 * the id's random bits, so two nodes of one company rarely share them; a key still taken after
 * that gets a counter (`C00012-A3F-2`). Throws `TypeError` for what is not a node id.
 */
export const nodeShortName = (nodeId: string): string => {
  if (
    typeof nodeId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      nodeId
    )
  )
    throw new TypeError("nodeShortName: expected a node id (a UUID)");
  return nodeId.slice(-3).toUpperCase();
};
