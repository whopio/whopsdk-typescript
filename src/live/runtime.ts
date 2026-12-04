/**
 * Live reads: a read's answer now, then again each time it changes.
 *
 * A live read is a GET the API also answers as an event stream: the same request with
 * `Accept: text/event-stream` gets the read's whole answer now and again each time it changes. Its
 * client carries `watch` and `waitFor` beside the read. They take exactly the read's parameters,
 * with the read's request options widened by their own:
 *
 * ```ts
 * const request = { metric: "gmv_usd", account_id: "biz_...", from: "2026-11-01", to: "2026-11-30" };
 *
 * for await (const series of client.stats.timeSeries.watch(request)) {
 *     console.log(series.data.points);
 * }
 *
 * const series = await client.stats.timeSeries.waitFor(request, {
 *     until: (series) => series.data.points.length === 30,
 *     timeoutMs: 120_000,
 * });
 * ```
 *
 * The pipeline in whop-monorepo writes each one out with its read's parameters (sdks/typescript);
 * the functions here are what they call.
 *
 * `watch` returns a stream to iterate. Aborting the `abortSignal` it was given stops it at once, from
 * anywhere, as does calling `return()` on it: a loop over it ends without an error and its connection
 * closes. Leaving a `for await` loop early closes it too.
 *
 * Each connection sends the request the read itself builds: `watch` runs the generated read with a
 * stand-in for the client's `fetch` that sends the read's request asking for the event stream. The
 * read's request options therefore apply to every connection: its headers, query parameters, API
 * version and timeout, which bounds the wait for the response to start. Its `maxRetries` does not,
 * since each connection is sent once and `watch` reconnects itself.
 *
 * `watch` yields each answer as the read's own answer type, reconnects after a drop (each connection
 * starts with a fresh answer, so nothing is replayed), and ends when the stream closes for good:
 *
 * - `not_live` with no status or a 2xx status ends the iteration: the last answer stands and will not change.
 * - `not_live` with any other status, or `unreadable`, throws `StreamClosedError`.
 * - any other close reconnects.
 * - a stream that ends without a close is a drop: `onDisconnect` gets a `StreamEndedError`, then it reconnects.
 * - a connection that receives nothing for 45 seconds is a drop (`StreamIdleError`): the server sends a
 *   keep-alive comment every 15 seconds.
 * - a client error throws the error the read throws for it, as the server ends a read on one; 408, 429,
 *   a server error, a network error (a response's body failing partway included) or a timeout is a drop. A server certificate that fails
 *   verification throws, since every reconnect would fail it again.
 * - a `stream.snapshot` or `stream.closed` event whose data is not a JSON object throws a `WhopError` carrying
 *   the data as its `body`.
 * - a success that is not an event stream is the read's one answer: it is yielded, then the iteration ends.
 *
 * Each connection asks for changes as JSON Patch (`Prefer: stream-patch="application/json-patch+json"`).
 * A server that honors it sends the answer as a `stream.snapshot`, then each change as a `stream.patch`:
 * an RFC 6902 operations array that applies to the answer the event before it built, its SSE `id` one
 * past that event's. `watch` applies each one (src/live/patch.ts) and yields the whole patched answer, as
 * it yields a snapshot; a snapshot may still come at any time and replaces the answer. A server that does
 * not honor the preference sends snapshots alone. A patched answer shares what the patch did not change
 * with the answer before it, so neither may be changed in place. A patch whose id does not follow the
 * event before it, whose data is not JSON, or that cannot be applied is a drop (`StreamOutOfSyncError`):
 * `watch` reconnects for a fresh snapshot.
 *
 * Reconnects back off: the first waits a random 0 to 1 second (at most `maxBackoffMs`), each after it
 * 1 second doubling up to `maxBackoffMs`, plus up to 25% jitter. The count starts over only after a
 * connection that stayed open at least 30 seconds, not after an answer, since every connection opens
 * with one.
 */

import { getFetchFn } from "../core/fetcher/getFetchFn.js";
import { Headers } from "../core/fetcher/Headers.js";
import { toRawResponse } from "../core/fetcher/RawResponse.js";
import { fromJson } from "../core/json.js";
import { WhopError } from "../errors/WhopError.js";
import { applyPatch } from "./patch.js";

