# Offline approval flag evidence

This check contributes one API snapshot to the BRA-012 decision package.
It compares the reported flags with the BRA-165 order
`JOB_STATE_DUAL_WRITE` → `EXACT_ACTION_APPROVAL` → `STEP_APPROVAL_GATE`.
It cannot establish the actual sequence of changes, the worker environment,
effective runtime behavior or authorization to enable a flag.

From the repository root, pipe one existing filtered `env-inventory` text
block from the [read-only probe](../../.github/workflows/ops-readonly-probe.yml)
into the script. The three API rows alone also work. Keep all occurrences
from the same snapshot. Exclude Markdown fences and log prefixes. Never
supply raw environment data or credentials. The input limit is 16 KiB.

```sh
# Synthetic example
node scripts/approval-flag-evidence.mjs <<'INVENTORY'
EXACT_ACTION_APPROVAL=false
STEP_APPROVAL_GATE=false
JOB_STATE_DUAL_WRITE=true
INVENTORY

node --test scripts/flag-wiring-contract.test.mjs
```

| Exit | JSON status | Meaning |
| --- | --- | --- |
| 0 | `consistent` | The active flags form a prefix of the order above, including none or all. |
| 1 | `out-of-order` | An earlier flag is off while a later one is on. |
| 2 | `indeterminate` | A flag is missing, repeated, `unset` or `other`, or the input is invalid. No flag values are reported. |

Only literal `true` and `false` count. Host name-presence rows cannot substitute
for the API values. Treat both nonzero exits as insufficient evidence.
