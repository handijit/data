import type { DataFailure, DataRequest } from "../../types/data-process";

/** Why the data process could not answer a request with what its handler returned. */
export type InternalFailureReason = "async-answer" | "not-cloneable";

/**
 * The data process's answer when what a request's handler returned cannot be sent (a promise,
 * a function, a class instance the port cannot copy): an `INTERNAL` `ServiceError` with the
 * user's sentence, and in `details` what main logs (the request, the channel, the reason). The
 * process stays up; only this request fails.
 */
export const internalFailure = (
  message: string,
  request: DataRequest,
  reason: InternalFailureReason,
  cause?: unknown
): DataFailure => ({
  message,
  code: "INTERNAL",
  name: "ServiceError",
  details: {
    request: request.type,
    ...(request.type === "op" ? { channel: request.channel } : {}),
    reason,
    // A DOMException (the port's DataCloneError) is not an Error everywhere.
    ...(typeof (cause as { message?: unknown } | null)?.message === "string"
      ? { error: (cause as { message: string }).message }
      : {}),
  },
});
