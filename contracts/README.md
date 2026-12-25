# Deposit batcher contract

One Aiken validator (Plutus V3) that gathers players' money into a Hydra head and pays it back out. **Not audited. Cardano preprod only.**

## Build

- Aiken `v1.1.21` (`aikup install v1.1.21`), pinned in `aiken.toml`.
- `aiken-lang/stdlib` `v3.1.0`, commit `7d5cee54b2bb4eea211ae3bd806c7c39e5fd899d`.
- Node 24 and pnpm for the tests and measurements.

```sh
aiken build          # writes plutus.json, which is committed
pnpm install
pnpm test            # aiken check, then: plutus.json matches the sources, limits
pnpm measure         # size, execution units and minimum ADA, evaluated offline
```

`pnpm test` fails when `plutus.json` or `preprod.json` no longer match the sources, or when the installed compiler is not the pinned one.

## Parameters

Applied in this order:

| # | Name | Meaning | Preprod |
| --- | --- | --- | --- |
| 1 | `hydra_deposit` | Hash of the Hydra deposit validator | `85653fecc2d185c67b90ad223021df0c5c170f20b91628c09e42be83` |
| 2 | `min_lock` | Milliseconds after the upper validity bound of a batch that the head has, at least, to take the deposit | `600000` (10 minutes) |
| 3 | `max_lock` | Milliseconds after the lower validity bound of a batch that a deposit can be locked, at most | `7200000` (2 hours) |

Each parameter is given as CBOR-encoded Plutus Data:

```sh
aiken blueprint apply -m batcher -v batcher -o applied.json 581c85653fecc2d185c67b90ad223021df0c5c170f20b91628c09e42be83
aiken blueprint apply -i applied.json -m batcher -v batcher -o applied.json 1a000927c0
aiken blueprint apply -i applied.json -m batcher -v batcher -o applied.json 1a006ddd00
aiken blueprint hash -i applied.json -m batcher -v batcher
aiken blueprint address -i applied.json -m batcher -v batcher
```

For preprod this gives (also in `preprod.json`):

- Script hash `6f9d9e7d46f56c86f94c8530ea6b1ce64e327b5aab01e33b63019f3d`
- Address `addr_test1wphem8nagm6kephefjznp6ntrnnyuvnmt24srcemvvqe70gjj8csa`

## Hydra version

The deposit hash `85653fec…` is that of hydra-node **2.5.0** (`2.5.0-d72a30e6`) and of the image this project runs while it needs `--blockfrost-url`, `ghcr.io/cardano-scaling/hydra-node@sha256:e23bbb4ef2ce2b9770a786ebb575a771e207e0e028f9195c056f2333d3432a39` (`2.5.0-cd2bf5cf6`). Check another version with `hydra-node --hydra-script-catalogue`: a different `depositScriptHash` means a different batcher address. Money at an old address can still be refunded or recovered.

The head's settings have to fit the two locks. The node takes a deposit only between `upper + activation` and `deadline - deposit period`, so `min_lock` protects players only while the activation plus the deposit period, and the time for the increment, stay below it. The deadline an honest batcher asks for, `upper + activation + 2 × deposit period`, must not pass `lower + max_lock`. `--deposit-activation 10 --deposit-period 300` fits the preprod values. A head left on both defaults of one hour cannot be served.

## What a transaction builder must know

`Order` datum, always inline, at the script address:

| Constructor | Fields, in order |
| --- | --- |
| 0 `Deposit` | `owner`, `recipient`, `head_id`, `batcher`, `operator`, `fee`, `refund_after` |
| 1 `Withdraw` | `owner`, `recipient`, `batcher` |
| 2 `Fees` | `batcher`, `operator` |

Redeemers: 0 `BatchDeposit`, 1 `BatchWithdraw`, 2 `Join { leader }` (index of the leader among the sorted inputs), 3 `Refund`, 4 `CollectFees`. Times are POSIX milliseconds. A datum with any other number of fields is refused.

`BatchDeposit`:

- both validity bounds, with `upper + min_lock <= deadline <= lower + max_lock`;
- `upper <= refund_after` of every order: until then only the batcher can use an order, afterwards only its owner;
- `batcher` in the required signers of the transaction body;
- output 0 is the Hydra deposit, output 1 the fee pot, both at the bare script address without a staking part;
- one commit per order, in the order of the inputs, paying `recipient` the value of the order less `fee`: at least 2 ADA, to an address whose hashes are 28 bytes and whose staking part is not a pointer;
- the transaction ids of the commit names strictly increase from row to row, compared as bytes;
- no other script is spent.

### Names of the commits

The `input` of a commit is the name the money gets in the head. It is free: it need not be the order's reference, and it must not be. The order is public as soon as it is in a block, and anybody can deposit under its reference first; the head then never takes a deposit that uses a name it already holds.

The batcher draws one random 32-byte transaction id per row when it builds the batch, sorts them, assigns them to the rows in order, and uses index 0. Names must be fresh for every attempt and unpredictable. Once the transaction is sent they are public.

Hydra's recovery sorts the commits by name before comparing them with its outputs. Because the ids increase, **the recovery outputs are the commits in the order of the datum**. The order also matters for cost: with names in the reverse order, or all equal, the recovery of 40 or 54 commits would exceed the memory budget of one transaction and the money could never be recovered. The contract refuses such a batch.

`BatchWithdraw`: every order names the same `batcher`, who is in the required signers; output `i` pays order `i` in input order, exactly its value, without datum or reference script; no other script is spent.

A withdrawal order needs at least **1,508,500** lovelace when `recipient` has a staking part and 1,340,410 without, with the Data encoding `serialiseData` gives (indefinite lists) and 4,310 lovelace per byte.

## Limits

With every player on an address with a staking part:

- One L1 transaction holds **53 deposits**; execution memory is what runs out. Its Hydra recovery uses 11% of the memory budget.
- **67 withdrawals** is the number under L1 limits. A withdrawal batch runs in the head, under the head's parameters: with the sample parameters of hydra-node (10,250 bytes, 14 million memory) it holds **52**. Read the parameters of the head.
- The head's `utxoCostPerByte` must not be below L1's. Otherwise an output can exist in the head that no L1 transaction can pay out, and the decrement or fanout that carries it fails.

`test/limits.test.mjs` checks the L1 numbers; `pnpm measure` prints the others.
