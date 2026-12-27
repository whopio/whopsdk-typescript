import { Supplier } from "../core/fetcher/Supplier.js";
import type { BearerToken } from "../core/index.js";
import * as environments from "../environments.js";

/**
 * On a `token` function that gets its tokens from the API itself: returns the function to use for a
 * client of the API at `baseUrl`. It is a registered symbol because the package's ESM and CommonJS
 * builds each load their own copy of this module.
 */
export const FOR_BASE_URL: unique symbol = Symbol.for("@whop/sdk/token.forBaseUrl") as never;

export type ClientToken = (() => Promise<string>) & {
    readonly [FOR_BASE_URL]: (baseUrl: string) => () => Promise<string>;
};

interface ClientOptions {
    token?: Supplier<BearerToken>;
    baseUrl?: Supplier<string>;
    environment?: Supplier<environments.WhopEnvironment | environments.WhopEnvironmentUrls>;
}

export function withClientToken<T extends ClientOptions>(options: T): T {
    const { token } = options;
    if (!isClientToken(token)) {
        return options;
    }
    return { ...options, token: async () => token[FOR_BASE_URL](await apiUrl(options))() };
}

function isClientToken(token: ClientOptions["token"]): token is ClientToken {
    return typeof token === "function" && FOR_BASE_URL in token;
}

async function apiUrl({ baseUrl, environment }: ClientOptions): Promise<string> {
    return (
        (await Supplier.get(baseUrl)) ??
        ((await Supplier.get(environment)) ?? environments.WhopEnvironment.Production).api
    );
}
