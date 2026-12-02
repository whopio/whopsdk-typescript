import { describe, expect, it, vi } from "vitest";
import { makePassthroughRequest } from "../../../src/core/fetcher/makePassthroughRequest";

// Fern's passthrough fetch joined a relative URL as a path and lost its query; the pipeline patches
// it to resolve the URL against the base URL instead (sdks/typescript/language.ts in whop-monorepo),
// and to refuse a path that resolves outside the base URL.
const BASE_URL = "https://api.whop.com/api/v1/";

function passthrough(path: string, baseUrl = BASE_URL) {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const sent = makePassthroughRequest(path, undefined, {
        baseUrl,
        fetch,
        headers: { "Api-Version-Date": "2026-09-11" },
        getAuthHeaders: async () => ({ Authorization: "Bearer test-token" }),
        maxRetries: 0,
    });
    return { fetch, sent };
}

describe("makePassthroughRequest", () => {
    it.each([
        "/experiments?account_id=biz_test&first=20",
        "experiments?account_id=biz_test&first=20",
        "/experiments?account_id=biz_test&properties=%7B%22theme%22%3A%22blue%22%7D",
    ])("preserves query parameters in %s", async (path) => {
        const { fetch, sent } = passthrough(path);
        await sent;

        const [calledUrl, options] = fetch.mock.calls[0];
        expect(calledUrl).toBe(`https://api.whop.com/api/v1/${path.replace(/^\//, "")}`);
        expect(options.headers.authorization).toBe("Bearer test-token");
        expect(options.headers["api-version-date"]).toBe("2026-09-11");
    });

    it.each([
        ["https://api.whop.com/api/v1", "/payments", "https://api.whop.com/api/v1/payments"],
        ["https://api.whop.com/api/v1", "payments?first=1", "https://api.whop.com/api/v1/payments?first=1"],
        ["https://api.whop.com/api/v1/", "/payments/pay_1", "https://api.whop.com/api/v1/payments/pay_1"],
        ["https://api.whop.com", "/payments", "https://api.whop.com/payments"],
        ["https://api.whop.com/api/v1?tenant=a", "v1-admin", "https://api.whop.com/api/v1/v1-admin"],
        ["https://api.whop.com/api/v1#top", "payments", "https://api.whop.com/api/v1/payments"],
    ])("resolves under a base URL's path prefix (%s, %s)", async (baseUrl, path, expected) => {
        const { fetch, sent } = passthrough(path, baseUrl);
        await sent;

        expect(fetch.mock.calls[0][0]).toBe(expected);
    });

    it.each([
        "\\\\evil.com/x",
        "/\\evil.com",
        "/\\\\evil.com",
        "http:evil.com",
        "//evil.com",
        "../admin",
    ])("refuses %s, which resolves outside the base URL", async (path) => {
        const { fetch, sent } = passthrough(path);

        await expect(sent).rejects.toThrow(/outside the client's base URL https:\/\/api\.whop\.com\/api\/v1\//);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("sends an absolute URL as it is", async () => {
        const { fetch, sent } = passthrough("https://files.whop.com/upload?part=1");
        await sent;

        expect(fetch.mock.calls[0][0]).toBe("https://files.whop.com/upload?part=1");
        expect(fetch.mock.calls[0][1].headers.authorization).toBeUndefined();
    });
});
