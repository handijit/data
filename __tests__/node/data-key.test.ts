import { existsSync, mkdirSync, writeFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { DataKey } from "../../lib/index";
import {
  createDataKey,
  readRecoveryEnvelope,
  renewRecoveryCode,
  resolveDataKey,
  storeDataKey,
  unwrapDataKey,
  type KeyVault,
} from "../../lib/node";
import {
  startVault,
  vaultFolders,
  type VaultFolders,
} from "../support/encrypted-fixture";

const code = (error: unknown) => (error as { code?: string }).code;
const thrown = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
};

describe("the recovery code", () => {
  test("should print seven groups of four letters nobody can misread", () => {
    const { recoveryCode } = createDataKey();
    expect(recoveryCode).toMatch(
      /^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/
    );
  });

  test("should open the key however it is typed", () => {
    const { dataKey, recoveryCode } = createDataKey();
    for (const typed of [
      recoveryCode,
      recoveryCode.toLowerCase(),
      ` ${recoveryCode.replaceAll("-", " ")} `,
      recoveryCode.replaceAll("0", "o").replaceAll("1", "ı"),
      recoveryCode.replaceAll("0", "O").replaceAll("1", "İ"),
    ])
      expect(unwrapDataKey(dataKey.recovery, typed)).toEqual(dataKey);
  });

  test("should tell a mistyped code from another file's, and repeat neither", () => {
    const { dataKey, recoveryCode } = createDataKey();
    const other = createDataKey().recoveryCode;
    const first = recoveryCode.startsWith("A") ? "B" : "A";
    for (const [typed, expected] of [
      ["", "RECOVERY_CODE_MISTYPED"],
      [recoveryCode.slice(1), "RECOVERY_CODE_MISTYPED"],
      [first + recoveryCode.slice(1), "RECOVERY_CODE_MISTYPED"],
      [other, "RECOVERY_CODE_WRONG"],
    ] as const) {
      const error = thrown(() => unwrapDataKey(dataKey.recovery, typed));
      expect(code(error)).toBe(expected);
      if (typed !== "") expect((error as Error).message).not.toContain(typed);
    }
  });

  test("should renew the code and keep the key; the old envelope keeps the old code", () => {
    const first = createDataKey();
    const second = renewRecoveryCode(first.dataKey);
    expect(second.dataKey.key).toEqual(first.dataKey.key);
    expect(second.dataKey.recovery.keyId).toBe(first.dataKey.recovery.keyId);
    expect(
      unwrapDataKey(second.dataKey.recovery, second.recoveryCode).key
    ).toEqual(first.dataKey.key);
    expect(
      code(
        thrown(() => unwrapDataKey(second.dataKey.recovery, first.recoveryCode))
      )
    ).toBe("RECOVERY_CODE_WRONG");
  });

  test("should not carry the key or the code in the envelope", () => {
    const { dataKey, recoveryCode } = createDataKey();
    const text = JSON.stringify(dataKey.recovery);
    expect(text).not.toContain(Buffer.from(dataKey.key).toString("hex"));
    expect(text).not.toContain(recoveryCode.replaceAll("-", ""));
  });
});

