// Type-checked, never run (sdks/typescript/language.ts in whop-monorepo checks it with tsc): each live
// read's `watch` and `waitFor` take the read's parameters, its request options widened by their own,
// and answer the read's answer.

import { expectTypeOf, test } from "vitest";
import type { CohortsClient as Generated0 } from "../../../src/api/resources/stats/resources/cohorts/client/Client";
import type { ReportsClient as Generated1 } from "../../../src/api/resources/stats/resources/reports/client/Client";
import type { TimeSeriesClient as Generated2 } from "../../../src/api/resources/stats/resources/timeSeries/client/Client";
import type { WhopClient } from "../../../src/index";
import type { LiveStream } from "../../../src/live/runtime";
import type { Answer, LiveOptionKey, RequestOptionsOf, WaitForParameters, WatchParameters } from "./expected";

test("GET /stats/{metric}/cohorts: watchBuild and waitForBuild take build's parameters and answer its answer", () => {
    type Live = WhopClient["stats"]["cohorts"];
    type Read = Generated0["build"];
    expectTypeOf<Parameters<Live["watchBuild"]>>().toEqualTypeOf<WatchParameters<Read>>();
    expectTypeOf<ReturnType<Live["watchBuild"]>>().toEqualTypeOf<LiveStream<Answer<Read>>>();
    expectTypeOf<Parameters<Live["waitForBuild"]>>().toEqualTypeOf<WaitForParameters<Read>>();
    expectTypeOf<ReturnType<Live["waitForBuild"]>>().toEqualTypeOf<Promise<Answer<Read>>>();
    expectTypeOf<Extract<keyof RequestOptionsOf<Read>, LiveOptionKey>>().toBeNever();
});

test("GET /stats/{metric}/reports: watchBuild and waitForBuild take build's parameters and answer its answer", () => {
    type Live = WhopClient["stats"]["reports"];
    type Read = Generated1["build"];
    expectTypeOf<Parameters<Live["watchBuild"]>>().toEqualTypeOf<WatchParameters<Read>>();
    expectTypeOf<ReturnType<Live["watchBuild"]>>().toEqualTypeOf<LiveStream<Answer<Read>>>();
    expectTypeOf<Parameters<Live["waitForBuild"]>>().toEqualTypeOf<WaitForParameters<Read>>();
    expectTypeOf<ReturnType<Live["waitForBuild"]>>().toEqualTypeOf<Promise<Answer<Read>>>();
    expectTypeOf<Extract<keyof RequestOptionsOf<Read>, LiveOptionKey>>().toBeNever();
});

test("GET /stats/reports/platform_trends: watchPlatformTrends and waitForPlatformTrends take platformTrends's parameters and answer its answer", () => {
    type Live = WhopClient["stats"]["reports"];
    type Read = Generated1["platformTrends"];
    expectTypeOf<Parameters<Live["watchPlatformTrends"]>>().toEqualTypeOf<WatchParameters<Read>>();
    expectTypeOf<ReturnType<Live["watchPlatformTrends"]>>().toEqualTypeOf<LiveStream<Answer<Read>>>();
    expectTypeOf<Parameters<Live["waitForPlatformTrends"]>>().toEqualTypeOf<WaitForParameters<Read>>();
    expectTypeOf<ReturnType<Live["waitForPlatformTrends"]>>().toEqualTypeOf<Promise<Answer<Read>>>();
    expectTypeOf<Extract<keyof RequestOptionsOf<Read>, LiveOptionKey>>().toBeNever();
});

test("GET /stats/{metric}/time_series: watchBuild and waitForBuild take build's parameters and answer its answer", () => {
    type Live = WhopClient["stats"]["timeSeries"];
    type Read = Generated2["build"];
    expectTypeOf<Parameters<Live["watchBuild"]>>().toEqualTypeOf<WatchParameters<Read>>();
    expectTypeOf<ReturnType<Live["watchBuild"]>>().toEqualTypeOf<LiveStream<Answer<Read>>>();
    expectTypeOf<Parameters<Live["waitForBuild"]>>().toEqualTypeOf<WaitForParameters<Read>>();
    expectTypeOf<ReturnType<Live["waitForBuild"]>>().toEqualTypeOf<Promise<Answer<Read>>>();
    expectTypeOf<Extract<keyof RequestOptionsOf<Read>, LiveOptionKey>>().toBeNever();
});

test("GET /stats/time_series/{metric}: watch and waitFor take retrieve's parameters and answer its answer", () => {
    type Live = WhopClient["stats"]["timeSeries"];
    type Read = Generated2["retrieve"];
    expectTypeOf<Parameters<Live["watch"]>>().toEqualTypeOf<WatchParameters<Read>>();
    expectTypeOf<ReturnType<Live["watch"]>>().toEqualTypeOf<LiveStream<Answer<Read>>>();
    expectTypeOf<Parameters<Live["waitFor"]>>().toEqualTypeOf<WaitForParameters<Read>>();
    expectTypeOf<ReturnType<Live["waitFor"]>>().toEqualTypeOf<Promise<Answer<Read>>>();
    expectTypeOf<Extract<keyof RequestOptionsOf<Read>, LiveOptionKey>>().toBeNever();
});
