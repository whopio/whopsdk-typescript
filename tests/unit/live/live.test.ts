import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Whop from "../../../src/api/index.js";
import { WhopError } from "../../../src/errors/index.js";
import {
    StreamClosedError,
    StreamEndedError,
    StreamIdleError,
    StreamOutOfSyncError,
    WaitForAbortedError,
    WaitForFailedError,
    WaitForTimeoutError,
    WhopClient,
} from "../../../src/index.js";
import { PatchError } from "../../../src/live/patch.js";
import { backoffMs, PATCH_PREFERENCE, timing } from "../../../src/live/runtime.js";

const API_VERSION = "2026-01-01";
const BASE_URL = "https://api.example.test/api/v1";
const REQUEST = { metric: "gmv", from: "2026-11-01", to: "2026-11-30" };
const FAST = { maxBackoffMs: 1 };

type Answer = Whop.stats.timeSeries.RetrieveTimeSeriesResponse;

function answer(timestamp: number): Answer {
    return { data: { points: [{ timestamp, value: 1.5 }] } };
}

function snapshot(timestamp: number): string {
    return `id: ${timestamp}\nevent: stream.snapshot\ndata: ${JSON.stringify({ ...answer(timestamp), event: "stream.snapshot" })}\n\n`;
}

function patch(id: number, operations: unknown[]): string {
    return `id: ${id}\nevent: stream.patch\ndata: ${JSON.stringify(operations)}\n\n`;
}

function closed(reason: string, status: number | null = null): string {
    return `event: stream.closed\ndata: ${JSON.stringify({ reason, status })}\n\n`;
}

const KEEP_ALIVE = ": keep-alive\n\n";

type Reply = (init: RequestInit) => Response | Promise<Response>;

/** An event stream of `frames`, then its end: closed, an error, or held open until its request aborts. */
function events(frames: string[], end: "close" | "hold" | Error = "close"): Reply {
    return (init) =>
        new Response(
            new ReadableStream<Uint8Array>({
                start(controller) {
                    for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
                    if (end === "close") controller.close();
                    else if (end instanceof Error) controller.error(end);
                    else init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
                },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
}

/** `events`, answered as a server that honors the patch preference answers. */
function negotiated(frames: string[], end: "close" | "hold" | Error = "close"): Reply {
    return async (init) => {
        const response = await events(frames, end)(init);
        response.headers.set("preference-applied", PATCH_PREFERENCE);
        response.headers.set("vary", "Prefer");
        return response;
    };
}

function status(code: number): Reply {
    return () =>
        new Response(JSON.stringify({ error: { message: `HTTP ${code}` } }), {
            status: code,
            headers: { "content-type": "application/json" },
        });
}

/** A response with `code` whose body sends `start` and then fails, as a connection reset partway does. */
function bodyDrops(code: number, start: string): Reply {
    return () =>
        new Response(
            new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode(start));
                    controller.error(new TypeError("terminated"));
                },
            }),
            { status: code, headers: { "content-type": "application/json" } },
        );
}

function unreachable(): Reply {
    return () => Promise.reject(new TypeError("fetch failed"));
}

/** What Node's fetch rejects with when the server's certificate fails verification. */
function untrusted(code: string): Reply {
    return () =>
        Promise.reject(
            Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) }),
        );
}

function causes(error: unknown): unknown[] {
    const chain: unknown[] = [];
    for (let cause = error; cause instanceof Error; cause = (cause as { cause?: unknown }).cause) chain.push(cause);
    return chain;
}

interface Sent {
    url: string;
    method: string | undefined;
    headers: Headers;
    signal: AbortSignal | undefined;
}

/** Answers each connection with the next scripted reply, then with one that waits until aborted. */
class Server {
    readonly requests: Sent[] = [];
    readonly #replies: Reply[];

    constructor(...replies: Reply[]) {
        this.#replies = replies;
    }

    readonly fetch: typeof fetch = async (input, init = {}) => {
        this.requests.push({
            url: String(input),
            method: init.method,
            headers: new Headers(init.headers),
            signal: init.signal ?? undefined,
        });
        const reply = this.#replies[this.requests.length - 1] ?? events([], "hold");
        return reply(init);
    };

