/** A field the user has to correct, with the sentence to show next to it. */
export type FieldIssue = { field: string; message: string };

/** A value that survives JSON and Electron's structured clone unchanged. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Options of a `ServiceError` beyond its sentence and code. */
export type ServiceErrorOptions = {
  /** The fields to correct, in the order the form shows them. */
  fields?: readonly FieldIssue[];
  /** Facts that go with the refusal (a lock's seconds, the record's current version). */
  details?: Readonly<Record<string, JsonValue>>;
  /** The error that caused it, for the log; never sent across a process. */
  cause?: unknown;
};

/**
 * A `ServiceError` as plain data: what crosses Electron IPC, the data process's port or a JSON
 * file, and what `serviceErrorFrom` rebuilds an error from.
 */
export type ServiceFailure = {
  name: string;
  code: string;
  message: string;
  fields: readonly FieldIssue[];
  details: Readonly<Record<string, JsonValue>>;
};

/**
 * A refusal a program can show: `message` is a sentence for the user (Turkish by default, no
 * paths, no SQL), `code` says what happened for the program's own decisions, `fields` names the
 * inputs to correct and `details` carries facts. The base of every package's error class
 * (`class CariError extends ServiceError<CariErrorCode>`), so one bridge carries all of them
 * across processes with their codes intact. A programmer's mistake is a `TypeError` instead.
 */
export class ServiceError<Code extends string = string> extends Error {
  readonly code: Code;
  readonly fields: readonly FieldIssue[];
  readonly details: Readonly<Record<string, JsonValue>>;

  constructor(message: string, code: Code, options: ServiceErrorOptions = {}) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = "ServiceError";
    this.code = code;
    this.fields = options.fields ?? [];
    this.details = options.details ?? {};
  }

  /** The error as plain data (`JSON.stringify` calls it too). */
  toJSON(): ServiceFailure {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      fields: this.fields.map(({ field, message }) => ({ field, message })),
      details: this.details,
    };
  }
}

const isFieldIssue = (value: unknown): value is FieldIssue =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { field?: unknown }).field === "string" &&
  typeof (value as { message?: unknown }).message === "string";

/**
 * Whether `value` is a failure as plain data: a name, a code and a message as strings, fields
 * (when present) as `{ field, message }` items and details (when present) as an object.
 */
export const isServiceFailure = (value: unknown): value is ServiceFailure => {
  if (typeof value !== "object" || value === null) return false;
  const { name, code, message, fields, details } = value as Record<
    string,
    unknown
  >;
  return (
    typeof name === "string" &&
    typeof code === "string" &&
    typeof message === "string" &&
    (fields === undefined ||
      (Array.isArray(fields) && fields.every(isFieldIssue))) &&
    (details === undefined ||
      (typeof details === "object" &&
        details !== null &&
        !Array.isArray(details)))
  );
};

/**
 * Whether `value` is a `ServiceError`, also one made by another copy of this package or
 * rebuilt after a process boundary (an `Error` with a string `code` and a `fields` array). With
 * `name`, only that class (`isServiceError(error, "CariError")`).
 */
export const isServiceError = (
  value: unknown,
  name?: string
): value is ServiceError =>
  (value instanceof ServiceError ||
    (value instanceof Error &&
      typeof (value as { code?: unknown }).code === "string" &&
      Array.isArray((value as { fields?: unknown }).fields))) &&
  (name === undefined || value.name === name);

/** A failure as plain data from any error-like value (`toJSON` of a `ServiceError`). */
export const toServiceFailure = (error: ServiceError): ServiceFailure =>
  typeof error.toJSON === "function"
    ? error.toJSON()
    : {
        name: error.name,
        code: error.code,
        message: error.message,
        fields: error.fields,
        details: error.details ?? {},
      };

/**
 * Rebuilds an error from a failure that crossed a process: a `ServiceError` with the same
 * name, code, sentence, fields and details. A package that wants its own class back passes a
 * reviver to the service client instead (`errors: { CariError: (f) => new CariError(…) }`).
 */
export const serviceErrorFrom = (failure: ServiceFailure): ServiceError => {
  const error = new ServiceError(failure.message, failure.code, {
    fields: failure.fields ?? [],
    details: failure.details ?? {},
  });
  error.name = failure.name;
  return error;
};