export const SNAPSHOT_EVENT = "stream.snapshot";
export const CLOSED_EVENT = "stream.closed";
export const PATCH_EVENT = "stream.patch";
/** The preference each connection sends: updates as JSON Patch where the server supports them. */
export const PATCH_PREFERENCE = 'stream-patch="application/json-patch+json"';
export const EVENT_STREAM = "text/event-stream";
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_WAIT_FOR_TIMEOUT_MS = 30_000;

/** The clocks the live reads keep. Tests stand in for them; nothing else should change them. */
export const timing: {
    idleTimeoutMs: number;
    steadyConnectionMs: number;
    now: () => number;
    random: () => number;
    pause: (ms: number, signal: AbortSignal) => Promise<void>;
} = {
    idleTimeoutMs: 45_000,
    steadyConnectionMs: 30_000,
    now: () => Date.now(),
    random: () => Math.random(),
    pause,
};

const RETRIED_CLIENT_ERRORS: ReadonlySet<number> = new Set([408, 429]);

// Node's codes for a server certificate that fails verification, which it fails again on every
// reconnect.
const CERTIFICATE_FAILURES: ReadonlySet<string> = new Set([
    "CERT_HAS_EXPIRED",
    "CERT_NOT_YET_VALID",
    "CERT_REVOKED",
    "CERT_UNTRUSTED",
    "CERT_REJECTED",
    "CERT_SIGNATURE_FAILURE",
    "CERT_CHAIN_TOO_LONG",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "UNABLE_TO_DECRYPT_CERT_SIGNATURE",
    "INVALID_CA",
    "INVALID_PURPOSE",
    "PATH_LENGTH_EXCEEDED",
    "HOSTNAME_MISMATCH",
    "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export interface WatchOptions {
    /** The longest wait between reconnects. Default 30 seconds. */
    maxBackoffMs?: number;
    /** Observes each drop before the reconnect that follows it. */
    onDisconnect?: (error: unknown) => void;
}

export interface WaitForOptions<A> extends WatchOptions {
    /** Accepts the answer `waitFor` resolves with. */
    until: (answer: A) => boolean;
    /** Rejects with `WaitForFailedError` on the first answer it accepts, checked before `until`. */
    failWhen?: (answer: A) => boolean;
    /** Rejects with `WaitForTimeoutError` once this passes. Default 30 seconds; `Infinity` waits indefinitely. */
    timeoutMs?: number;
}

/** The request options of a read that `watch` sets on each connection. */
export interface LiveRequestOptions {
    maxRetries?: number;
    abortSignal?: AbortSignal;
}

export type Fetch = typeof fetch;

/** Sends the read with `fetch` as its client's fetch. */
export type SendRead<A, R extends LiveRequestOptions> = (fetch: Fetch, requestOptions: R) => PromiseLike<A>;

/** The stream closed for good: `not_live` with the status the read now answers, or `unreadable`. */
export class StreamClosedError extends Error {
    readonly reason: string;
    readonly status: number | undefined;

    constructor(reason: string, status?: number) {
        super(status === undefined ? `The stream closed: ${reason}` : `The stream closed: ${reason} (${status})`);
        this.name = "StreamClosedError";
        this.reason = reason;
        this.status = status;
    }
}

/** What `onDisconnect` gets when a stream ends without a `stream.closed` event; `watch` reconnects. */
export class StreamEndedError extends Error {
    constructor() {
        super("The stream ended without a stream.closed event");
        this.name = "StreamEndedError";
    }
}

/** What `onDisconnect` gets when a connection received nothing for 45 seconds; `watch` reconnects. */
export class StreamIdleError extends Error {
    readonly idleMs: number;

    constructor(idleMs: number) {
        super(`The stream received nothing for ${idleMs}ms`);
        this.name = "StreamIdleError";
        this.idleMs = idleMs;
    }
}

/** What `onDisconnect` gets when a `stream.patch` event does not follow the event before it or cannot be
 *  applied to its answer; `watch` reconnects for a fresh snapshot. */
export class StreamOutOfSyncError extends Error {
    readonly error: unknown;

    constructor(message: string, error?: unknown) {
        super(message);
        this.name = "StreamOutOfSyncError";
        this.error = error;
    }
}

export class WaitForTimeoutError extends Error {
    readonly timeoutMs: number;

    constructor(timeoutMs: number) {
        super(`No answer matched within ${timeoutMs}ms`);
        this.name = "WaitForTimeoutError";
        this.timeoutMs = timeoutMs;
    }
}

export class WaitForFailedError<A = unknown> extends Error {
    readonly answer: A;

    constructor(answer: A) {
        super("An answer matched failWhen");
        this.name = "WaitForFailedError";
        this.answer = answer;
    }
}

/** What `waitFor` rejects with when its `abortSignal` aborts first. */
export class WaitForAbortedError extends Error {
    readonly reason: unknown;

    constructor(reason: unknown) {
        super("waitFor was aborted");
        this.name = "AbortError";
        this.reason = reason;
    }
}

/**
 * The wait before reconnect `attempt`: a random 0 to 1 second (at most `maxBackoffMs`) for attempt 0,
 * then 1 second doubling up to `maxBackoffMs`, plus up to 25%.
 */
export function backoffMs(
    attempt: number,
    maxBackoffMs: number = DEFAULT_MAX_BACKOFF_MS,
    random: () => number = timing.random,
): number {
    const fraction = random();
    if (attempt <= 0) return Math.min(maxBackoffMs, 1_000) * fraction;
    const base = Math.min(maxBackoffMs, 1_000 * 2 ** (attempt - 1));
    return base + base * 0.25 * fraction;
}

/** The answers `send` reads now and each time they change, until the stream closes for good or is stopped. */
export class LiveStream<A> implements AsyncIterator<A, void, undefined>, AsyncIterable<A> {
    readonly #stop: AbortController;
    readonly #answers: AsyncGenerator<A, void, undefined>;

    constructor(stop: AbortController, answers: AsyncGenerator<A, void, undefined>) {
        this.#stop = stop;
        this.#answers = answers;
    }

    next(): Promise<IteratorResult<A, void>> {
        return this.#answers.next();
    }

    /** Stops the stream at once, from anywhere: a pending `next()` resolves done and the connection closes. */
    return(): Promise<IteratorResult<A, void>> {
        this.#stop.abort();
        return this.#answers.return(undefined);
    }

    [Symbol.asyncIterator](): LiveStream<A> {
        return this;
    }
}

/** `send`'s answer now and each time it changes; see the module's documentation. */
export function watch<A, R extends LiveRequestOptions>(
    send: SendRead<A, R>,
    fetch: Fetch | undefined,
    options: (R & WatchOptions) | undefined,
): LiveStream<A> {
    const {
        maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
        onDisconnect,
        ...requestOptions
    } = options ?? ({} as R & WatchOptions);
    const stop = new AbortController();
    return new LiveStream(
        stop,
        answers(send, fetch, requestOptions as unknown as R, { maxBackoffMs, onDisconnect }, stop),
    );
}

/** The first of `send`'s answers that `until` accepts, the current one included; see the module's documentation. */
export async function waitFor<A, R extends LiveRequestOptions>(
    send: SendRead<A, R>,
    fetch: Fetch | undefined,
    options: R & WaitForOptions<A>,
): Promise<A> {
    const { until, failWhen, timeoutMs = DEFAULT_WAIT_FOR_TIMEOUT_MS, ...watchOptions } = options;
    const caller = options.abortSignal;
    const stream = watch(send, fetch, watchOptions as unknown as R & WatchOptions);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        if (Number.isFinite(timeoutMs)) timer = setTimeout(() => reject(new WaitForTimeoutError(timeoutMs)), timeoutMs);
    });
    const matched = (async (): Promise<A> => {
        for await (const answer of stream) {
            if (failWhen?.(answer)) throw new WaitForFailedError(answer);
            if (until(answer)) return answer;
        }
        if (caller?.aborted) throw new WaitForAbortedError(caller.reason);
        throw new StreamClosedError("not_live");
    })();
    try {
        return await Promise.race([matched, timeout]);
    } finally {
        clearTimeout(timer);
        await stream.return();
        await matched.catch(() => undefined);
    }
}