    client(): WhopClient {
        return new WhopClient({ token: "sk_test", apiVersionDate: API_VERSION, baseUrl: BASE_URL, fetch: this.fetch });
    }
}

async function collect<T>(stream: AsyncIterable<T>, limit = Number.POSITIVE_INFINITY): Promise<T[]> {
    const values: T[] = [];
    for await (const value of stream) {
        values.push(value);
        if (values.length >= limit) break;
    }
    return values;
}

const original = { ...timing };

beforeEach(() => {
    timing.random = () => 0;
});

afterEach(() => {
    Object.assign(timing, original);
});

describe("watch", () => {
    it("yields each snapshot as the read's answer, without its event name", async () => {
        const server = new Server(events([snapshot(1), KEEP_ALIVE, snapshot(2), closed("not_live", 200)]));

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST))).toEqual([answer(1), answer(2)]);
    });

    it("sends the read's request, asking for the event stream", async () => {
        const server = new Server(status(404), events([closed("not_live")]));
        const client = server.client();

        await expect(client.stats.timeSeries.retrieve(REQUEST)).rejects.toBeInstanceOf(Whop.NotFoundError);
        await collect(client.stats.timeSeries.watch(REQUEST));

        const [read, watched] = server.requests;
        expect([watched.method, watched.url]).toEqual([read.method, read.url]);
        expect(new URL(watched.url).searchParams.get("from")).toBe("2026-11-01");
        expect(watched.headers.get("accept")).toBe("text/event-stream");
        expect(watched.headers.get("prefer")).toBe('stream-patch="application/json-patch+json"');
        expect(read.headers.get("prefer")).toBeNull();
        watched.headers.delete("accept");
        watched.headers.delete("prefer");
        read.headers.delete("accept");
        expect([...watched.headers]).toEqual([...read.headers]);
        expect(watched.headers.get("authorization")).toBe("Bearer sk_test");
        expect(watched.headers.get("api-version-date")).toBe(API_VERSION);
    });

    it("sends the read's request options on every connection, but not its retries", async () => {
        const server = new Server(status(503), events([snapshot(1), closed("not_live")]));
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, {
                headers: { "X-Trace": "abc" },
                queryParams: { trace: "1" },
                apiVersionDate: "2026-02-02",
                maxRetries: 5,
                onDisconnect: (error) => drops.push(error),
                ...FAST,
            }),
        );

        expect(answers).toEqual([answer(1)]);
        expect(server.requests).toHaveLength(2);
        for (const request of server.requests) {
            expect(request.headers.get("x-trace")).toBe("abc");
            expect(request.headers.get("api-version-date")).toBe("2026-02-02");
            expect(new URL(request.url).searchParams.get("trace")).toBe("1");
        }
        expect(drops).toHaveLength(1);
        expect((drops[0] as WhopError).statusCode).toBe(503);
    });

    it("reconnects after a reconnect close without reporting a drop", async () => {
        const server = new Server(
            events([snapshot(1), closed("reconnect")]),
            events([snapshot(2), closed("not_live")]),
        );
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers).toEqual([answer(1), answer(2)]);
        expect(drops).toEqual([]);
    });

    it("reads a CR that ends the body as the end of its last line", async () => {
        const close = `event: stream.closed\rdata: ${JSON.stringify({ reason: "not_live", status: null })}\r\r`;
        const server = new Server(events([snapshot(1), close]));
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers).toEqual([answer(1)]);
        expect(drops).toEqual([]);
        expect(server.requests).toHaveLength(1);
    });

    it("counts a stream that ends without a close as a drop", async () => {
        const server = new Server(events([snapshot(1)]), events([snapshot(2), closed("not_live")]));
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers).toEqual([answer(1), answer(2)]);
        expect(drops).toHaveLength(1);
        expect(drops[0]).toBeInstanceOf(StreamEndedError);
    });

    it.each([
        ["a network error", unreachable()],
        ["a connection that drops mid-stream", events([snapshot(1)], new TypeError("terminated"))],
        ["408", status(408)],
        ["429", status(429)],
        ["500", status(500)],
        ["503", status(503)],
        ["a 503 whose body drops partway", bodyDrops(503, '{"error":')],
        ["a 429 whose body drops partway", bodyDrops(429, '{"error":')],
        [
            "a 502 whose JSON body is a proxy's page",
            () =>
                new Response("<html>Bad gateway</html>", {
                    status: 502,
                    headers: { "content-type": "application/json" },
                }),
        ],
        ["a plain answer whose body drops partway", bodyDrops(200, '{"data":')],
    ])("reconnects after %s", async (_name, reply) => {
        const server = new Server(reply, events([snapshot(2), closed("not_live")]));
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers.at(-1)).toEqual(answer(2));
        expect(drops).toHaveLength(1);
    });

    it("drops a connection that receives nothing for the idle timeout, and reconnects", async () => {
        timing.idleTimeoutMs = 50;
        const server = new Server(events([snapshot(1)], "hold"), events([snapshot(2), closed("not_live")]));
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers).toEqual([answer(1), answer(2)]);
        expect(drops).toHaveLength(1);
        expect(drops[0]).toBeInstanceOf(StreamIdleError);
        expect(server.requests[0].signal?.aborted).toBe(true);
    });

    it("backs off until a connection stays open 30 seconds, answers or not", async () => {
        let now = 0;
        const waits: number[] = [];
        timing.now = () => now;
        timing.random = () => 0.5;
        timing.pause = async (ms) => {
            waits.push(ms);
        };
        const server = new Server(
            status(503),
            status(503),
            events([snapshot(31), closed("reconnect")]),
            status(503),
            events([snapshot(10), closed("reconnect")]),
            events([closed("not_live")]),
        );

        for await (const each of server.client().stats.timeSeries.watch(REQUEST)) {
            now += each.data.points[0].timestamp * 1_000;
        }

        expect(waits).toEqual([backoffMs(0), backoffMs(1), backoffMs(0), backoffMs(1), backoffMs(2)]);
        expect(waits).toEqual([500, 1_125, 500, 1_125, 2_250]);
    });

    it("waits up to a second for the first reconnect, then doubles to its cap, plus up to a quarter", () => {
        expect(backoffMs(0, 30_000, () => 0.99)).toBeCloseTo(990);
        expect(backoffMs(0, 400, () => 1)).toBe(400);
        expect(backoffMs(1, 30_000, () => 0)).toBe(1_000);
        expect(backoffMs(3, 30_000, () => 1)).toBe(5_000);
        expect(backoffMs(10, 30_000, () => 0)).toBe(30_000);
        expect(backoffMs(10, 30_000, () => 1)).toBe(37_500);
    });

    it.each([
        ["no status", null],
        ["a 2xx status", 200],
    ])("ends quietly when the read stops being live with %s", async (_name, code) => {
        const server = new Server(events([snapshot(1), closed("not_live", code)]));

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST))).toEqual([answer(1)]);
    });

    it.each([
        ["unreadable", null],
        ["unreadable", 200],
        ["not_live", 404],
        ["not_live", 403],
    ])("throws when the stream closes for good: %s %s", async (reason, code) => {
        const server = new Server(events([snapshot(1), closed(reason, code)]));

        const error = await collect(server.client().stats.timeSeries.watch(REQUEST)).catch((caught) => caught);

        expect(error).toBeInstanceOf(StreamClosedError);
        expect([error.reason, error.status]).toEqual([reason, code ?? undefined]);
    });

    it.each([
        "CERT_HAS_EXPIRED",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "ERR_TLS_CERT_ALTNAME_INVALID",
    ])("throws when the server's certificate fails verification (%s), which a reconnect would fail again", async (code) => {
        const watched = new Server(untrusted(code), events([snapshot(1), closed("not_live")]));
        const waited = new Server(untrusted(code), events([snapshot(1), closed("not_live")]));

        const fromWatch = await collect(watched.client().stats.timeSeries.watch(REQUEST, FAST)).catch(
            (caught) => caught,
        );
        const fromWaitFor = await waited
            .client()
            .stats.timeSeries.waitFor(REQUEST, { until: () => true, ...FAST })
            .catch((caught) => caught);

        for (const [error, server] of [
            [fromWatch, watched],
            [fromWaitFor, waited],
        ] as const) {
            expect(error).toBeInstanceOf(WhopError);
            expect(causes(error).map((cause) => (cause as { code?: string }).code)).toContain(code);
            expect(server.requests).toHaveLength(1);
        }
    });

    it.each([
        ["not JSON", "{not json"],
        ["not an object", "[1, 2]"],
    ])("throws the read's error for an answer it cannot parse when a snapshot is %s", async (_name, data) => {
        const server = new Server(events([snapshot(1), `event: stream.snapshot\ndata: ${data}\n\n`]));
        const answers: Answer[] = [];

        const error = await (async () => {
            for await (const each of server.client().stats.timeSeries.watch(REQUEST, FAST)) answers.push(each);
        })().catch((caught) => caught);

        expect(answers).toEqual([answer(1)]);
        expect(error).toBeInstanceOf(WhopError);
        expect(error.statusCode).toBe(200);
        expect(server.requests).toHaveLength(1);
    });

    it("reads an event stream whatever the case of its media type", async () => {
        const server = new Server(
            () =>
                new Response(snapshot(1) + closed("not_live", 200), {
                    status: 200,
                    headers: { "content-type": "Text/Event-Stream; charset=utf-8" },
                }),
        );

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST))).toEqual([answer(1)]);
    });

    it("cancels an event stream that answers only after the loop stopped", async () => {
        let cancelled = false;
        let respond!: () => void;
        const answered = new Promise<void>((resolve) => {
            respond = resolve;
        });
        const server = new Server(async () => {
            await answered;
            return new Response(
                new ReadableStream<Uint8Array>({
                    cancel() {
                        cancelled = true;
                    },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
            );
        });
        const stream = server.client().stats.timeSeries.watch(REQUEST);
        const pending = stream.next();
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));

        await stream.return();
        respond();

        expect(await pending).toEqual({ done: true, value: undefined });
        await vi.waitFor(() => expect(cancelled).toBe(true));
    });

    it("yields a plain answer once, then ends", async () => {
        const server = new Server(() => Response.json(answer(7)));

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST))).toEqual([answer(7)]);
        expect(server.requests).toHaveLength(1);
    });

    it.each([
        [400, Whop.BadRequestError],
        [401, Whop.UnauthorizedError],
        [403, Whop.ForbiddenError],
        [404, Whop.NotFoundError],
        [422, WhopError],
    ])("throws the read's own error for %s, which a reconnect would get again", async (code, type) => {
        const server = new Server(status(code));

        const error = await collect(server.client().stats.timeSeries.watch(REQUEST)).catch((caught) => caught);

        expect(error).toBeInstanceOf(type);
        expect(error.statusCode).toBe(code);
        expect(server.requests).toHaveLength(1);
    });

    it("throws the read's own error for a client error whose body never finishes, without reconnecting", async () => {
        timing.idleTimeoutMs = 50;
        const stalled: Reply = (init) =>
            new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('{"error":'));
                        init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
                    },
                }),
                { status: 401, headers: { "content-type": "application/json" } },
            );
        const server = new Server(stalled, events([snapshot(2), closed("not_live")]));
        const drops: unknown[] = [];

        const error = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        ).catch((caught) => caught);

        expect(error).toBeInstanceOf(Whop.UnauthorizedError);
        expect(error.statusCode).toBe(401);
        expect(server.requests).toHaveLength(1);
        expect(drops).toHaveLength(0);
    });

    it("closes the connection when a loop leaves early", async () => {
        const server = new Server(events([snapshot(1)], "hold"));

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST), 1)).toEqual([answer(1)]);
        expect(server.requests[0].signal?.aborted).toBe(true);
    });

    it("stops a loop waiting between events when its abortSignal aborts", async () => {
        const server = new Server(events([snapshot(1)], "hold"));
        const stop = new AbortController();
        const answers: Answer[] = [];

        for await (const each of server.client().stats.timeSeries.watch(REQUEST, { abortSignal: stop.signal })) {
            answers.push(each);
            setTimeout(() => stop.abort(), 20);
        }

        expect(answers).toEqual([answer(1)]);
        expect(server.requests).toHaveLength(1);
        expect(server.requests[0].signal?.aborted).toBe(true);
    });

    it("stops a pending next when return() is called from elsewhere", async () => {
        const server = new Server(events([snapshot(1)], "hold"));
        const stream = server.client().stats.timeSeries.watch(REQUEST);

        expect(await stream.next()).toEqual({ done: false, value: answer(1) });
        const pending = stream.next();
        await stream.return();

        expect(await pending).toEqual({ done: true, value: undefined });
        expect(server.requests[0].signal?.aborted).toBe(true);
    });

    it("sends nothing when its abortSignal aborted first", async () => {
        const server = new Server();
        const stop = new AbortController();
        stop.abort();

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST, { abortSignal: stop.signal }))).toEqual(
            [],
        );
        expect(server.requests).toHaveLength(0);
    });
});

