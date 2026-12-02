import { BaseWhopClient } from "../Client.js";
import { LiveStatsClient } from "./stats/Client.js";

export declare namespace WhopClient {
    export type Options = BaseWhopClient.Options;

    export interface RequestOptions extends BaseWhopClient.RequestOptions {}
}

export class WhopClient extends BaseWhopClient {
    private _liveStats: LiveStatsClient | undefined;

    public override get stats(): LiveStatsClient {
        this._liveStats ??= new LiveStatsClient(this._options);
        return this._liveStats;
    }
}
