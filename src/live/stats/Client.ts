import { StatsClient } from "../../api/resources/stats/client/Client.js";
import { LiveTimeSeriesClient } from "./timeSeries/Client.js";

export class LiveStatsClient extends StatsClient {
    private _liveTimeSeries: LiveTimeSeriesClient | undefined;

    public override get timeSeries(): LiveTimeSeriesClient {
        this._liveTimeSeries ??= new LiveTimeSeriesClient(this._options);
        return this._liveTimeSeries;
    }
}