describe("watch, with JSON Patch updates", () => {
    const valued = (timestamp: number, value: number): Answer => ({ data: { points: [{ timestamp, value }] } });

    it("asks every connection for patches and keeps any preference the read sends", async () => {
        const server = new Server(
            events([snapshot(1), closed("reconnect")]),
            events([snapshot(2), closed("not_live")]),
        );

        await collect(
            server.client().stats.timeSeries.watch(REQUEST, { headers: { Prefer: "respond-async" }, ...FAST }),
        );

        expect(server.requests.map((request) => request.headers.get("prefer"))).toEqual([
            `respond-async, ${PATCH_PREFERENCE}`,
            `respond-async, ${PATCH_PREFERENCE}`,
        ]);
    });

    it("yields each patch's whole answer, as a snapshot would, and leaves the answers before it as they were", async () => {
        const server = new Server(
            negotiated([
                snapshot(1),
                patch(2, [{ op: "replace", path: "/data/points/0/value", value: 2.5 }]),
                KEEP_ALIVE,
                patch(3, [{ op: "add", path: "/data/points/-", value: { timestamp: 3, value: 4 } }]),
                closed("not_live", 200),
            ]),
        );

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST))).toEqual([
            answer(1),
            valued(1, 2.5),
            {
                data: {
                    points: [
                        { timestamp: 1, value: 2.5 },
                        { timestamp: 3, value: 4 },
                    ],
                },
            },
        ]);
    });

    it("shares what a patch did not change with the answer before it", async () => {
        const server = new Server(
            negotiated([
                snapshot(1),
                patch(2, [{ op: "add", path: "/data/points/-", value: { timestamp: 2, value: 1 } }]),
                closed("not_live", 200),
            ]),
        );

        const [before, after] = await collect(server.client().stats.timeSeries.watch(REQUEST));

        expect(after).not.toBe(before);
        expect(after.data.points).not.toBe(before.data.points);
        expect(after.data.points[0]).toBe(before.data.points[0]);
    });

    it("applies every operation: add, remove, replace, move, copy and test", async () => {
        const server = new Server(
            negotiated([
                snapshot(1),
                patch(2, [
                    { op: "test", path: "/data/points/0/timestamp", value: 1 },
                    { op: "copy", from: "/data/points/0", path: "/data/points/-" },
                    { op: "replace", path: "/data/points/1/timestamp", value: 2 },
                    { op: "add", path: "/data/total", value: 3 },
                    { op: "move", from: "/data/total", path: "/data/sum" },
                    { op: "remove", path: "/data/points/0" },
                ]),
                closed("not_live", 200),
            ]),
        );

        const answers = await collect(server.client().stats.timeSeries.watch(REQUEST));

        expect(answers.at(-1)).toEqual({ data: { points: [{ timestamp: 2, value: 1.5 }], sum: 3 } });
    });

    it("takes a snapshot mid-stream as the whole answer, and applies the patches after it to it", async () => {
        const server = new Server(
            negotiated([
                snapshot(1),
                patch(2, [{ op: "replace", path: "/data/points/0/value", value: 2 }]),
                snapshot(3),
                patch(4, [{ op: "replace", path: "/data/points/0/value", value: 9 }]),
                closed("not_live", 200),
            ]),
        );

        expect(await collect(server.client().stats.timeSeries.watch(REQUEST))).toEqual([
            answer(1),
            valued(1, 2),
            answer(3),
            valued(3, 9),
        ]);
    });

    it.each([
        ["skips an id", [snapshot(1), patch(3, [{ op: "replace", path: "/data/points/0/value", value: 2 }])]],
        ["repeats an id", [snapshot(1), patch(1, [{ op: "replace", path: "/data/points/0/value", value: 2 }])]],
        [
            "has no id",
            [snapshot(1), `event: stream.patch\ndata: ${JSON.stringify([{ op: "remove", path: "/data" }])}\n\n`],
        ],
        ["comes before any snapshot", [patch(1, [{ op: "replace", path: "/data/points/0/value", value: 2 }])]],
        ["is not JSON", [snapshot(1), "id: 2\nevent: stream.patch\ndata: [{\n\n"]],
    ])("reconnects for a fresh snapshot when a patch %s", async (_name, frames) => {
        const server = new Server(negotiated(frames, "hold"), negotiated([snapshot(5), closed("not_live", 200)]));
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers.at(-1)).toEqual(answer(5));
        expect(answers).not.toContainEqual(valued(1, 2));
        expect(drops).toHaveLength(1);
        expect(drops[0]).toBeInstanceOf(StreamOutOfSyncError);
        expect(server.requests).toHaveLength(2);
        expect(server.requests[0].signal?.aborted).toBe(true);
    });

    it.each([
        ["a path that does not exist", [{ op: "remove", path: "/data/missing" }]],
        ["a test that fails", [{ op: "test", path: "/data/points/0/timestamp", value: 2 }]],
        ["data that is not an array of operations", { op: "remove", path: "/data" }],
    ])("reconnects for a fresh snapshot when a patch does not apply: %s", async (_name, operations) => {
        const server = new Server(
            negotiated([snapshot(1), `id: 2\nevent: stream.patch\ndata: ${JSON.stringify(operations)}\n\n`], "hold"),
            negotiated([snapshot(5), closed("not_live", 200)]),
        );
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers).toEqual([answer(1), answer(5)]);
        expect(drops).toHaveLength(1);
        expect(drops[0]).toBeInstanceOf(StreamOutOfSyncError);
        expect((drops[0] as StreamOutOfSyncError).error).toBeInstanceOf(PatchError);
    });

    it("keeps working with a server that never honors the preference, whatever its snapshots' ids", async () => {
        const server = new Server(
            events([snapshot(100), snapshot(250), KEEP_ALIVE, snapshot(240), closed("not_live", 200)]),
        );
        const drops: unknown[] = [];

        const answers = await collect(
            server.client().stats.timeSeries.watch(REQUEST, { onDisconnect: (error) => drops.push(error), ...FAST }),
        );

        expect(answers).toEqual([answer(100), answer(250), answer(240)]);
        expect(drops).toEqual([]);
        expect(server.requests).toHaveLength(1);
    });

    it("waitFor matches a patched answer", async () => {
        const server = new Server(
            negotiated([snapshot(1), patch(2, [{ op: "replace", path: "/data/points/0/value", value: 7 }])], "hold"),
        );

        const found = await server.client().stats.timeSeries.waitFor(REQUEST, {
            until: (each) => each.data.points[0].value === 7,
        });

        expect(found).toEqual(valued(1, 7));
        expect(server.requests[0].signal?.aborted).toBe(true);
    });
});

