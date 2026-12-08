# Latency KPIs for search and checkout

The public API records one `http_request` event per request to a known route. The event is written to stdout as JSON, so it appears in the Vercel logs. When the Better Stack variables are set, the event is also sent to Better Stack.

## Event

| Field | Meaning |
| --- | --- |
| `journey` | `search` (catalog, search, categories), `checkout` (cart, pickup points, delivery zones, prescriptions, order creation) or `account` (reading one order) |
| `route` | Route template, for example `/api/orders/:id`. It never contains ids, query strings or bodies. |
| `method`, `status` | HTTP method and response status |
| `duration_ms` | Server time from request to response finish, in milliseconds |
| `region` | Vercel region that served the request |

No personal data, tokens, search terms or order contents are recorded.

## Configuration (Vercel, catalog project)

- `BETTERSTACK_INGEST_URL`: the ingesting host of a Better Stack HTTP source, with `https://`.
- `BETTERSTACK_SOURCE_TOKEN`: the source token. Mark it as sensitive.

Without both variables the events only go to the Vercel logs. Delivery runs after the response through `waitUntil`, has a 2 second timeout, and a failure never affects the request.

## Queries (Better Stack, Events > Log SQL)

These run as saved Events queries on the free plan: "KPI por ruta" (926365) and "p95 latencia" (926364). Do not use "Add to dashboard" on them: it creates extracted metrics, which are billable.

p95 and p99 per journey over the selected range:

```sql
SELECT
  JSONExtract(raw, 'journey', 'Nullable(String)') AS journey,
  count() AS requests,
  quantile(0.50)(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS p50_ms,
  quantile(0.95)(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS p95_ms,
  quantile(0.99)(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS p99_ms
FROM {{source}}
WHERE dt BETWEEN {{start_time}} AND {{end_time}} AND JSONExtract(raw, 'event', 'Nullable(String)') = 'http_request'
GROUP BY journey
ORDER BY journey
```

Per route, to find the slow step inside a journey:

```sql
SELECT
  JSONExtract(raw, 'journey', 'Nullable(String)') AS journey,
  JSONExtract(raw, 'method', 'Nullable(String)') AS method,
  JSONExtract(raw, 'route', 'Nullable(String)') AS route,
  count() AS requests,
  quantile(0.95)(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS p95_ms,
  quantile(0.99)(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS p99_ms,
  countIf(JSONExtract(raw, 'status', 'Nullable(Int32)') >= 500) / count() AS error_rate
FROM {{source}}
WHERE dt BETWEEN {{start_time}} AND {{end_time}} AND JSONExtract(raw, 'event', 'Nullable(String)') = 'http_request'
GROUP BY journey, method, route
ORDER BY p95_ms DESC
```

p95 over time for a chart (one line per journey):

```sql
SELECT
  {{time}} AS time,
  JSONExtract(raw, 'journey', 'Nullable(String)') AS series,
  quantile(0.95)(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS value
FROM {{source}}
WHERE dt BETWEEN {{start_time}} AND {{end_time}} AND JSONExtract(raw, 'event', 'Nullable(String)') = 'http_request'
GROUP BY time, series
```

In Log SQL the JSON fields are only reachable through `raw`, and the time filter must use `dt` (`time` exists only as the `{{time}} AS time` bucket in time series).

## Limits

- Only server time in catalog is measured. Identity (login) and browser time are not part of these KPIs yet.
- Each serverless instance sends its own events; there is no sampling, which is fine at demo traffic.

## Traces

When the Better Stack variables are set, the public API also sends OpenTelemetry traces (OTLP/HTTP, `/v1/traces` on the same ingesting host and token). Each known route gets a server span named `<METHOD> <route template>`, with one child span per Postgres query.

- Spans carry the route template, method, status, journey and the SQL text with `$n` placeholders. Parameter values, query strings, bodies and error messages are never recorded; a failed query only records its error code.
- View them in Events > Explore traces (source `boticaya-catalog-produccion`). Free plan: 3 GB a month, 3-day retention.
- Spans are flushed after each response through `waitUntil`, so serverless instances do not lose them.

## Checkout funnel (aggregate)

Saved Events query "Embudo de compra" (926618) counts requests per step: catalog or search, cart update, delivery or pickup options, order created. It counts requests, not visitors: no session or user id is sent, so it shows volume and drop between steps, not per-visitor conversion.
