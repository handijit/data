import type { JsonValue } from "../errors/service-error";

const encodeObject = (
  value: object,
  path: string,
  ancestors: Set<object>
): string => {
  if (Array.isArray(value))
    // Array.from, not map: a hole is read as undefined and refused, never written as ",,".
    return `[${Array.from(value as unknown[], (item, index) => encode(item, `${path}[${String(index)}]`, ancestors)).join(",")}]`;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null)
    throw new TypeError(`canonicalJson: ${path} is not a plain object`);
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    // Keys of one object are distinct, so no two compare equal.
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries
    .map(
      ([key, item]) =>
        `${JSON.stringify(key)}:${encode(item, `${path}.${key}`, ancestors)}`
    )
    .join(",")}}`;
};

const encode = (
  value: unknown,
  path: string,
  ancestors: Set<object>
): string => {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value))
        throw new TypeError(
          `canonicalJson: ${path} is ${String(value)}, which JSON cannot hold`
        );
      return JSON.stringify(value);
    case "object": {
      // An object inside itself has no JSON spelling. The ancestors on the path are tracked, not
      // every object seen, so a value shared by two branches is fine.
      if (ancestors.has(value))
        throw new TypeError(`canonicalJson: ${path} contains itself`);
      ancestors.add(value);
      const text = encodeObject(value, path, ancestors);
      ancestors.delete(value);
      return text;
    }
    default:
      throw new TypeError(
        `canonicalJson: ${path} is a ${typeof value}, which JSON cannot hold`
      );
  }
};

/**
 * JSON with one spelling per value, for hashes and signatures: object keys in code-unit order,
 * no white space, `undefined` properties left out. A non-finite number, a function, a bigint or
 * a class instance (a `Date`) throws `TypeError` instead of being written in a way another
 * reader would spell differently. The journal's hash chain and a package's decision
 * signature use it.
 */
export const canonicalJson = (
  value: JsonValue | Readonly<Record<string, unknown>>
): string => encode(value, "value", new Set());