describe("resolveDataKey", () => {
  let folders: VaultFolders;
  beforeEach(() => {
    folders = vaultFolders();
  });
  afterEach(() => folders.remove());

  const memoryVault = (initial: Record<string, string> = {}) => {
    const values = new Map(Object.entries(initial));
    const vault: KeyVault = {
      read: (name) => {
        const value = values.get(name);
        return Promise.resolve(
          value === undefined
            ? { status: "missing" }
            : value === "?"
              ? { status: "unreadable" }
              : { status: "found", value }
        );
      },
      set: (name, value) => {
        values.set(name, value);
        return Promise.resolve();
      },
    };
    return { vault, values };
  };
  const resolve = (vault: KeyVault, name?: string) =>
    resolveDataKey({
      vault,
      dataFile: folders.path,
      ...(name === undefined ? {} : { name }),
    });
  const writeData = (dataKey: DataKey) => {
    const { op, tell } = startVault(folders, dataKey);
    op("add", 1);
    tell({ type: "close" });
  };

  test("should make a key at the first start and show a code until it is confirmed", async () => {
    const { vault, values } = memoryVault();
    const first = await resolve(vault);
    if (first.status !== "created") throw new Error(first.status);
    // The code was never confirmed (the program closed on that screen): a new code, the same key.
    const second = await resolve(vault);
    if (second.status !== "created") throw new Error(second.status);
    expect(second.dataKey.key).toEqual(first.dataKey.key);
    expect(second.recoveryCode).not.toBe(first.recoveryCode);
    await second.confirm();
    expect(await resolve(vault)).toEqual({
      status: "ready",
      dataKey: second.dataKey,
    });
    expect([...values.keys()]).toEqual(["data-key"]);
    for (const value of values.values())
      expect(value).not.toContain(second.recoveryCode);
  });

  test("should ask for the code when there is data and no key, and store the key again", async () => {
    const { dataKey, recoveryCode } = createDataKey();
    writeData(dataKey);
    for (const initial of [
      {},
      { "data-key": "?" },
      { "data-key": "{}" },
      { "data-key": "x" },
    ]) {
      const { vault } = memoryVault(initial as Record<string, string>);
      const found = await resolve(vault);
      if (found.status !== "needs-code") throw new Error(found.status);
      await expect(
        found.recover(createDataKey().recoveryCode)
      ).rejects.toMatchObject({ code: "RECOVERY_CODE_WRONG" });
      const recovered = await found.recover(recoveryCode);
      expect(recovered.key).toEqual(dataKey.key);
      expect(await resolve(vault)).toEqual({
        status: "ready",
        dataKey: recovered,
      });
      const again = startVault(folders, recovered);
      expect(again.visits()).toEqual(["v1"]);
      again.tell({ type: "close" });
    }
  });

  test("should keep a renewed code only once it is stored", async () => {
    const { vault } = memoryVault();
    const first = await resolve(vault);
    if (first.status !== "created") throw new Error(first.status);
    await first.confirm();
    writeData(first.dataKey);
    const renewed = renewRecoveryCode(first.dataKey);
    expect(await resolve(vault)).toEqual({
      status: "ready",
      dataKey: first.dataKey,
    });
    await storeDataKey({ vault, dataKey: renewed.dataKey });
    expect(await resolve(vault)).toEqual({
      status: "ready",
      dataKey: renewed.dataKey,
    });
    await storeDataKey({ vault, dataKey: first.dataKey, name: "klinik" });
    expect(await resolve(vault, "klinik")).toEqual({
      status: "ready",
      dataKey: first.dataKey,
    });
  });

  test("should refuse to go on when the key store does not keep the key", async () => {
    const { vault } = memoryVault();
    const forgetful = { ...vault, set: () => Promise.resolve() };
    await expect(resolve(forgetful, "klinik")).rejects.toMatchObject({
      code: "ENCRYPTION_KEY_NOT_STORED",
    });
    const unavailable = {
      ...vault,
      set: vi.fn(() => Promise.reject(new Error("no key store"))),
    };
    await expect(resolve(unavailable)).rejects.toThrow("no key store");
    expect(existsSync(folders.path)).toBe(false);
  });

  test("should read the envelope of a data file without a key, and of nothing else", () => {
    const { dataKey } = createDataKey();
    writeData(dataKey);
    expect(readRecoveryEnvelope(folders.path)).toEqual(dataKey.recovery);
    mkdirSync(folders.backupDirectory);
    const other = `${folders.backupDirectory}/x`;
    writeFileSync(other, "SQLite format 3");
    expect(code(thrown(() => readRecoveryEnvelope(other)))).toBe(
      "NOT_ENCRYPTED"
    );
  });
});
