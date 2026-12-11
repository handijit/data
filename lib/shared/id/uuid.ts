/**
 * A record's id as one package names it: a UUIDv7 string branded with the entity it belongs to
 * (`Id<"party.account">`), so an account's id cannot be passed where a movement's is expected.
 * The brand exists only for the type checker; at run time an id is a plain string.
 */
export type Id<Entity extends string = string> = string & {
  readonly __entity?: Entity;
};

const HEX = /* @__PURE__ */ Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0")
);
const ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_TIME = 2 ** 48 - 1;
const COUNTER_MAX = 0xfff;
// A new millisecond starts its counter in the lower half, so a burst of ids in one millisecond
// has at least 2048 steps before it borrows the next one.
const COUNTER_SEED = 0x800;

/** The canonical text of 16 bytes: lower-case hex in 8-4-4-4-12 groups. */
const format = (bytes: Uint8Array): string => {
  let text = "";
  for (let index = 0; index < 16; index += 1) {
    if (index === 4 || index === 6 || index === 8 || index === 10) text += "-";
    text += HEX[bytes[index] as number] as string;
  }
  return text;
};

/**
 * A UUIDv7 (RFC 9562 §5.7) from a millisecond time and the bytes that fill the rest: the time
 * in the first 48 bits, the version and variant bits set, everything else from `rest` (10 bytes
 * or more; only the first 10 are read). The deterministic legacy ids and `newId` share it.
 */
export const uuidV7From = (time: number, rest: Uint8Array): string => {
  if (!Number.isInteger(time) || time < 0 || time > MAX_TIME)
    throw new RangeError(
      `uuidV7From: time must be a whole number of milliseconds from 0 to 2^48 - 1, received ${String(time)}`
    );
  if (rest.length < 10)
    throw new RangeError("uuidV7From: rest must hold at least 10 bytes");
  const bytes = new Uint8Array(16);
  // 48 bits do not fit a 32-bit bitwise operation: the top 16 bits are taken by division.
  const high = Math.floor(time / 2 ** 32);
  const low = time % 2 ** 32;
  bytes[0] = (high >>> 8) & 0xff;
  bytes[1] = high & 0xff;
  bytes[2] = (low >>> 24) & 0xff;
  bytes[3] = (low >>> 16) & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;
  bytes.set(rest.subarray(0, 10), 6);
  bytes[6] = 0x70 | ((bytes[6] as number) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f);
  return format(bytes);
};

/** Whether `value` is a UUIDv7 in its canonical text (lower case, hyphenated, 36 characters). */
export const isId = (value: unknown): value is Id =>
  typeof value === "string" && ID_PATTERN.test(value);

/** The millisecond time a UUIDv7 carries; throws `TypeError` for anything else. */
export const idTime = (id: string): number => {
  if (!isId(id))
    throw new TypeError(`idTime: ${JSON.stringify(id)} is not a UUIDv7`);
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
};

type IdState = { time: number; counter: number };

/** Options of `createIdGenerator`, for tests that need a fixed clock or fixed randomness. */
export type IdGeneratorOptions = {
  /** The clock in milliseconds; default `Date.now()`, read on every call. */
  now?: () => number;
  /** Fills a buffer with random bytes; default the platform's `crypto.getRandomValues`. */
  random?: (bytes: Uint8Array<ArrayBuffer>) => void;
};

/**
 * A UUIDv7 generator whose ids only ever grow (RFC 9562 §6.2, method 1): the 12 bits after the
 * version hold a counter that steps within one millisecond; when it runs out, or when the
 * clock goes back, the generator borrows the next millisecond instead of repeating or going
 * back. The remaining 62 bits are random.
 */
export const createIdGenerator = ({
  now = () => Date.now(),
  random = (bytes) => {
    globalThis.crypto.getRandomValues(bytes);
  },
}: IdGeneratorOptions = {}): (() => string) => {
  const state: IdState = { time: -1, counter: 0 };
  const bytes = new Uint8Array(10);
  return () => {
    random(bytes);
    const clock = now();
    if (clock > state.time) {
      state.time = clock;
      state.counter =
        (((bytes[0] as number) << 8) | (bytes[1] as number)) &
        (COUNTER_SEED - 1);
    } else if (state.counter < COUNTER_MAX) {
      state.counter += 1;
    } else {
      state.time += 1;
      state.counter = 0;
    }
    bytes[0] = (state.counter >>> 8) & 0x0f;
    bytes[1] = state.counter & 0xff;
    return uuidV7From(state.time, bytes);
  };
};

// One generator per process, so the ids it makes keep growing.
const generate = /* @__PURE__ */ createIdGenerator();

/**
 * A new record id: a UUIDv7, lower case and hyphenated (`0193a3c4-7e21-7a3b-9c4d-2f1e0b9a8c71`).
 * Ids made in one process sort in the order they were made. The only id maker of the
 * data contract's tables (data contract §2.3).
 */
export const newId = <Entity extends string = string>(): Id<Entity> =>
  generate();