describe("waitFor", () => {
    it("resolves with the first answer until accepts, the current one included, and closes its connection", async () => {
        const server = new Server(events([snapshot(1), snapshot(2), snapshot(3)], "hold"));

        const found = await server.client().stats.timeSeries.waitFor(REQUEST, {
            until: (each) => each.data.points[0].timestamp === 2,
        });

        expect(found).toEqual(answer(2));
        expect(server.requests[0].signal?.aborted).toBe(true);
    });

    it("rejects on the first answer failWhen accepts, checked first", async () => {
        const server = new Server(events([snapshot(1), snapshot(2)], "hold"));

        const error = await server
            .client()
            .stats.timeSeries.waitFor(REQUEST, {
                until: () => true,
                failWhen: (each) => each.data.points[0].timestamp === 1,
            })
            .catch((caught) => caught);

        expect(error).toBeInstanceOf(WaitForFailedError);
        expect(error.answer).toEqual(answer(1));
    });

    it("rejects once its timeout passes, and closes its connection", async () => {
        const server = new Server(events([snapshot(1)], "hold"));

        await expect(
            server.client().stats.timeSeries.waitFor(REQUEST, { until: () => false, timeoutMs: 30 }),
        ).rejects.toBeInstanceOf(WaitForTimeoutError);
        expect(server.requests[0].signal?.aborted).toBe(true);
    });

    it("rejects when the read stops being live before a match", async () => {
        const server = new Server(events([snapshot(1), closed("not_live")]));

        const error = await server
            .client()
            .stats.timeSeries.waitFor(REQUEST, { until: () => false })
            .catch((caught) => caught);

        expect(error).toBeInstanceOf(StreamClosedError);
        expect(error.reason).toBe("not_live");
    });

    it("rejects with the read's own error", async () => {
        const server = new Server(status(401));

        await expect(server.client().stats.timeSeries.waitFor(REQUEST, { until: () => true })).rejects.toBeInstanceOf(
            Whop.UnauthorizedError,
        );
    });

    it("rejects when its abortSignal aborts", async () => {
        const server = new Server(events([snapshot(1)], "hold"));
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 20);

        await expect(
            server.client().stats.timeSeries.waitFor(REQUEST, { until: () => false, abortSignal: stop.signal }),
        ).rejects.toBeInstanceOf(WaitForAbortedError);
        expect(server.requests[0].signal?.aborted).toBe(true);
    });
});

