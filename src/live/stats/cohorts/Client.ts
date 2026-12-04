import type * as Whop from "../../../api/index.js";
import { CohortsClient } from "../../../api/resources/stats/resources/cohorts/client/Client.js";
import * as live from "../../runtime.js";

export class LiveCohortsClient extends CohortsClient {
    /**
     * `build`'s answer now and each time it changes, until the stream closes for good. Aborting
     * `abortSignal`, or calling the stream's `return()`, stops it at once and closes its connection.
     */
    public watchBuild(
        request: Whop.stats.cohorts.BuildCohortsRequest,
        options?: CohortsClient.RequestOptions & live.WatchOptions,
    ): live.LiveStream<Whop.stats.cohorts.BuildCohortsResponse> {
        return live.watch(
            (fetch: live.Fetch, requestOptions: CohortsClient.RequestOptions) =>
                new CohortsClient({ ...this._options, fetch }).build(request, requestOptions),
            this._options.fetch,
            options,
        );
    }

    /** The first of `build`'s answers that `until` accepts, the current one included. */
    public waitForBuild(
        request: Whop.stats.cohorts.BuildCohortsRequest,
        options: CohortsClient.RequestOptions & live.WaitForOptions<Whop.stats.cohorts.BuildCohortsResponse>,
    ): Promise<Whop.stats.cohorts.BuildCohortsResponse> {
        return live.waitFor(
            (fetch: live.Fetch, requestOptions: CohortsClient.RequestOptions) =>
                new CohortsClient({ ...this._options, fetch }).build(request, requestOptions),
            this._options.fetch,
            options,
        );
    }
}
