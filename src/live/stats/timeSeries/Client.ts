import type * as Whop from "../../../api/index.js";
import { TimeSeriesClient } from "../../../api/resources/stats/resources/timeSeries/client/Client.js";
import * as live from "../../runtime.js";

export class LiveTimeSeriesClient extends TimeSeriesClient {
    /**
     * `build`'s answer now and each time it changes, until the stream closes for good. Aborting
     * `abortSignal`, or calling the stream's `return()`, stops it at once and closes its connection.
     */
    public watchBuild(
        request: Whop.stats.timeSeries.BuildTimeSeriesRequest,
        options?: TimeSeriesClient.RequestOptions & live.WatchOptions,
    ): live.LiveStream<Whop.stats.timeSeries.BuildTimeSeriesResponse> {
        return live.watch(
            (fetch: live.Fetch, requestOptions: TimeSeriesClient.RequestOptions) =>
                new TimeSeriesClient({ ...this._options, fetch }).build(request, requestOptions),
            this._options.fetch,
            options,
        );
    }

    /** The first of `build`'s answers that `until` accepts, the current one included. */
    public waitForBuild(
        request: Whop.stats.timeSeries.BuildTimeSeriesRequest,
        options: TimeSeriesClient.RequestOptions & live.WaitForOptions<Whop.stats.timeSeries.BuildTimeSeriesResponse>,
    ): Promise<Whop.stats.timeSeries.BuildTimeSeriesResponse> {
        return live.waitFor(
            (fetch: live.Fetch, requestOptions: TimeSeriesClient.RequestOptions) =>
                new TimeSeriesClient({ ...this._options, fetch }).build(request, requestOptions),
            this._options.fetch,
            options,
        );
    }

    /**
     * `retrieve`'s answer now and each time it changes, until the stream closes for good. Aborting
     * `abortSignal`, or calling the stream's `return()`, stops it at once and closes its connection.
     */
    public watch(
        request: Whop.stats.timeSeries.RetrieveTimeSeriesRequest,
        options?: TimeSeriesClient.RequestOptions & live.WatchOptions,
    ): live.LiveStream<Whop.stats.timeSeries.RetrieveTimeSeriesResponse> {
        return live.watch(
            (fetch: live.Fetch, requestOptions: TimeSeriesClient.RequestOptions) =>
                new TimeSeriesClient({ ...this._options, fetch }).retrieve(request, requestOptions),
            this._options.fetch,
            options,
        );
    }

    /** The first of `retrieve`'s answers that `until` accepts, the current one included. */
    public waitFor(
        request: Whop.stats.timeSeries.RetrieveTimeSeriesRequest,
        options: TimeSeriesClient.RequestOptions &
            live.WaitForOptions<Whop.stats.timeSeries.RetrieveTimeSeriesResponse>,
    ): Promise<Whop.stats.timeSeries.RetrieveTimeSeriesResponse> {
        return live.waitFor(
            (fetch: live.Fetch, requestOptions: TimeSeriesClient.RequestOptions) =>
                new TimeSeriesClient({ ...this._options, fetch }).retrieve(request, requestOptions),
            this._options.fetch,
            options,
        );
    }
}
