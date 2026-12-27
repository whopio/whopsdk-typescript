/**
 * Authenticate the client with your cloud provider's OIDC identity token instead of an API key.
 *
 * `oidcToken` returns a function the client's `token` option accepts. The client calls it before
 * each request; it exchanges an identity token for a short-lived Whop access token, reuses that
 * token until a random point 2 to 10 minutes before it expires, so processes that started together
 * don't renew together, and then exchanges a fresh identity token in the background. Requests keep
 * the current token while it has more than 30 seconds left, so only a request without one waits for
 * the exchange. If the renewal fails, or the identity token and the exchange together take longer
 * than 30 seconds, it tries again after a backoff.
 *
 * ```ts
 * import { WhopClient } from "@whop/sdk";
 * import { githubActionsIdentityToken, oidcToken } from "@whop/sdk/helpers";
 *
 * const whop = new WhopClient({
 *     token: oidcToken({ roleId: "aurl_xxxxxxxxxxxxx", identityToken: githubActionsIdentityToken() }),
 * });
 * ```
 *
 * The exchange goes to the API the client itself uses, so a client with `environment` or `baseUrl` set
 * needs nothing more here.
 */

import { type ClientToken, FOR_BASE_URL } from "./clientToken.js";

/** The audience the built-in identity token sources request, and the one to set on your trust. */
export const DEFAULT_OIDC_AUDIENCE = "https://api.whop.com";

const DEFAULT_BASE_URL = "https://api.whop.com/api/v1";
const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";
const RENEW_LEAD_MIN_MS = 2 * 60_000;
const RENEW_LEAD_MAX_MS = 10 * 60_000;
const EXPIRY_MARGIN_MS = 30_000;
const FIRST_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
const JITTER_FACTOR = 0.2;
const HTTP_TIMEOUT_MS = 10_000;
const RENEWAL_TIMEOUT_MS = 30_000;
const GOOGLE_METADATA_IDENTITY_URL =
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";

export interface OidcTokenOptions {
    /** The role to assume, prefixed `aurl_`. A trust linked to this role must accept the identity token. */
    roleId: string;
    /**
     * Returns an identity token from your cloud provider. It is called again for every exchange, so
     * return a fresh token rather than a stored one. Its time counts toward the exchange's 30 seconds.
     */
    identityToken: () => string | Promise<string>;
    /**
     * The base URL of the API to exchange with, instead of the client's own.
     *
     * @deprecated Pass the function `oidcToken` returns to the client as it is and set `environment` or
     * `baseUrl` there: the exchange follows it. It can't for a function of your own that calls this one.
     */
    baseUrl?: string;
    /**
     * A custom fetch implementation. Defaults to the global `fetch`. Each request carries a `signal` that
     * aborts it after 10 seconds.
     */
    fetch?: typeof fetch;
}

export interface IdentityTokenOptions {
    /** The audience to request. It must equal the audience on your trust. Defaults to `https://api.whop.com`. */
    audience?: string;
    /**
     * A custom fetch implementation. Defaults to the global `fetch`. Each request carries a `signal` that
     * aborts it after 10 seconds.
     */
    fetch?: typeof fetch;
}

/** The exchange or the identity token request failed. `code` is the API's error code when it sent one. */
export class OidcTokenError extends Error {
    readonly status: number | undefined;
    readonly code: string | undefined;
    /**
     * When `oidcToken`'s function will exchange again. Until then it returns the current access token
     * while that has more than 30 seconds left, and this error once it doesn't. Every error the
     * function returns has it.
     */
    readonly retryAt: Date | undefined;
    /** The error that failed the exchange when it wasn't an `OidcTokenError`, such as a network error. */
    readonly cause?: unknown;

