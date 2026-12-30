# Web subscriptions of deleted accounts

When the last member deletes the account, the server ends the web subscription of the workspace at Stripe: at once, without a
further invoice, without a credit and without a refund. A workspace with other members keeps its subscription. Subscriptions
bought in the App Store or on Google Play can only be cancelled there, by the person.

The deletion never waits for Stripe longer than a few seconds and never fails because of it. The order to end the subscription is
a row of `subscription_ends`, written together with the deletion. Until Stripe confirms that nothing runs any more, the API asks
again after 5 minutes, 15 minutes, 1 hour, 6 hours and then once a day, without an end. An order that was confirmed at once stays
for about an hour as `ended` and is looked at once more: Stripe's search, which also finds a customer of the workspace that we
did not record, can be behind that long.

**A row with another outcome than `ended` means: a deleted account may still be charged.** Each failed attempt also writes the error line
`subscription end: a deleted account may still be charged, trying again` with the order's id and the outcome.

```sql
SELECT id, attempts, last_outcome, next_attempt_at, created_at FROM subscription_ends ORDER BY created_at;
```

| `last_outcome` | Meaning | What to do |
| --- | --- | --- |
| empty | the first attempt did not finish, for example because of a restart | nothing, it is asked again |
| `ended` | confirmed, waiting for the last look | nothing |
| `pages_open` | nothing runs, but a checkout page could not be closed; Stripe closes it 24 hours after it was made | nothing: the order goes at the first look after 25 hours. If it repeats for every account, check that the key may read and write checkout sessions |
| `unread` | Stripe did not answer, or refused the request. The key needs to read customers and subscriptions, and to end subscriptions | nothing for a day; then check the key and Stripe's status page |
| `unknown` | Stripe knows neither the customer nor the subscription: usually a key of another account or mode, or a customer deleted there | check the key; otherwise look the customer up in Stripe |
| `refused` | our own outbound rules refused the request | check the rules `billing.stripe.*` (`packages/api/src/lib/egress-rules.ts`) |
| `not_configured` | the API has no Stripe key | set it, or end the subscription in Stripe by hand |

To close an order by hand: open the customer (`stripe_customer_id`) in Stripe, make sure that no subscription runs and no checkout
page is open, then delete that one row. An order that is asked again after that does no harm.

The row holds the id of the deleted workspace and Stripe's two ids, nothing about the person. The customer record and its invoices stay in Stripe.
After a restore, `reapply-erasures` writes the order again for every workspace it deletes, because the backup may be older than the
end of the subscription; an ended one is confirmed at the next attempt.