async function* answers<A, R extends LiveRequestOptions>(
    send: SendRead<A, R>,
    fetch: Fetch | undefined,
    requestOptions: R,
    { maxBackoffMs, onDisconnect }: { maxBackoffMs: number; onDisconnect: WatchOptions["onDisconnect"] },
    stop: AbortController,
): AsyncGenerator<A, void, undefined> {
    const stopped = stop.signal;
    const unlinkCaller = linkAbort(requestOptions.abortSignal, stop);
    try {
        let attempt = 0;
        while (!stopped.aborted) {
            const connection = new AbortController();
            const unlinkConnection = linkAbort(stopped, connection);
            const idle = idleWatchdog(connection);
            let openedAt: number | undefined;
            const answered: { final?: Response } = {};
            try {
                // Armed before the connection answers too: a read's error body can stall as a stream can.
                idle.heard();
                const opened = await untilAborted(
                    connect(send, fetch, requestOptions, connection.signal, (response) => {
                        answered.final = response;
                    }),
                    connection.signal,
                );
                openedAt = timing.now();
                if (opened.kind === "answer") {
                    yield opened.answer;
                    return;
                }
                idle.heard();
                // The answer the connection's events built so far, and the id of the event that built it.
                let current: { answer: unknown; id: string | undefined } | undefined;
                for await (const event of events(opened.response, opened.body, connection.signal, idle.heard)) {
                    if (event.kind === "closed") {
                        if (endsQuietly(event)) return;
                        break;
                    }
                    current = { answer: event.kind === "patch" ? patched(current, event) : event.answer, id: event.id };
                    idle.pause();
                    yield current.answer as A;
                    idle.resume();
                }
            } catch (error) {
                if (stopped.aborted) return;
                if (answered.final !== undefined) throw await readsError(send, requestOptions, answered.final, error);
                const drop = idle.expired ? new StreamIdleError(timing.idleTimeoutMs) : dropOf(error);
                if (drop === undefined) throw error;
                onDisconnect?.(drop);
            } finally {
                idle.pause();
                unlinkConnection();
                connection.abort();
            }
            if (openedAt !== undefined && timing.now() - openedAt >= timing.steadyConnectionMs) attempt = 0;
            await timing.pause(backoffMs(attempt, maxBackoffMs), stopped);
            attempt += 1;
        }
    } finally {
        unlinkCaller();
    }
}