    constructor(
        message: string,
        { status, code, retryAt, cause }: { status?: number; code?: string; retryAt?: Date; cause?: unknown } = {},
    ) {
        super(message);
        this.name = "OidcTokenError";
        this.status = status;
        this.code = code;
        this.retryAt = retryAt;
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}

/**
 * A `token` for the client that exchanges your provider's identity token for a Whop access token,
 * and renews it before it expires. One exchange runs at a time. Past the renewal point, requests get
 * the current access token at once while it has more than 30 seconds left and the renewal runs in
 * the background; requests without such a token wait for the exchange and share its result.
 *
 * After a failed exchange, it doesn't exchange again until the error's `retryAt`: the time the API
 * sent in `Retry-After` or `RateLimit-Reset`, up to a minute away, or otherwise 2 seconds, doubling
 * with each failure in a row up to a minute. Until then requests get the current access token while
 * it has more than 30 seconds left, and the error once it doesn't. An exchange that takes longer than
 * 30 seconds, counting the identity token, fails the same way.
 *
 * Clients of the same API that share one of these share its access token. Called by anything but a
 * client, it exchanges with `baseUrl`, or else production.
 */
export function oidcToken(options: OidcTokenOptions): () => Promise<string> {
    if (!options.roleId) {
        throw new OidcTokenError("Pass the role to assume as `roleId`.");
    }

    const tokens = new Map<string, () => Promise<string>>();
    const forBaseUrl = (clientBaseUrl: string): (() => Promise<string>) => {
        const baseUrl = (options.baseUrl ?? clientBaseUrl).replace(/\/+$/, "");
        const token = tokens.get(baseUrl) ?? renewingToken(options, baseUrl);
        tokens.set(baseUrl, token);
        return token;
    };
    const token: ClientToken = Object.assign(() => forBaseUrl(DEFAULT_BASE_URL)(), { [FOR_BASE_URL]: forBaseUrl });
    return token;
}

function renewingToken(options: OidcTokenOptions, baseUrl: string): () => Promise<string> {
    let current: AccessToken | undefined;
    let pending: Promise<string | undefined> | undefined;
    let failure: Failure | undefined;

    const validToken = (): string | undefined =>
        current !== undefined && Date.now() < current.expiresAt - EXPIRY_MARGIN_MS ? current.token : undefined;

    // Resolves to undefined for a renewal that began with a valid token and ended with an expired one.
    // The deadline is too short for that unless the process was frozen meanwhile, so the renewal's error
    // or token is out of date, and callers exchange again.
    const renew = (): Promise<string | undefined> => {
        if (pending === undefined) {
            const beganValid = validToken() !== undefined;
            const outdated = () => beganValid && current !== undefined && Date.now() >= current.expiresAt;
            pending = withDeadline(exchange(options, baseUrl))
                .then(
                    (exchanged) => {
                        current = exchanged;
                        failure = undefined;
                        return outdated() ? undefined : exchanged.token;
                    },
                    (error: unknown) => {
                        if (outdated()) {
                            return undefined;
                        }
                        failure = failureOf(error, (failure?.count ?? 0) + 1);
                        throw failure.error;
                    },
                )
                .finally(() => {
                    pending = undefined;
                });
            pending.catch(() => undefined);
        }
        return pending;
    };

    const get = (): Promise<string> => {
        const now = Date.now();
        if (current !== undefined && now < current.renewAt) {
            return Promise.resolve(current.token);
        }
        const token = validToken();
        if (failure === undefined || now >= failure.retryAt) {
            const renewal = renew();
            if (token === undefined) {
                return renewal.then((renewed) => renewed ?? get());
            }
        } else if (token === undefined) {
            return Promise.reject(failure.error);
        }
        return Promise.resolve(token);
    };
    return get;
}

/**
 * Reads the job's identity token from GitHub Actions. The job needs `permissions: id-token: write`.
 */
export function githubActionsIdentityToken(options: IdentityTokenOptions = {}): () => Promise<string> {
    return async () => {
        const requestUrl = environmentVariable("ACTIONS_ID_TOKEN_REQUEST_URL");
        const requestToken = environmentVariable("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
        if (!requestUrl || !requestToken) {
            throw new OidcTokenError(
                "GitHub Actions did not provide an identity token. Give the job `permissions: id-token: write`.",
            );
        }

        const url = new URL(requestUrl);
        url.searchParams.set("audience", options.audience ?? DEFAULT_OIDC_AUDIENCE);
        return withTimeout("The GitHub Actions identity token request", async (signal) => {
            const response = await (options.fetch ?? fetch)(url, {
                headers: { Authorization: `Bearer ${requestToken}` },
                signal,
            });
            if (!response.ok) {
                throw new OidcTokenError(`GitHub Actions refused the identity token request with ${response.status}.`, {
                    status: response.status,
                });
            }
            const body = (await response.json()) as { value?: unknown };
            if (typeof body.value !== "string") {
                throw new OidcTokenError("GitHub Actions returned no identity token.");
            }
            return body.value;
        });
    };
}

/**
 * Reads the identity token of the service account the workload runs as from the Google Cloud metadata
 * server, on Cloud Run, Cloud Functions, Compute Engine, or GKE with Workload Identity.
 */
export function googleCloudIdentityToken(options: IdentityTokenOptions = {}): () => Promise<string> {
    return async () => {
        const url = new URL(GOOGLE_METADATA_IDENTITY_URL);
        url.searchParams.set("audience", options.audience ?? DEFAULT_OIDC_AUDIENCE);
        return withTimeout("The identity token request to the Google Cloud metadata server", async (signal) => {
            const response = await (options.fetch ?? fetch)(url, { headers: { "Metadata-Flavor": "Google" }, signal });
            if (!response.ok) {
                throw new OidcTokenError(
                    `The Google Cloud metadata server refused the identity token request with ${response.status}.`,
                    {
                        status: response.status,
                    },
                );
            }
            return (await response.text()).trim();
        });
    };
}

interface AccessToken {
    token: string;
    renewAt: number;
    expiresAt: number;
}

interface Failure {
    error: OidcTokenError;
    retryAt: number;
    count: number;
}

async function exchange(options: OidcTokenOptions, baseUrl: string): Promise<AccessToken> {
    const subjectToken = await options.identityToken();
    return withTimeout("The token exchange", async (signal) => {
        const sentAt = Date.now();
        const response = await (options.fetch ?? fetch)(`${baseUrl}/access_tokens/exchange`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                grant_type: GRANT_TYPE,
                subject_token_type: ID_TOKEN_TYPE,
                subject_token: subjectToken,
                role_id: options.roleId,
            }),
            signal,
        });
        const body = (await response.json().catch(() => undefined)) as
            | { access_token?: unknown; expires_in?: unknown; error?: { message?: string; code?: string } }
            | undefined;

        if (!response.ok) {
            throw new OidcTokenError(body?.error?.message ?? `The token exchange failed with ${response.status}.`, {
                status: response.status,
                code: body?.error?.code,
                retryAt: retryAtFromHeaders(response.headers),
            });
        }
        if (typeof body?.access_token !== "string" || typeof body.expires_in !== "number") {
            throw new OidcTokenError("The token exchange returned no access token.", { status: response.status });
        }
        return accessToken(body.access_token, sentAt, body.expires_in * 1000);
    });
}

