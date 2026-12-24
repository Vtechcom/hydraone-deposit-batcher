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

- Script hash `f8ac87be8bb3ce6e74487eb46410bf9fe601ef0f6154af37c2208970`
- Address `addr_test1wru2epa73weuumn5fpltgeqsh707vq00pas4ftehcgsgjuq6cpev8`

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
- `batcher` in the required signers of the transaction body;
- output 0 is the Hydra deposit, output 1 the fee pot, both at the bare script address without a staking part;
- every commit pays at least 1 ADA, to a `recipient` whose hashes are 28 bytes and whose staking part is not a pointer;
- no other script is spent.

`BatchWithdraw`: every order names the same `batcher`, who is in the required signers; output `i` pays order `i` in input order, exactly its value, without datum or reference script; no other script is spent.

A withdrawal order needs at least **1,508,500** lovelace when `recipient` has a staking part and 1,340,410 without, with the Data encoding `serialiseData` gives (indefinite lists) and 4,310 lovelace per byte.

## Limits on preprod

With every player on an address with a staking part, one transaction holds **54 deposits** or **67 withdrawals**; execution memory is what runs out. A Hydra recovery of 54 commits uses 11% of the memory budget. `test/limits.test.mjs` checks these numbers.