type Opened<A> =
    | { kind: "answer"; answer: A }
    | { kind: "stream"; response: Response; body: ReadableStream<Uint8Array> };

class Dropped extends Error {
    readonly error: unknown;

    constructor(error: unknown) {
        super("The connection dropped");
        this.error = error;
    }
}

// Runs the read with a stand-in for its client's fetch. The stand-in sends the request the read
// built, asking for the event stream instead; it keeps an event stream for `watch` and hands the
// read a stand-in answer, and hands any other response to the read itself, so the read's typed
// answer and typed errors are the read's own.
async function connect<A, R extends LiveRequestOptions>(
    send: SendRead<A, R>,
    fetch: Fetch | undefined,
    requestOptions: R,
    signal: AbortSignal,
    onFinal: (response: Response) => void,
): Promise<Opened<A>> {
    const sendFetch = fetch ?? (await getFetchFn());
    let stream: Response | undefined;
    let dropped = false;
    const standIn: Fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("Accept", EVENT_STREAM);
        const prefer = headers.get("Prefer");
        headers.set("Prefer", prefer ? `${prefer}, ${PATCH_PREFERENCE}` : PATCH_PREFERENCE);
        let response: Response;
        try {
            response = await sendFetch(input, { ...init, headers });
        } catch (error) {
            dropped = !isCertificateFailure(error);
            throw error;
        }
        // The read reads any other response's body itself, and a body can fail partway as a stream can:
        // that is a drop unless the status is final.
        if (!response.ok) {
            if (isFinal(response.status)) onFinal(response);
            else dropped = true;
            return response;
        }
        if (!isEventStream(response)) {
            dropped = true;
            return response;
        }
        stream = response;
        return new Response(null, { status: 204 });
    };
    let answer: A;
    try {
        answer = await send(standIn, { ...requestOptions, maxRetries: 0, abortSignal: signal });
    } catch (error) {
        cancel(stream);
        if (dropped) throw new Dropped(error);
        throw error;
    }
    if (stream === undefined) return { kind: "answer", answer };
    if (stream.body === null) throw new StreamEndedError();
    // Stopped while the read was answering: nothing will read this stream.
    if (signal.aborted) {
        cancel(stream);
        throw new Dropped(signal.reason);
    }
    return { kind: "stream", response: stream, body: stream.body };
}

