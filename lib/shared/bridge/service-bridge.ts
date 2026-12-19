import { DataError } from "../errors/data-error";
import type { ServiceFailure } from "../errors/service-error";
import {
  isServiceError,
  isServiceFailure,
  serviceErrorFrom,
  toServiceFailure,
} from "../errors/service-error";
import type { DataTexts } from "../texts/data.texts";
import { DATA_TEXTS } from "../texts/data.texts";

/** The names of a service's methods (its keys whose values are functions). */
export type MethodName<Api> = {
  [K in keyof Api]: Api[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Api] &
  string;

/**
 * The service as a page or main reaches it across a process: every method answers a promise
 * of what the service's method answers.
 */
export type ServiceClient<
  Api,
  Methods extends MethodName<Api> = MethodName<Api>,
> = {
  [K in Methods]: Api[K] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

/**
 * What a dispatcher answers: the method's value, or the refusal as plain data. Electron hands a
 * thrown error to the page as a bare message ("Error invoking remote method …"), so a refusal
 * travels as a value and the client throws it again with its name, code and fields.
 */
export type ServiceReply<T = unknown> =
  { ok: true; value: T } | { ok: false; error: ServiceFailure };

/** Sends one call across the process boundary and resolves with the other side's reply. */
export type ServiceInvoke = (
  method: string,
  args: readonly unknown[]
) => Promise<unknown>;

/** Rebuilds a package's own error class from a failure (`CariError`, `KasaError`). */
export type ErrorReviver = (failure: ServiceFailure) => Error;

/** Options of `createServiceClient`. */
export type ServiceClientOptions<Methods extends string> = {
  /** The methods the client offers: the same list the dispatcher answers. */
  methods: readonly Methods[];
  /** The program's bridge (`(method, args) => ipcRenderer.invoke(channel, method, args)`). */
  invoke: ServiceInvoke;
  /**
   * Revivers by error name. A failure without one is rebuilt as a `DataError` (for `DataError`
   * and `BackupError`) or a `ServiceError` with the failure's name.
   */
  errors?: Readonly<Record<string, ErrorReviver>>;
};

/** Options of `createServiceDispatcher`. */
export type ServiceDispatcherOptions<
  Api,
  Methods extends MethodName<Api>,
  Context,
> = {
  /** The methods it answers; any other name is refused with `UNKNOWN_METHOD`. */
  methods: readonly Methods[];
  /**
   * The service, or a function that gives the service for a call's context (the signed-in
   * user the IPC handler names), for a service whose methods take the actor first.
   */
  service: Api | ((context: Context) => Api);
  /** The methods that write: refused with `READ_ONLY` while `readOnly()` is true. */
  writes?: readonly Methods[];
  /** Whether writing is off now (a license that is revoked, expired or released). */
  readOnly?: () => boolean;
  /**
   * Other errors that are refusals rather than bugs (by default only `ServiceError`s are);
   * they are answered with `INVALID_INPUT` and the service's sentence for it.
   */
  isRefusal?: (error: unknown) => boolean;
  /** Replaces any of `DATA_TEXTS.service`. */
  texts?: Partial<DataTexts["service"]>;
};

/** Answers one call: main's IPC handler passes what the page sent, unchecked. */
export type ServiceDispatcher<Context = undefined> = (
  method: unknown,
  args: unknown,
  context?: Context
) => Promise<ServiceReply>;

const isReply = (value: unknown): value is ServiceReply =>
  typeof value === "object" &&
  value !== null &&
  ((value as { ok?: unknown }).ok === true
    ? "value" in value
    : (value as { ok?: unknown }).ok === false &&
      isServiceFailure((value as { error?: unknown }).error));

const assertMethods = (caller: string, methods: readonly string[]): void => {
  if (
    !Array.isArray(methods) ||
    methods.length === 0 ||
    !methods.every((method) => typeof method === "string" && method !== "")
  )
    throw new TypeError(`${caller}: methods must be a non-empty list of names`);
  if (new Set(methods).size !== methods.length)
    throw new TypeError(`${caller}: methods names a method twice`);
};

const DATA_ERRORS: ReadonlySet<string> = new Set([
  "DataError",
  "BackupError",
  "SchemaTooNewError",
]);

const revive = (
  failure: ServiceFailure,
  errors: Readonly<Record<string, ErrorReviver>>
): Error => {
  // An own reviver only: a failure named "constructor" must not reach Object.prototype's.
  const reviver = Object.hasOwn(errors, failure.name)
    ? errors[failure.name]
    : undefined;
  if (reviver !== undefined) return reviver(failure);
  if (DATA_ERRORS.has(failure.name)) {
    const error = new DataError(failure.message, failure.code, {
      fields: failure.fields ?? [],
      details: failure.details ?? {},
    });
    error.name = failure.name;
    return error;
  }
  return serviceErrorFrom(failure);
};

/**
 * The client half of a service bridge: one async method per name in `methods`, each sending its
 * arguments through `invoke` and answering the dispatcher's value, or throwing the refusal
 * rebuilt with its name, code, fields and details. A reply that is not a `ServiceReply` throws
 * `TypeError` (the bridge is wired wrong).
 */
export const createServiceClient = <
  Api,
  Methods extends MethodName<Api> = MethodName<Api>,
>({
  methods,
  invoke,
  errors = {},
}: ServiceClientOptions<Methods>): ServiceClient<Api, Methods> => {
  assertMethods("createServiceClient", methods);
  const client: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of methods) {
    client[method] = async (...args: unknown[]) => {
      const reply = await invoke(method, args);
      if (!isReply(reply))
        throw new TypeError(
          `createServiceClient: ${method} answered something that is not a ServiceReply; answer it with createServiceDispatcher`
        );
      if (reply.ok) return reply.value;
      throw revive(reply.error, errors);
    };
  }
  return client as ServiceClient<Api, Methods>;
};

/** Answers one call at once, in the data process: an `ops` entry passes what main sent. */
export type SyncServiceDispatcher<Context = undefined> = (
  method: unknown,
  args: unknown,
  context?: Context
) => ServiceReply;

/** Whether `value` is a promise or anything else `await` would wait for. */
export const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof (value as { then?: unknown }).then === "function";

/**
 * What both dispatchers share: the checks made before the service runs (`begin` answers a
 * refusal, or the call to make) and the reading of what it threw (`fail` answers a refusal, or
 * throws a bug again).
 */
const prepareDispatch = <Api, Methods extends MethodName<Api>, Context>(
  caller: string,
  {
    methods,
    service,
    writes = [],
    readOnly = () => false,
    isRefusal = () => false,
    texts: overrides = {},
  }: ServiceDispatcherOptions<Api, Methods, Context>
): {
  begin: (
    method: unknown,
    args: unknown,
    context: Context | undefined
  ) => { refusal: ServiceReply } | { call: () => unknown };
  fail: (error: unknown) => ServiceReply;
} => {
  assertMethods(caller, methods);
  const texts = { ...DATA_TEXTS.service, ...overrides };
  const known: ReadonlySet<string> = new Set(methods);
  const writing: ReadonlySet<string> = new Set(writes);
  for (const method of writing)
    if (!known.has(method))
      throw new TypeError(
        `${caller}: writes names ${method}, which is not in methods`
      );
  const refuse = (code: string, message: string): ServiceReply => ({
    ok: false,
    error: { name: "ServiceError", code, message, fields: [], details: {} },
  });
  return {
    begin: (method, args, context) => {
      if (typeof method !== "string" || !known.has(method))
        return { refusal: refuse("UNKNOWN_METHOD", texts.unknownMethod) };
      if (!Array.isArray(args))
        return { refusal: refuse("INVALID_INPUT", texts.invalidInput) };
      if (writing.has(method) && readOnly())
        return { refusal: refuse("READ_ONLY", texts.readOnly) };
      return {
        call: () => {
          const target =
            typeof service === "function"
              ? (service as (context: Context) => Api)(context as Context)
              : service;
          const run = (
            target as Record<string, (...input: unknown[]) => unknown>
          )[method] as (...input: unknown[]) => unknown;
          return run.apply(target, args);
        },
      };
    },
    fail: (error) => {
      if (isServiceError(error))
        return { ok: false, error: toServiceFailure(error) };
      if (isRefusal(error)) return refuse("INVALID_INPUT", texts.invalidInput);
      throw error;
    },
  };
};

/**
 * The dispatcher half of a service bridge, for main's IPC handler: runs the named method with
 * the arguments and answers (a promise of) its value, or the refusal as plain data. Refusals
 * are `ServiceError`s (every package's error class, `DataError` included) and what `isRefusal`
 * accepts; a name outside `methods`, arguments that are not a list, and a write while
 * `readOnly()` are refused without calling the service. Any other error (a bug, a full disk the
 * data layer did not name) is thrown for the host to log. The data process answers at once:
 * its `ops` use `createSyncServiceDispatcher`.
 */
export const createServiceDispatcher = <
  Api,
  Methods extends MethodName<Api> = MethodName<Api>,
  Context = undefined,
>(
  options: ServiceDispatcherOptions<Api, Methods, Context>
): ServiceDispatcher<Context> => {
  const { begin, fail } = prepareDispatch("createServiceDispatcher", options);
  return async (method, args, context) => {
    const step = begin(method, args, context);
    if ("refusal" in step) return step.refusal;
    try {
      return { ok: true, value: await step.call() };
    } catch (error) {
      return fail(error);
    }
  };
};

/**
 * The dispatcher half of a service bridge for the data process's `ops`, which answer at once
 * (SQLite is synchronous and the data host posts what an op returns): the same checks and
 * refusals as `createServiceDispatcher`, but it answers the `ServiceReply` itself, never a
 * promise. A method that answers a promise is a bug: `TypeError` (its rejection is kept from
 * ending the process).
 */
export const createSyncServiceDispatcher = <
  Api,
  Methods extends MethodName<Api> = MethodName<Api>,
  Context = undefined,
>(
  options: ServiceDispatcherOptions<Api, Methods, Context>
): SyncServiceDispatcher<Context> => {
  const { begin, fail } = prepareDispatch(
    "createSyncServiceDispatcher",
    options
  );
  return (method, args, context) => {
    const step = begin(method, args, context);
    if ("refusal" in step) return step.refusal;
    let value: unknown;
    try {
      value = step.call();
    } catch (error) {
      return fail(error);
    }
    if (isThenable(value)) {
      value.then(undefined, () => undefined);
      throw new TypeError(
        `createSyncServiceDispatcher: ${String(method)} answered a promise; a data process service answers at once`
      );
    }
    return { ok: true, value };
  };
};

/**
 * A client and a dispatcher joined in one process, for tests, stories and a host without a
 * process boundary: every call goes through the dispatcher and a structured clone (as
 * Electron IPC copies it), so what works here works across IPC.
 */
export const createLocalClient = <
  Api,
  Methods extends MethodName<Api> = MethodName<Api>,
>(
  options: ServiceDispatcherOptions<Api, Methods, undefined> & {
    errors?: Readonly<Record<string, ErrorReviver>>;
  }
): ServiceClient<Api, Methods> => {
  const dispatch = createServiceDispatcher(options);
  return createServiceClient<Api, Methods>({
    methods: options.methods,
    errors: options.errors ?? {},
    invoke: async (method, args) =>
      structuredClone(await dispatch(method, structuredClone(args))),
  });
};
