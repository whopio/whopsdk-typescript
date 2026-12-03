import { StatsClient } from "../../api/resources/stats/client/Client.js";
import { LiveReportsClient } from "./reports/Client.js";
import { LiveTimeSeriesClient } from "./timeSeries/Client.js";

export class LiveStatsClient extends StatsClient {
    private _liveReports: LiveReportsClient | undefined;
    private _liveTimeSeries: LiveTimeSeriesClient | undefined;

    public override get reports(): LiveReportsClient {
        this._liveReports ??= new LiveReportsClient(this._options);
        return this._liveReports;
    }

    public override get timeSeries(): LiveTimeSeriesClient {
        this._liveTimeSeries ??= new LiveTimeSeriesClient(this._options);
        return this._liveTimeSeries;
    }
}
