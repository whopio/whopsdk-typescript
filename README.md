# Whop TypeScript SDK

Call the Whop API from TypeScript or JavaScript.

## Install

Use Node.js 18 or later.

```sh
npm install @whop/sdk@2.8.1
```

## Read products

Set `WHOP_API_KEY` to your sandbox API key.
Save this example as `read-products.mjs`.
It reads public products from the test environment.

```javascript
import { WhopClient, WhopEnvironment } from "@whop/sdk";

const client = new WhopClient({
    environment: WhopEnvironment.Sandbox,
    token: process.env.WHOP_API_KEY,
});
const products = await client.products.list({ first: 1 });
console.log(products.data.length);
```

Run the example:

```sh
node read-products.mjs
```

Pass your API key as `token` to create products.
Keep business API keys on your server.

## Watch a read

Some reads are live: the API sends their answer again each time it changes. Their client has
`watch` and `waitFor` beside the read, taking the same request. `watch` yields the read's answer
now and after each change, and reconnects on its own when the connection drops.

```javascript
const stop = new AbortController();
setTimeout(() => stop.abort(), 60_000);

for await (const series of client.stats.timeSeries.watch(
    { metric: "gmv_usd", account_id: "biz_...", from: "2026-11-01", to: "2026-11-30" },
    { abortSignal: stop.signal },
)) {
    console.log(series.data.points.at(-1));
}
```

`waitFor` resolves with the first answer `until` accepts, and rejects after `timeoutMs`
(30 seconds unless you pass another):

```javascript
const series = await client.stats.timeSeries.waitFor(
    { metric: "gmv_usd", account_id: "biz_...", from: "2026-11-01", to: "2026-11-30" },
    { until: (series) => series.data.points.length === 30, timeoutMs: 120_000 },
);
```

Both also take the read's request options, `maxBackoffMs` (the longest wait between reconnects)
and `onDisconnect` (called on each drop).

`watch` asks the API to send only what changed and applies it, so each answer is still the whole
answer. An answer shares the parts that did not change with the one before it: read answers, but
don't change them in place.

[API reference](reference.md) · [API guide](https://docs.whop.com/developer/quickstart)
