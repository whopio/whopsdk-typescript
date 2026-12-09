import { getResponseBody as readResponseBody } from "./getResponseBody.js";

/**
 * Fern's body reader answers a success it could not read as if it had: `undefined` for a body of no
 * bytes, and its own failure object for one that does not parse (`non-json`) or for a stream that
 * has none (`body-is-null`). Safari and iOS in-app browsers deliver such answers. This reads the
 * body the same way and throws for a failure the reader returned, and for an answer that contradicts
 * itself: no bytes under a JSON content type (204 and 205 aside). The
 * fetcher's own catch then reports it as it reports a request that got no response. The reader cannot
 * see whether an operation declares a response, so an empty answer with no JSON content type still
 * reads as `undefined`. The message carries no part of the body: half a response can hold a secret.
 *
 * It stands in for Fern's reader under the reader's own name, so pointing the fetcher's import here
 * is the whole patch and its call is Fern's line still (sdks/typescript/patches.ts in whop-monorepo).
 */
export async function getResponseBody(response: Response, responseType?: string): Promise<unknown> {
    const body = await readResponseBody(response, responseType);
    const unread = body as { ok?: unknown; error?: { reason?: unknown } } | null | undefined;
    const reason = unread?.ok === false ? unread.error?.reason : undefined;
    const unreadable = reason === "non-json" || reason === "body-is-null";
    const noContent = response.status === 204 || response.status === 205;
    const saysJson = response.headers.get("content-type")?.toLowerCase().includes("json") === true;
    if (unreadable || (body === undefined && saysJson && !noContent)) {
        throw new Error(`The response arrived empty or cut short (status ${response.status})`);
    }
    return body;
}
