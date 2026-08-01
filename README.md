# parcel-watch

Watches Printify shipments and warns when SLAs are breached.

Printify emits `order:shipment:created` and `order:shipment:delivered` and
nothing in between. When a carrier damages, misroutes, or loses a parcel, no
system tells the merchant — it surfaces when the buyer complains, or later.
This Worker polls open parcels and alerts within 6 hours of one entering a bad
state, including states the carrier never explicitly declares.

Reference incident: `TBA333038653351`, Amazon Shipping, Hebron KY → Dallas TX.
Terminal status "damaged in transit, will not be delivered", zero notification,
found 9 days after the last movement scan by a manual lookup. That timeline is
a regression test — see `test/rules.test.ts`.

## Layout

| Path | What |
|---|---|
| `src/index.ts` | Worker entrypoints: `fetch` (webhook) and `scheduled` (cron) |
| `src/webhook/verify.ts` | `X-Pfy-Signature` HMAC-SHA256 verification |
| `src/webhook/handler.ts` | Ingest, upsert, deferred order enrichment |
| `src/rules.ts` | Rules engine and thresholds. Pure, clock injected |
| `src/poller.ts` | Cron poll loop, batching, dedupe, volume guard |
| `src/providers/` | Tracking adapters. One mapping table per provider |
| `src/alerts/` | Alert formatting and the Slack/Discord/Resend sinks |
| `src/store.ts` | KV access, including the `order:{id}` secondary index |
| `scripts/spike-tracking.ts` | §6 provider spike. Run this first |
| `scripts/backfill.ts` | Loads currently open parcels for day-one coverage |

## Setup

```sh
npm install
npx wrangler kv namespace create PARCELS           # paste the id into wrangler.jsonc
npx wrangler kv namespace create PARCELS --preview # and the preview id

npx wrangler secret put PRINTIFY_API_TOKEN
npx wrangler secret put PRINTIFY_WEBHOOK_SECRET    # openssl rand -hex 20
npx wrangler secret put TRACKING_API_KEY
npx wrangler secret put ALERT_WEBHOOK_URL          # Slack or Discord incoming webhook
npx wrangler secret put RESEND_API_KEY             # only if you want email

npx wrangler deploy
```

Register the webhook with Printify, using the same secret:

```sh
curl -X POST "https://api.printify.com/v1/shops/$SHOP_ID/webhooks.json" \
  -H "Authorization: Bearer $PRINTIFY_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"topic":"order:shipment:created","url":"https://parcel-watch.<subdomain>.workers.dev/webhooks/printify","secret":"<PRINTIFY_WEBHOOK_SECRET>"}'
```

Repeat for `order:shipment:delivered`.

`DRY_RUN` ships as `true`. Watch a few cron runs in `wrangler tail`, confirm the
alerts are the ones you'd want, then set it to `false`.

## Configuration

| Var | Type | Default | Purpose |
|---|---|---|---|
| `PRINTIFY_API_TOKEN` | secret | — | Order enrichment |
| `PRINTIFY_WEBHOOK_SECRET` | secret | — | Signature verification |
| `TRACKING_API_KEY` | secret | — | Provider auth |
| `TRACKING_PROVIDER` | var | `easypost` | Adapter selection (`easypost`, `fake`) |
| `ALERT_WEBHOOK_URL` | secret | — | Slack/Discord sink |
| `RESEND_API_KEY` | secret | — | Email sink |
| `ALERT_EMAIL_TO` | var | — | Email recipients, comma separated |
| `ALERT_EMAIL_FROM` | var | — | Email sender |
| `STALL_HOURS_WARN` | var | `72` | Rule threshold |
| `STALL_HOURS_CRIT` | var | `120` | Rule threshold |
| `PAST_ETA_HOURS` | var | `48` | Rule threshold |
| `DRY_RUN` | var | `false` | Log alerts, send nothing |

Beyond the spec's table, four more knobs exist so the remaining thresholds
aren't hardcoded: `NEVER_SCANNED_HOURS` (48), `ZOMBIE_DAYS` (45),
`MAX_ALERTS_PER_RUN` (20), `DELIVERED_RETENTION_DAYS` (7).

## Rules

Evaluated in this order on every poll; the first match not already in
`alerts_sent` fires. One alert per rule per parcel.

| Rule | Condition | Severity |
|---|---|---|
| `exception` | status ∈ {exception, returned} | high |
| `keyword` | scan text matches `/damag\|destroy\|undeliverable\|refus\|return to sender\|disposed/i` | high |
| `stalled_72h` | not delivered, no scan for > 72h | medium |
| `stalled_120h` | not delivered, no scan for > 120h | high |
| `past_eta` | > 48h past the estimate, not delivered | medium |
| `never_scanned` | shipped > 48h ago, never scanned | medium |
| `zombie` | shipped > 45d ago, not delivered | low, then `closed_stale` |
| `monitor_failure` | 3 consecutive provider fetch failures | medium |

