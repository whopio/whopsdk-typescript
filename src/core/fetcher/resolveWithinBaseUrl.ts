/**
 * The URL a relative passthrough path resolves to under the client's base URL, keeping its query
 * string, which Fern's `join` dropped. A path that names another host or scheme (`//host`,
 * `\\host`, `http:host`) or climbs out of the base URL's path (`../`) would take the client's headers
 * away from the base URL they are for, so it throws instead. A query or fragment on the base URL is
 * no part of the path the URL must stay under.
 */
export function resolveWithinBaseUrl(url: string, baseUrl: string): string {
    const base = new URL(baseUrl);
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;
    base.search = "";
    base.hash = "";
    const resolved = new URL(url.replace(/^\/(?![/\\])/, ""), base);
    if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) {
        throw new Error(
            `The passthrough path ${JSON.stringify(url)} resolves to ${resolved.toString()}, outside the client's base URL ${base.toString()}`,
        );
    }
    return resolved.toString();
}

/**
 * Stands in for Fern's `join` in its passthrough fetch, under `join`'s own name and argument order,
 * so pointing that file's import here is the whole patch and its call is Fern's line still
 * (sdks/typescript/patches.ts in whop-monorepo).
 */
export function join(baseUrl: string, url: string): string {
    return resolveWithinBaseUrl(url, baseUrl);
}