function cancel(response: Response | undefined): void {
    response?.body?.cancel().catch(() => undefined);
}

function isCertificateFailure(error: unknown): boolean {
    for (let cause = error; typeof cause === "object" && cause !== null; cause = (cause as { cause?: unknown }).cause) {
        const code = (cause as { code?: unknown }).code;
        if (typeof code === "string" && CERTIFICATE_FAILURES.has(code)) return true;
    }
    return false;
}

function isEventStream(response: Response): boolean {
    return response.headers.get("content-type")?.toLowerCase().includes(EVENT_STREAM) ?? false;
}

// A drop to reconnect after, as `onDisconnect` sees it, or undefined for an error that ends the stream.
function dropOf(error: unknown): unknown {
    if (error instanceof Dropped) return error.error;
    if (error instanceof StreamEndedError) return error;
    if (error instanceof StreamOutOfSyncError) return error;
    if (error instanceof WhopError) {
        const status = error.statusCode;
        if (status === undefined || (status >= 200 && status < 300)) return undefined;
        return isFinal(status) ? undefined : error;
    }
    return undefined;
}

// A client error a reconnect would get again, which fails the read.
function isFinal(status: number): boolean {
    return status >= 400 && status < 500 && !RETRIED_CLIENT_ERRORS.has(status);
}

// The read's own error for a final status, whether or not its body finished: when the body dropped or
// went quiet partway, the read is handed the status alone, where a drop would reconnect and get it again.
async function readsError<A, R extends LiveRequestOptions>(
    send: SendRead<A, R>,
    requestOptions: R,
    final: Response,
    error: unknown,
): Promise<unknown> {
    if (error instanceof WhopError && error.statusCode === final.status) return error;
    const headers = new Headers(final.headers);
    for (const framing of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(framing);
    const statusAlone: Fetch = async () =>
        new Response(null, { status: final.status, statusText: final.statusText, headers });
    try {
        await send(statusAlone, { ...requestOptions, maxRetries: 0 });
    } catch (readsOwn) {
        return readsOwn;
    }
    return error;
}

type Closed = { kind: "closed"; reason: string; status: number | undefined };
type Patch = { kind: "patch"; operations: unknown; id: string | undefined };
type Event = { kind: "snapshot"; answer: unknown; id: string | undefined } | Patch | Closed;

// The answer `patch` makes of the one before it, which its id must follow by one.
function patched(current: { answer: unknown; id: string | undefined } | undefined, patch: Patch): unknown {
    if (current === undefined) throw new StreamOutOfSyncError("The stream sent a stream.patch before any answer");
    if (!follows(patch.id, current.id)) {
        throw new StreamOutOfSyncError(
            `The stream sent a stream.patch with id ${patch.id ?? "(none)"} after the event with id ${current.id ?? "(none)"}`,
        );
    }
    try {
        return applyPatch(current.answer, patch.operations);
    } catch (error) {
        throw new StreamOutOfSyncError("The stream sent a stream.patch that does not apply to its answer", error);
    }
}

function follows(id: string | undefined, previous: string | undefined): boolean {
    if (id === undefined || previous === undefined || !/^[0-9]+$/.test(id) || !/^[0-9]+$/.test(previous)) return false;
    return Number.isSafeInteger(Number(id)) && Number(id) === Number(previous) + 1;
}

function endsQuietly(closed: Closed): boolean {
    const { reason, status } = closed;
    if (reason === "not_live" && (status === undefined || (status >= 200 && status < 300))) return true;
    if (reason === "not_live" || reason === "unreadable") throw new StreamClosedError(reason, status);
    return false;
}

async function* events(
    response: Response,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    heard: () => void,
): AsyncGenerator<Event, void, undefined> {
    let name = "";
    let data: string[] = [];
    // The SSE last event id: an event without an id field keeps the one before it.
    let id: string | undefined;
    for await (const line of lines(body, signal, heard)) {
        if (line === "") {
            const event = data.length === 0 ? undefined : eventOf(name || "message", data.join("\n"), response, id);
            name = "";
            data = [];
            if (event !== undefined) yield event;
            continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(line[colon + 1] === " " ? colon + 2 : colon + 1);
        if (field === "event") name = value;
        else if (field === "data") data.push(value);
        else if (field === "id" && !value.includes("\0")) id = value;
    }
    throw new StreamEndedError();
}

function eventOf(name: string, data: string, response: Response, id: string | undefined): Event | undefined {
    if (name === CLOSED_EVENT) {
        const { reason, status } = objectOf(name, data, response);
        return {
            kind: "closed",
            reason: typeof reason === "string" ? reason : "unknown",
            status: typeof status === "number" ? status : undefined,
        };
    }
    if (name === PATCH_EVENT) {
        try {
            return { kind: "patch", operations: fromJson(data), id };
        } catch (error) {
            throw new StreamOutOfSyncError("The stream sent a stream.patch whose data is not JSON", error);
        }
    }
    if (name !== SNAPSHOT_EVENT) return undefined;
    const { event: _event, ...answer } = objectOf(name, data, response);
    return { kind: "snapshot", answer, id };
}

// An event's data, a JSON object, or the error the read throws for an answer it cannot parse.
function objectOf(name: string, data: string, response: Response): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = fromJson(data);
    } catch (error) {
        throw new WhopError({
            message: `The stream sent a ${name} event whose data is not JSON`,
            statusCode: response.status,
            body: data,
            rawResponse: toRawResponse(response),
            cause: error,
        });
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
    }
    throw new WhopError({
        message: `The stream sent a ${name} event whose data is not a JSON object`,
        statusCode: response.status,
        body: parsed,
        rawResponse: toRawResponse(response),
    });
}