**The stall rules carry the load.** Carriers do not reliably publish exception
codes, and the keyword rule only works when they write prose. Silence is the
most dependable signal that something is wrong.

Escalation works through the dedupe check rather than around it: at 121h
`stalled_72h` is already recorded, so it is skipped and `stalled_120h` fires as
a second, louder alert. `monitor_failure` is tagged as a monitoring problem, not
a parcel problem, and clears on the next successful fetch so a later streak can
re-fire.

## Provider status

**The §6 spike has not been run.** It needs a live API key and a live TBA
number, so it is the first thing to do:

```sh
TRACKING_API_KEY=ek_live... npm run spike -- TBA333038653351 AMAZON
```

It registers the number with EasyPost, 17TRACK, and AfterShip (whichever keys
are present) and reports, per provider, whether the number resolves at all and
whether the damage event surfaces or it just reads "in transit".

Until that is settled, `easypost` is the configured default. EasyPost documents
`AmazonShipping` as the carrier string for Amazon Shipping, and the adapter maps
Printify's `AMAZON`/`AMZL` codes onto it. If no provider surfaces Amazon
Shipping detail reliably, nothing needs restructuring: the stall rules need only
`lastScanAt`, and they are what would have caught the reference incident on
30 July rather than 5 August.

`createProvider` falls back to the fake provider when `TRACKING_API_KEY` is
unset, so a misconfigured deploy polls harmlessly instead of throwing every
6 hours.

## Tests

```sh
npm test
npm run typecheck
```

98 tests, no network, no wrangler. Covered:

- **Regression** — the `TBA333038653351` timeline: quiet on 29 Jul,
  `stalled_72h` on 30 Jul, `stalled_120h` on 1 Aug.
- **Dedupe** — three consecutive polls of a stalled parcel produce exactly one
  `stalled_72h`.
- **Signature** — bad signature, absent header, and unconfigured secret each
  return 401 and write nothing.
- **Idempotency** — a redelivered `created` preserves enrichment, `poll_count`,
  and `alerts_sent`, and does not reopen a delivered parcel.
- **Clock injection** — `now` is a parameter everywhere; no test manipulates
  system time.
- **Fake provider** — scripted snapshots drive every rule, plus provider
  failures, partial batch failure, and the volume guard.

`test/helpers/kv.ts` is an in-memory `KVNamespace` that paginates in pages of
two, so the store's cursor loop is genuinely exercised. For an end-to-end check
against the real binding, replay a captured webhook body through `wrangler dev`:

```sh
npx wrangler dev
BODY=$(cat captured-webhook.json)
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$PRINTIFY_WEBHOOK_SECRET" | awk '{print "sha256="$NF}')
curl -X POST localhost:8787/webhooks/printify -H "X-Pfy-Signature: $SIG" -d "$BODY"
```

The fixtures in `test/fixtures/webhooks.ts` are valid bodies to start from.

## Backfill

Day one only sees parcels that ship after deploy. To cover what is already in
flight:

```sh
PRINTIFY_API_TOKEN=... PRINTIFY_SHOP_ID=815256 KV_NAMESPACE_ID=... npm run backfill
```

It prints `wrangler kv key put` commands on stdout and the records themselves on
stderr. Read the records, then re-run piping stdout to `sh`. Backfilled parcels
are seeded with `never_scanned` and `stalled_72h` already in `alerts_sent`,
because most of them are old enough to trip those immediately and the first run
should not dump the entire backlog at once.

## Notes on the external APIs

Both were confirmed against live documentation rather than recalled:

- Printify signs with `X-Pfy-Signature: sha256={hexdigest}`, HMAC-SHA256 over
  the raw request body. Its timestamps are `"2026-07-23 04:16:00+00:00"` — a
  space, not a `T`, which `Date.parse` treats as implementation-defined, so
  `src/time.ts` normalizes before anything compares them.
- The Etsy order number arrives as `metadata.shop_order_label` on the Printify
  order, and the buyer's first name as `address_to.first_name`. Both are fetched
  in `ctx.waitUntil()` so a slow Printify response cannot trigger a webhook
  retry storm.
- MailChannels is not used; its free Workers integration ended in 2024.

## Not built

Deliberately out of scope per the spec: customer-facing tracking pages,
automatic reprint submission to Printify, automatic Etsy buyer messaging, and
multi-shop tenancy. The D1 loss-rate dashboard and claim-window tracking in §13
are also not here.
