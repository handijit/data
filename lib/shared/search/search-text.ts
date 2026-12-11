import { foldTurkish } from "@handijitcom/tr";

/**
 * Text as the search index keeps it: Turkish letters folded (İ, ı, ş, ğ, ç, ö, ü to ASCII),
 * lower case, anything but letters and digits as one space. Empty parts are skipped. The same
 * function makes the indexed text and the query, so "ŞİŞE" finds "şişe" and "Sise".
 */
export const searchText = (
  ...parts: readonly (string | null | undefined)[]
): string =>
  foldTurkish(
    parts
      .filter((part) => part !== null && part !== undefined && part !== "")
      .join(" ")
  )
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** The words of what the user typed, folded as `searchText` folds them, at most `max`. */
export const searchWords = (input: string, max = Infinity): string[] => {
  const text = searchText(input);
  return text === "" ? [] : text.split(" ").slice(0, max);
};

/**
 * An FTS5 query from what the user typed: every word must match the start of a word of the
 * indexed text. Each word is quoted, so nothing the user types reads as FTS syntax. Null when
 * nothing searchable is left (show everything instead of nothing).
 */
export const ftsQuery = (input: string, maxWords = 8): string | null => {
  const words = searchWords(input, maxWords);
  return words.length === 0
    ? null
    : words.map((word) => `"${word}"*`).join(" ");
};