function accessToken(token: string, sentAt: number, lifetimeMs: number): AccessToken {
    const lead = RENEW_LEAD_MIN_MS + Math.random() * (RENEW_LEAD_MAX_MS - RENEW_LEAD_MIN_MS);
    const expiresAt = sentAt + lifetimeMs;
    return { token, renewAt: expiresAt - Math.min(lead, lifetimeMs / 2), expiresAt };
}

function failureOf(error: unknown, count: number): Failure {
    if (error instanceof OidcTokenError && error.retryAt !== undefined) {
        return { error, retryAt: error.retryAt.getTime(), count };
    }
    const backoff = Math.min(FIRST_BACKOFF_MS * 2 ** (count - 1), MAX_BACKOFF_MS);
    const retryAt = new Date(Date.now() + backoff * (1 + (Math.random() - 0.5) * JITTER_FACTOR));
    const cached =
        error instanceof OidcTokenError
            ? new OidcTokenError(error.message, { status: error.status, code: error.code, retryAt })
            : new OidcTokenError(error instanceof Error ? error.message : String(error), { retryAt, cause: error });
    return { error: cached, retryAt: retryAt.getTime(), count };
}

function retryAtFromHeaders(headers: Headers): Date | undefined {
    const delay = [retryAfterDelay(headers.get("Retry-After")), resetDelay(headers.get("RateLimit-Reset"))].find(
        (candidate) => candidate > 0,
    );
    return delay === undefined ? undefined : new Date(Date.now() + Math.min(delay, MAX_BACKOFF_MS));
}

function retryAfterDelay(value: string | null): number {
    if (value === null) {
        return Number.NaN;
    }
    const seconds = Number(value);
    return Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
}

function resetDelay(epochSeconds: string | null): number {
    return epochSeconds === null ? Number.NaN : Number(epochSeconds) * 1000 - Date.now();
}

async function withDeadline<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
            () => reject(new OidcTokenError(`The token renewal timed out after ${RENEWAL_TIMEOUT_MS / 1000} seconds.`)),
            RENEWAL_TIMEOUT_MS,
        );
    });
    try {
        return await Promise.race([work, deadline]);
    } finally {
        clearTimeout(timer);
    }
}

async function withTimeout<T>(request: string, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
    try {
        return await send(signal);
    } catch (error) {
        if (signal.aborted) {
            throw new OidcTokenError(`${request} timed out after ${HTTP_TIMEOUT_MS / 1000} seconds.`);
        }
        throw error;
    }
}

function environmentVariable(name: string): string | undefined {
    return typeof process === "undefined" ? undefined : process.env[name];
}
