import { existsSync } from "node:fs";

import { DATA_TEXTS, DataError } from "@handijitcom/data";
import type { DataKey } from "@handijitcom/data";

import {
  createDataKey,
  isRecoveryEnvelope,
  KEY_BYTES,
  renewRecoveryCode,
  unwrapDataKey,
  type CreatedDataKey,
} from "./data-key";
import { readRecoveryEnvelope } from "./encrypted-file";

/**
 * Where the key is kept: `createSecretStore` of `@handijitcom/electron/main` fits. `read` must
 * tell a missing secret from one that does not open and must keep the latter; `set` must reject
 * when the operating system offers no encryption, never write plain text.
 */
type KeyVault = {
  read: (
    name: string
  ) => Promise<
    { status: "found"; value: string } | { status: "missing" | "unreadable" }
  >;
  set: (name: string, value: string) => Promise<void>;
};

/** What a start finds (`resolveDataKey`). */
type ResolvedDataKey =
  | { status: "ready"; dataKey: DataKey }
  /**
   * A first start, or one whose code was never confirmed: show and print `recoveryCode`, then
   * call `confirm`. Until then every start answers with a new code for the same key.
   */
  | ({ status: "created"; confirm: () => Promise<void> } & CreatedDataKey)
  /**
   * There is data here and this computer has no key that opens (a copied folder, a reset key
   * store): ask for the printed code. `recover` stores the key again.
   */
  | {
      status: "needs-code";
      recover: (recoveryCode: string) => Promise<DataKey>;
    };

const toText = (dataKey: DataKey, isConfirmed: boolean): string =>
  JSON.stringify({
    key: Buffer.from(dataKey.key).toString("base64"),
    recovery: dataKey.recovery,
    isConfirmed,
  });

const fromText = (
  text: string
): { dataKey: DataKey; isConfirmed: boolean } | null => {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const key = Buffer.from(String(value.key), "base64");
    if (key.length !== KEY_BYTES || !isRecoveryEnvelope(value.recovery))
      return null;
    return {
      dataKey: { key: new Uint8Array(key), recovery: value.recovery },
      isConfirmed: value.isConfirmed === true,
    };
  } catch {
    return null;
  }
};

const DEFAULT_NAME = "data-key";

const store = async (
  vault: KeyVault,
  name: string,
  dataKey: DataKey,
  isConfirmed: boolean
): Promise<void> => {
  const text = toText(dataKey, isConfirmed);
  await vault.set(name, text);
  const stored = await vault.read(name);
  if (stored.status !== "found" || stored.value !== text)
    throw new DataError(
      DATA_TEXTS.encryption.keyNotStored,
      "ENCRYPTION_KEY_NOT_STORED"
    );
};

/**
 * Keeps a key as this computer's, its recovery code taken as printed: the key of
 * `renewRecoveryCode` once the new code is confirmed (until then the old one counts), or a key
 * `unwrapDataKey` gave for a data file this computer's own key does not open.
 */
export const storeDataKey = ({
  vault,
  dataKey,
  name = DEFAULT_NAME,
}: {
  vault: KeyVault;
  dataKey: DataKey;
  /** The secret's name in the vault. Default `data-key`. */
  name?: string;
}): Promise<void> => store(vault, name, dataKey, true);

/**
 * Finds, makes or recovers the key of the data file at `dataFile`. A new key is made only when
 * there is no data file; a stored key is read back before anything is encrypted with it.
 */
export const resolveDataKey = async ({
  vault,
  dataFile,
  name = DEFAULT_NAME,
}: {
  vault: KeyVault;
  /** The encrypted data file (`veri.db` in the company's folder). */
  dataFile: string;
  /** The secret's name in the vault. Default `data-key`. */
  name?: string;
}): Promise<ResolvedDataKey> => {
  const found = await vault.read(name);
  const kept = found.status === "found" ? fromText(found.value) : null;
  if (kept?.isConfirmed === true)
    return { status: "ready", dataKey: kept.dataKey };
  if (kept === null && existsSync(dataFile))
    return {
      status: "needs-code",
      recover: async (recoveryCode) => {
        const dataKey = unwrapDataKey(
          readRecoveryEnvelope(dataFile),
          recoveryCode
        );
        await storeDataKey({ vault, dataKey, name });
        return dataKey;
      },
    };
  const created =
    kept === null ? createDataKey() : renewRecoveryCode(kept.dataKey);
  await store(vault, name, created.dataKey, false);
  return {
    status: "created",
    ...created,
    confirm: () => storeDataKey({ vault, dataKey: created.dataKey, name }),
  };
};

export type { KeyVault, ResolvedDataKey };
