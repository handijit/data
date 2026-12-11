import { describe, expect, test } from "vitest";

import { sqlName } from "../../lib/node/sql-name";

describe("sqlName", () => {
  test("should pass a plain table name through", () => {
    for (const name of ["item", "_x", "Item_2", "a1_b2"])
      expect(sqlName(name)).toBe(name);
  });

  test("should refuse anything SQL could read as more than a name", () => {
    for (const name of ["", "1a", "a b", "a;b", "a-b", "a.b", 'a"', "şişe"])
      expect(() => sqlName(name)).toThrow(
        new TypeError(`"${name}" is not a plain SQL table name`)
      );
  });
});
