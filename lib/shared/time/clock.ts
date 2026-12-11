const INSTANT =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
const CALENDAR_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** The instant text of a millisecond time: ISO 8601 UTC with milliseconds and `Z`, 24 characters. */
export const toInstant = (time: number): string => new Date(time).toISOString();

/**
 * Whether `value` is an instant as the tables keep it (data contract §5.1): 24 characters,
 * `2026-11-12T07:05:31.123Z`, a real date. Such texts sort as the times they name.
 */
export const isInstant = (value: unknown): value is string =>
  typeof value === "string" &&
  INSTANT.test(value) &&
  // The pattern admits only parsable texts; the round trip refuses a day the month lacks.
  new Date(value).toISOString() === value;

/** Whether `value` is a calendar day (`YYYY-MM-DD`, no time zone) that exists. */
export const isCalendarDate = (value: unknown): value is string =>
  typeof value === "string" &&
  CALENDAR_DATE.test(value) &&
  new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;

/** Options of `createUtcClock`. */
export type UtcClockOptions = {
  /** The clock in milliseconds; default `Date.now()`, read on every call. */
  now?: () => number;
  /**
   * The latest instant already written (the file's last journal entry): the clock never
   * answers this instant or an earlier one.
   */
  after?: string | null;
};

/**
 * A clock that only moves forward (data contract §5.3): each instant it answers is at least
 * 1 ms after the one before, even when the computer's clock is turned back. Seeded with
 * `after`, it continues where a file left off.
 */
export const createUtcClock = ({
  now = () => Date.now(),
  after = null,
}: UtcClockOptions = {}): (() => string) => {
  if (after !== null && !isInstant(after))
    throw new TypeError(
      `createUtcClock: after must be an ISO 8601 UTC instant, received ${JSON.stringify(after)}`
    );
  let last = after === null ? -Infinity : Date.parse(after);
  return () => {
    last = Math.max(now(), last + 1);
    return toInstant(last);
  };
};

/**
 * The current instant as the tables keep it (`2026-11-12T07:05:31.123Z`), strictly after the
 * previous answer in this process. A data context (`createDataContext`) keeps its own clock,
 * seeded from the file, so instants also grow across restarts.
 */
export const nowUtc: () => string = /* @__PURE__ */ createUtcClock();
