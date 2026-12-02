import type { WaitForOptions, WatchOptions } from "../../../src/live/runtime";

// The types live_typing.ts holds each live read's `watch` and `waitFor` to, from the generated read
// alone: its parameters, the last of them its request options, and its answer.

type Read = (...args: never[]) => PromiseLike<unknown>;

export type Answer<R extends Read> = Awaited<ReturnType<R>>;

export type LiveOptionKey = keyof WaitForOptions<unknown>;

type LastKey<P extends readonly unknown[]> =
    Required<P> extends readonly [...infer Head, unknown] ? `${Head["length"]}` : never;

type Last<P extends readonly unknown[]> = Required<P> extends readonly [...unknown[], infer Tail] ? Tail : never;

type Head<P extends readonly unknown[]> =
    Required<P> extends readonly [...infer Leading, unknown] ? { [K in keyof Leading]: P[K & keyof P] } : never;

export type RequestOptionsOf<R extends Read> = NonNullable<Last<Parameters<R>>>;

type Widened<P extends readonly unknown[], O> = {
    [K in keyof P]: K extends LastKey<P> ? NonNullable<P[K]> & O : P[K];
};

/** The read's parameters, its request options widened by `watch`'s own. */
export type WatchParameters<R extends Read> = Widened<Parameters<R>, WatchOptions>;

/** The read's parameters, its request options widened by `waitFor`'s own, which it requires for `until`. */
export type WaitForParameters<R extends Read> = [
    ...Head<Parameters<R>>,
    options: RequestOptionsOf<R> & WaitForOptions<Answer<R>>,
];
