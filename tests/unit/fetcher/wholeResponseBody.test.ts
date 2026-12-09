import { describe, expect, it } from "vitest";
import { fetcherImpl } from "../../../src/core/fetcher/Fetcher";

// The pipeline points the fetcher's import of Fern's body reader at wholeResponseBody.ts
// (sdks/typescript/patches.ts in whop-monorepo), so a success that did not arrive whole fails as a
// request that got no response.
const JSON_TYPE = { "Content-Type": "application/json; charset=utf-8" };

type HeaderMap = Record<string, string>;

function answered(body: string | null, status: number, headers: HeaderMap = JSON_TYPE, responseType?: "sse") {
    return fetcherImpl<unknown>({
        url: "https://api.whop.com/api/v1/checkout_sessions",
        method: "POST",
        maxRetries: 0,
        responseType,
        fetchFn: async () => new Response(body, { status, headers }),
    });
}

describe("a success whose body did not arrive whole", () => {
    it.each([
        ["no bytes", ""],
        ["half a body", '{"id":"chs_1","client_sec'],
    ])("fails a 201 with %s as a request that got no response, without the partial body", async (_name, body) => {
        const response = await answered(body, 201);

        expect(response).toMatchObject({
            ok: false,
            error: { reason: "unknown", errorMessage: "The response arrived empty or cut short (status 201)" },
            rawResponse: { status: 0 },
        });
        expect(JSON.stringify(response.ok ? null : response.error)).not.toContain("client_sec");
    });

    it("fails a stream that has no body, which Fern's reader returns as a failure object", async () => {
        const response = await answered(null, 200, { "Content-Type": "text/event-stream" }, "sse");

        expect(response).toMatchObject({ ok: false, error: { reason: "unknown" }, rawResponse: { status: 0 } });
    });

    it("answers a whole body, a null body and a 204 as Fern's fetcher does", async () => {
        expect(await answered('{"id":"chs_1"}', 201)).toMatchObject({ ok: true, body: { id: "chs_1" } });
        expect(await answered("null", 200)).toMatchObject({ ok: true, body: null });
        expect(await answered(null, 204)).toMatchObject({ ok: true, body: undefined });
    });

    it("answers an operation that has no response, sent with no body and no JSON content type, as Fern's fetcher does", async () => {
        expect(await answered(null, 200, {})).toMatchObject({ ok: true, body: undefined });
    });
});
