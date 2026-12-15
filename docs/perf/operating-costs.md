# Monthly operating costs for 1,000 active users (BRA-071)

Use this offline worksheet to model one month for 1,000 distinct active users. The population is independent of paid seats, requests and concurrent virtual users. The [local read baseline](read-baseline.md) cannot establish how many hosts this population needs.

## Worked example with synthetic inputs

The [example](operating-costs.example.json) uses **invented numbers for testing the arithmetic**. It supplies no supplier quotes, actual spend or subscription prices. In this example fixed charges add up to USD 40, metered charges add USD 9 and the total is USD 49 per month, or USD 0.049 per active user. For mail, 4,200 messages minus 1,000 included leaves 3,200, which requires four started blocks of 1,000. If usage falls to 4,000, one block drops out, reducing the example total by USD 0.50.

Run from the platform root with Node.js. The example prints a Markdown table.

```sh
node scripts/operating-costs.mjs < docs/perf/operating-costs.example.json
node scripts/operating-costs.mjs --template
```

## Building a scenario

Start with the blank template. Keep completed inputs outside the public repository. Supply only monthly aggregates. Do not include account details, credentials, invoices or customer identifiers.

| Field | Monthly scope |
| --- | --- |
| fixedUsd.hosting | Combined hosting for the web app, API, workers, database and cache. Count a shared host once. |
| fixedUsd.edge | DNS, domain renewals prorated by month, certificates and edge service charges |
| fixedUsd.delivery | Build runners, packages and retained build artifacts |
| fixedUsd.subscriptions | Base fees for mail, monitoring and other services before metered overages |
| fixedUsd.other | Additional operating charges, including any separately computed tiered costs |
| meters.backups | Off-site backup retention in GB-months |
| meters.egress | Outbound transfer in GB |
| meters.mail | Transactional messages sent |
| meters.telemetry | Monitoring events ingested |
| meters.sponsored | Model usage paid by the operator in a single chosen unit. Exclude users' own keys and local models. |

Use quoted USD amounts with up to six decimal places. For each meter, enter total monthly `units` across the whole population, `included` units, a positive `block` size and `blockUsd` per started block. Counts are nonnegative whole numbers. Choose matching smaller units if fractional usage matters. Convert tiered charges separately, count those charges once and set the corresponding simple meter to zero.

The model sums fixed charges and each meter's `ceil(max(0, units - included) / block) × blockUsd`. It divides the total by 1,000 for the per-user amount. It applies no discounts, taxes, provider rates or exchange rates automatically.

Leave unavailable fields as `null`. A confirmed free or unused item takes explicit zeros and a positive block size. Pipe the completed JSON to the script on standard input. Exit code 0 means every field was provided. Code 2 lists unknown inputs and only the known subtotal. Code 1 indicates invalid input. A real operating forecast still needs verified bills, traffic assumptions and sizing evidence.