async function* lines(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    heard: () => void,
): AsyncGenerator<string, void, undefined> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        while (true) {
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try {
                chunk = await untilAborted(reader.read(), signal);
            } catch (error) {
                throw error instanceof Dropped ? error : new Dropped(error);
            }
            if (chunk.done) {
                if (buffer.endsWith("\r")) yield buffer.slice(0, -1);
                return;
            }
            heard();
            buffer += decoder.decode(chunk.value, { stream: true });
            let end = lineEnd(buffer);
            while (end !== undefined) {
                yield buffer.slice(0, end.index);
                buffer = buffer.slice(end.index + end.length);
                end = lineEnd(buffer);
            }
        }
    } finally {
        reader.cancel().catch(() => undefined);
    }
}

// The first line ending in `buffer`: CRLF, LF or CR. A CR at the very end may begin a CRLF, so it
// waits for the next chunk, or for the body's end, which makes it a line ending of its own.
function lineEnd(buffer: string): { index: number; length: number } | undefined {
    const index = buffer.search(/[\r\n]/);
    if (index === -1) return undefined;
    if (buffer[index] === "\n") return { index, length: 1 };
    if (index === buffer.length - 1) return undefined;
    return { index, length: buffer[index + 1] === "\n" ? 2 : 1 };
}

// Drops the connection once `timing.idleTimeoutMs` passes without a `heard`, except while paused: a
// consumer still handling an answer reads no bytes.
function idleWatchdog(connection: AbortController) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paused = false;
    const watchdog = {
        expired: false,
        heard: (): void => {
            if (paused || connection.signal.aborted) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                watchdog.expired = true;
                connection.abort();
            }, timing.idleTimeoutMs);
        },
        pause: (): void => {
            paused = true;
            clearTimeout(timer);
        },
        resume: (): void => {
            paused = false;
            watchdog.heard();
        },
    };
    return watchdog;
}

function linkAbort(from: AbortSignal | undefined, to: AbortController): () => void {
    if (from === undefined) return () => undefined;
    const abort = (): void => to.abort();
    if (from.aborted) {
        abort();
        return () => undefined;
    }
    from.addEventListener("abort", abort, { once: true });
    return () => from.removeEventListener("abort", abort);
}

// A fetch implementation may ignore the signal; racing it keeps a wait from outliving its abort.
function untilAborted<T>(pending: PromiseLike<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const onAbort = (): void => reject(new Dropped(signal.reason));
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        pending.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}
