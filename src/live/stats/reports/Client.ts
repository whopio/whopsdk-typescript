import type * as Whop from "../../../api/index.js";
import { ReportsClient } from "../../../api/resources/stats/resources/reports/client/Client.js";
import * as live from "../../runtime.js";

export class LiveReportsClient extends ReportsClient {
    /**
     * `build`'s answer now and each time it changes, until the stream closes for good. Aborting
     * `abortSignal`, or calling the stream's `return()`, stops it at once and closes its connection.
     */
    public watchBuild(
        request: Whop.stats.reports.BuildReportsRequest,
        options?: ReportsClient.RequestOptions & live.WatchOptions,
    ): live.LiveStream<Whop.stats.reports.BuildReportsResponse> {
        return live.watch(
            (fetch: live.Fetch, requestOptions: ReportsClient.RequestOptions) =>
                new ReportsClient({ ...this._options, fetch }).build(request, requestOptions),
            this._options.fetch,
            options,
        );
    }

    /** The first of `build`'s answers that `until` accepts, the current one included. */
    public waitForBuild(
        request: Whop.stats.reports.BuildReportsRequest,
        options: ReportsClient.RequestOptions & live.WaitForOptions<Whop.stats.reports.BuildReportsResponse>,
    ): Promise<Whop.stats.reports.BuildReportsResponse> {
        return live.waitFor(
            (fetch: live.Fetch, requestOptions: ReportsClient.RequestOptions) =>
                new ReportsClient({ ...this._options, fetch }).build(request, requestOptions),
            this._options.fetch,
            options,
        );
    }

    /**
     * `platformTrends`'s answer now and each time it changes, until the stream closes for good. Aborting
     * `abortSignal`, or calling the stream's `return()`, stops it at once and closes its connection.
     */
    public watchPlatformTrends(
        request: Whop.stats.reports.PlatformTrendsReportsRequest = {},
        options?: ReportsClient.RequestOptions & live.WatchOptions,
    ): live.LiveStream<Whop.stats.reports.PlatformTrendsReportsResponse> {
        return live.watch(
            (fetch: live.Fetch, requestOptions: ReportsClient.RequestOptions) =>
                new ReportsClient({ ...this._options, fetch }).platformTrends(request, requestOptions),
            this._options.fetch,
            options,
        );
    }

    /** The first of `platformTrends`'s answers that `until` accepts, the current one included. */
    public waitForPlatformTrends(
        request: Whop.stats.reports.PlatformTrendsReportsRequest | undefined = {},
        options: ReportsClient.RequestOptions & live.WaitForOptions<Whop.stats.reports.PlatformTrendsReportsResponse>,
    ): Promise<Whop.stats.reports.PlatformTrendsReportsResponse> {
        return live.waitFor(
            (fetch: live.Fetch, requestOptions: ReportsClient.RequestOptions) =>
                new ReportsClient({ ...this._options, fetch }).platformTrends(request, requestOptions),
            this._options.fetch,
            options,
        );
    }
}