describe("against a real event stream server", () => {
    let server: http.Server;
    let baseUrl: string;
    let closes: Promise<void>[];

    beforeEach(async () => {
        closes = [];
        server = http.createServer((request, response) => {
            closes.push(new Promise((resolve) => request.socket.on("close", () => resolve())));
            response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            response.write(snapshot(1));
            const keepAlive = setInterval(() => response.write(KEEP_ALIVE), 10);
            response.on("close", () => clearInterval(keepAlive));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    function client(): WhopClient {
        return new WhopClient({ token: "sk_test", baseUrl });
    }

    it("an abort from elsewhere ends a loop reading the socket promptly and closes it", async () => {
        const stop = new AbortController();
        const answers: Answer[] = [];
        const started = Date.now();

        for await (const each of client().stats.timeSeries.watch(REQUEST, { abortSignal: stop.signal })) {
            answers.push(each);
            setTimeout(() => stop.abort(), 50);
        }

        expect(answers).toEqual([answer(1)]);
        expect(Date.now() - started).toBeLessThan(2_000);
        await expect(Promise.all(closes)).resolves.toHaveLength(1);
    });

    it("return() from elsewhere ends a pending next promptly and closes the socket", async () => {
        const stream = client().stats.timeSeries.watch(REQUEST);
        expect(await stream.next()).toEqual({ done: false, value: answer(1) });

        const pending = stream.next();
        setTimeout(() => void stream.return(), 50);

        expect(await pending).toEqual({ done: true, value: undefined });
        await expect(Promise.all(closes)).resolves.toHaveLength(1);
    });

    it("waitFor closes its socket as it resolves", async () => {
        expect(await client().stats.timeSeries.waitFor(REQUEST, { until: () => true })).toEqual(answer(1));
        await expect(Promise.all(closes)).resolves.toHaveLength(1);
    });
});

describe("against a real server whose certificate fails verification", () => {
    let dir: string;
    let server: https.Server;
    let baseUrl: string;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "whop-live-tls-"));
        execFileSync(
            "openssl",
            ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost"].concat([
                "-keyout",
                path.join(dir, "key.pem"),
                "-out",
                path.join(dir, "cert.pem"),
            ]),
            { stdio: "ignore" },
        );
        server = https.createServer(
            { key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")) },
            (_request, response) => response.end(),
        );
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("watch throws instead of reconnecting", async () => {
        const drops: unknown[] = [];
        const client = new WhopClient({ token: "sk_test", baseUrl });

        const error = await collect(
            client.stats.timeSeries.watch(REQUEST, { onDisconnect: (each) => drops.push(each), ...FAST }),
        ).catch((caught) => caught);

        expect(error).toBeInstanceOf(WhopError);
        expect(causes(error).map((cause) => (cause as { code?: string }).code)).toContain(
            "DEPTH_ZERO_SELF_SIGNED_CERT",
        );
        expect(drops).toEqual([]);
    });
});
