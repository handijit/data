import type { DataTable } from "@handijitcom/data";
import { exportTables } from "@handijitcom/data/sheet";

/**
 * An operation's answer with the tables at `at` turned into one spreadsheet's bytes. An answer
 * that holds no list there (a refusal) comes back as it is; the answer itself is never changed.
 */
export const tablesAsFile = (
  answer: unknown,
  { format, at }: { format: "xlsx" | "csv"; at: readonly string[] },
  now: Date
): unknown => {
  const [key, ...rest] = at;
  if (key === undefined)
    return Array.isArray(answer)
      ? exportTables(answer as readonly DataTable[], format, now)
      : answer;
  if (
    typeof answer !== "object" ||
    answer === null ||
    !Object.hasOwn(answer, key)
  )
    return answer;
  const held = (answer as Record<string, unknown>)[key];
  return { ...answer, [key]: tablesAsFile(held, { format, at: rest }, now) };
};
