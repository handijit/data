import { describe, expect, test } from "vitest";

import {
  BackupError,
  DataError,
  isServiceError,
  isServiceFailure,
  SchemaTooNewError,
  ServiceError,
  serviceErrorFrom,
  toServiceFailure,
} from "../../lib/index";
import type { ServiceFailure } from "../../lib/index";

describe("ServiceError", () => {
  test("should keep its sentence, code, fields, details and cause", () => {
    const cause = new Error("disk");
    const error = new ServiceError("Ad boş olamaz.", "INVALID", {
      fields: [{ field: "name", message: "Ad girin." }],
      details: { max: 3 },
      cause,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ServiceError");
    expect(error.message).toBe("Ad boş olamaz.");
    expect(error.code).toBe("INVALID");
    expect(error.fields).toEqual([{ field: "name", message: "Ad girin." }]);
    expect(error.details).toEqual({ max: 3 });
    expect(error.cause).toBe(cause);
  });

  test("should default to no fields, no details and no cause", () => {
    const error = new ServiceError("x", "X");
    expect(error.fields).toEqual([]);
    expect(error.details).toEqual({});
    expect("cause" in error).toBe(false);
  });

  test("should become plain data without the cause, extra field keys dropped", () => {
    const error = new ServiceError("x", "X", {
      fields: [{ field: "a", message: "b", extra: 1 } as never],
      details: { n: 1 },
      cause: new Error("secret path"),
    });
    const failure = error.toJSON();
    expect(failure).toEqual({
      name: "ServiceError",
      code: "X",
      message: "x",
      fields: [{ field: "a", message: "b" }],
      details: { n: 1 },
    });
    expect(JSON.parse(JSON.stringify(error))).toEqual(failure);
  });
});

describe("isServiceFailure", () => {
  const base = { name: "ServiceError", code: "X", message: "m" };

  test("should accept a failure with or without fields and details", () => {
    expect(isServiceFailure(base)).toBe(true);
    expect(
      isServiceFailure({
        ...base,
        fields: [{ field: "a", message: "b" }],
        details: {},
      })
    ).toBe(true);
  });

  test.each([
    ["null", null],
    ["a string", "x"],
    ["a number name", { ...base, name: 1 }],
    ["a missing code", { name: "a", message: "m" }],
    ["a number message", { ...base, message: 2 }],
    ["fields that are not a list", { ...base, fields: {} }],
    ["a field issue without a message", { ...base, fields: [{ field: "a" }] }],
    ["a null field issue", { ...base, fields: [null] }],
    [
      "a field issue with a number field",
      { ...base, fields: [{ field: 1, message: "m" }] },
    ],
    ["details that are a list", { ...base, details: [] }],
    ["details that are null", { ...base, details: null }],
    ["details that are a string", { ...base, details: "x" }],
  ])("should refuse %s", (_label, value) => {
    expect(isServiceFailure(value)).toBe(false);
  });
});

describe("isServiceError", () => {
  test("should recognise its own class, subclasses and a rebuilt error-like value", () => {
    expect(isServiceError(new ServiceError("m", "X"))).toBe(true);
    expect(isServiceError(new DataError("m"))).toBe(true);
    const foreign = Object.assign(new Error("m"), { code: "X", fields: [] });
    expect(isServiceError(foreign)).toBe(true);
  });

  test("should refuse what is not one", () => {
    expect(isServiceError(new Error("m"))).toBe(false);
    expect(
      isServiceError(Object.assign(new Error("m"), { code: 1, fields: [] }))
    ).toBe(false);
    expect(isServiceError(Object.assign(new Error("m"), { code: "X" }))).toBe(
      false
    );
    expect(isServiceError({ code: "X", fields: [] })).toBe(false);
    expect(isServiceError(null)).toBe(false);
  });

  test("should check the class name when one is given", () => {
    const error = new DataError("m", "X");
    expect(isServiceError(error, "DataError")).toBe(true);
    expect(isServiceError(error, "CariError")).toBe(false);
  });
});

describe("toServiceFailure", () => {
  test("should use toJSON when the error has it", () => {
    expect(toServiceFailure(new DataError("m", "X"))).toEqual({
      name: "DataError",
      code: "X",
      message: "m",
      fields: [],
      details: {},
    });
  });

  test("should read an error-like value without toJSON", () => {
    const foreign = Object.assign(new Error("m"), {
      name: "CariError",
      code: "X",
      fields: [{ field: "a", message: "b" }],
    }) as unknown as ServiceError;
    expect(toServiceFailure(foreign)).toEqual({
      name: "CariError",
      code: "X",
      message: "m",
      fields: [{ field: "a", message: "b" }],
      details: {},
    });
    const withDetails = Object.assign(new Error("m"), {
      code: "X",
      fields: [],
      details: { n: 1 },
    }) as unknown as ServiceError;
    expect(toServiceFailure(withDetails).details).toEqual({ n: 1 });
  });
});

describe("serviceErrorFrom", () => {
  test("should rebuild a ServiceError with the failure's name", () => {
    const failure: ServiceFailure = {
      name: "CariError",
      code: "NOT_FOUND",
      message: "Yok.",
      fields: [{ field: "id", message: "?" }],
      details: { id: "x" },
    };
    const error = serviceErrorFrom(failure);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.toJSON()).toEqual(failure);
  });

  test("should default missing fields and details of a failure that crossed loosely", () => {
    const error = serviceErrorFrom({
      name: "X",
      code: "Y",
      message: "m",
    } as ServiceFailure);
    expect(error.fields).toEqual([]);
    expect(error.details).toEqual({});
  });
});

describe("DataError, BackupError, SchemaTooNewError", () => {
  test("should default DataError's code to DATA_ERROR", () => {
    const error = new DataError("m");
    expect(error.code).toBe("DATA_ERROR");
    expect(error.name).toBe("DataError");
    expect(error).toBeInstanceOf(ServiceError);
    expect(new DataError("m", "X", { details: { a: 1 } }).details).toEqual({
      a: 1,
    });
  });

  test("should make a BackupError with its code and cause", () => {
    const cause = new Error("io");
    const error = new BackupError("Parola yanlış.", "WRONG_PASSWORD", {
      cause,
    });
    expect(error).toBeInstanceOf(DataError);
    expect(error.name).toBe("BackupError");
    expect(error.code).toBe("WRONG_PASSWORD");
    expect(error.cause).toBe(cause);
    expect(new BackupError("m", "REFUSED").code).toBe("REFUSED");
  });

  test("should name both versions of a schema that is too new", () => {
    const error = new SchemaTooNewError(5, 3);
    expect(error).toBeInstanceOf(DataError);
    expect(error.name).toBe("SchemaTooNewError");
    expect(error.code).toBe("SCHEMA_TOO_NEW");
    expect(error.message).toBe(
      "The data file is version 5; this program knows up to 3"
    );
    expect(error.fileVersion).toBe(5);
    expect(error.knownVersion).toBe(3);
    expect(error.details).toEqual({ fileVersion: 5, knownVersion: 3 });
    expect(new SchemaTooNewError(2, 1, "party module").message).toBe(
      "The party module is version 2; this program knows up to 1"
    );
  });
});
