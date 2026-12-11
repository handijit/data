import { createHash } from "node:crypto";

/** The SHA-256 of a text (UTF-8) as 64 lower-case hex characters. */
export const sha256Hex = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** The SHA-256 of a text (UTF-8) as bytes. */
export const sha256Bytes = (text: string): Uint8Array =>
  new Uint8Array(createHash("sha256").update(text, "utf8").digest());
