import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WhopClient } from "../../../src/index.js";

// Each live read's `watch` and `waitFor` send exactly the request the read sends, with
// `Accept: text/event-stream` and the JSON Patch preference. live_reads.json lists the live reads,
// with a sample for every parameter the read takes; the pipeline writes it from the spec.

interface LiveRead {
    path: string;
    resource: string[];
    read: string;
    watch: string;
    waitFor: string;
    sample: Record<string, unknown> | null;
    unsampled: string[];
}

const LIVE_READS: LiveRead[] = JSON.parse(readFileSync(join(__dirname, "live_reads.json"), "utf8"));

const REQUEST_OPTIONS = {
    headers: { "X-Trace": "abc" },
    queryParams: { trace: "1 2" },
    apiVersionDate: "2026-02-02",
    timeoutInSeconds: 5,
};

interface Sent {
    method: string | undefined;
    url: string;
    body: unknown;
    headers: [string, string][];
}

type Method = (...args: unknown[]) => unknown;

function recording(): { sent: Sent[]; client: WhopClient } {
    const sent: Sent[] = [];
    const fetch: typeof globalThis.fetch = async (input, init = {}) => {
        sent.push({
            method: init.method,
            url: String(input),
            body: init.body ?? null,
            headers: [...new Headers(init.headers)],
        });
        return new Response(JSON.stringify({ error: { message: "recorded" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
        });
    };
    return { sent, client: new WhopClient({ token: "sk_test", baseUrl: "https://api.example.test/api/v1", fetch }) };
}

function methodsOf(client: WhopClient, live: LiveRead): Record<string, Method> {
    const resource = live.resource.reduce<unknown>(
        (parent, name) => (parent as Record<string, unknown>)[name],
        client,
    ) as Record<string, Method>;
    return {
        read: resource[live.read].bind(resource),
        watch: resource[live.watch].bind(resource),
        waitFor: resource[live.waitFor].bind(resource),
    };
}

function argumentsOf(live: LiveRead, options: object): unknown[] {
    return live.sample === null ? [options] : [live.sample, options];
}

function withoutStreamHeaders({ headers, ...rest }: Sent): Sent {
    return { ...rest, headers: headers.filter(([name]) => name !== "accept" && name !== "prefer") };
}

describe.each(LIVE_READS.map((live) => [live.path, live] as const))("%s", (_path, live) => {
    it("samples every parameter it requires", () => {
        expect(live.unsampled).toEqual([]);
    });

    it.each([
        ["no request options", {}],
        ["request options", REQUEST_OPTIONS],
    ])(`${live.watch} and ${live.waitFor} send the request ${live.read} sends, asking for the event stream and patches, with %s`, async (_name, options) => {
        const { sent, client } = recording();
        const methods = methodsOf(client, live);

        await expect(methods.read(...argumentsOf(live, options))).rejects.toMatchObject({ statusCode: 404 });
        const stream = methods.watch(...argumentsOf(live, options)) as AsyncIterable<unknown>;
        await expect(
            (async () => {
                for await (const _answer of stream) return;
            })(),
        ).rejects.toMatchObject({ statusCode: 404 });
        await expect(methods.waitFor(...argumentsOf(live, { ...options, until: () => true }))).rejects.toMatchObject({
            statusCode: 404,
        });

        const [read, watched, waited] = sent;
        expect(sent).toHaveLength(3);
        for (const each of [watched, waited]) {
            expect(each.headers).toContainEqual(["accept", "text/event-stream"]);
            expect(each.headers).toContainEqual(["prefer", 'stream-patch="application/json-patch+json"']);
            expect(withoutStreamHeaders(each)).toEqual(withoutStreamHeaders(read));
        }
    });
});
