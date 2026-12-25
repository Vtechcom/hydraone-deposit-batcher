# HydraOne deposit batcher

Moves players' ADA between Cardano and a Hydra head, many players at a time.

**Status: not released. An early prototype for the Cardano preprod testnet only. Not audited. Do not use it with real ADA.**

## What it does

- A player sends ADA to a script. The batcher gathers what is waiting into one deposit of the head.
- The script lets a batch through only if every player receives the full amount, less the fee they signed for, at their own address in the head. The batcher chooses when, not where the money goes.
- Money that no batch picked up can be taken back by its owner after a deadline.
- Withdrawals work the same way in the other direction.
- Fees stay on chain until the operator of the batcher collects them.

The batcher acts only on orders whose owner is the key that receives the money. Anything else at its script is left for its owner to take back.

## Who has to be trusted for what

The batcher does not hold players' money while they deposit. **Once the money is in a head, players have to trust whoever runs that head.** This is not a system without trust.

| What goes wrong | What happens |
| --- | --- |
| The batcher stops | An order not yet batched: the player takes it back after `refund_after` (60 minutes by default). Already batched: the node still takes it into the head, or it is recovered after the deadline. |
| The batcher's key leaks | Whoever holds it can make batches, but the money still goes only to the head and the recipients written in the orders, and fees go to the fee pot. The damage: delay, the ADA in the fee wallet, and the deposit fees of orders that then miss the head. Collecting fees needs another key. |
| A stranger interferes with a batch | Small deposits into the same head can delay a batch, and a batch the head does not take is recovered with its fees given back. No money of a player can be taken this way. |
| The batcher's API is taken over | It can hand a player a wrong transaction to sign. A client must read a transaction before signing it; the payment template of the HydraOne devkit is built to. |
| The operator of the head is dishonest | **Players can lose money.** A head with one party is signed by one party. The batcher changes nothing about this. |

The script of the batcher is in [`contracts/`](contracts/). It enforces the rules above on chain. Two promises are the service's and not the contract's: that a deposit which misses the head is recovered without the player doing anything, and that its fee is paid back from the fee wallet.

With the HydraOne connection, deposits are limited to games the HydraOne portal has switched on, from those games' own origins. That sorts and limits requests; it is not what protects money, since a tool outside a browser can send any `Origin`. Withdrawals and refunds are never refused because of a game.

## Running your own

A studio can run its own batcher next to its own head, from the same image. Its fees are then its own.

### What the operator prepares

1. **A Hydra head on preprod** run with `--deposit-activation 10` and `--deposit-period 300`, and a token of its node with full rights. The head's `utxoCostPerByte` must not be below L1's, or the batcher takes no deposits. Its ledger parameters must [ask for no fee](#the-heads-parameters-no-fees).
2. **A Blockfrost-compatible API of preprod** that says, at `/txs/{hash}/utxos`, which transaction spent an output (`consumed_by_tx`). The service cannot follow a deposit without it.
3. **Two keys.** The **batcher** key lives on the server: it signs batches and pays their fees. The **operator** key collects the fees: only its hash goes to the server, never the key. Make both on your own machine, with Node 24 and this repository:

   ```bash
   pnpm install && pnpm build
   node dist/core/cli.js keys new --out batcher.skey
   node dist/core/cli.js keys new --out operator.skey
   ```

   Each prints the key hash and the preprod address, never the key, and writes a cardano-cli signing key readable by you alone; an existing file is never written over. `keys show <file>` prints the same two again. On the server, `BATCHER_SIGNING_KEY` is the `cborHex` value in `batcher.skey` and `OPERATOR_KEY_HASH` is the key hash of the operator key. Keep `operator.skey` off the server.
4. **ADA in the batcher's L1 wallet**, the address `keys new` printed for it: about 200 tADA. By default the operator is warned below 60 and no deposits are taken below 40.
5. **ADA in the node's own wallet**, which pays the increments and decrements of the head: warned below 30, deposits paused below 10.

### The head's parameters: no fees

The file given to the node with `--ledger-protocol-parameters` must have all of these at 0:

| Parameter | Value |
| --- | --- |
| `txFeePerByte` | 0 |
| `txFeeFixed` | 0 |
| `executionUnitPrices.priceMemory`, `executionUnitPrices.priceSteps` | 0 |
| `minFeeRefScriptCostPerByte` | 0 |

A fee paid inside a head leaves the head's UTxO set but stays locked in the head output on L1. A decrement takes out only what it pays, and a fanout demands that the head output holds exactly what is paid out, plus the burned tokens and the fixed overhead (`Head.hs` of hydra 2.5.0). After a single fee the head can no longer be fanned out, and the money in it cannot be taken out by closing it. The node's ledger accepts such a transaction without complaint. The parameter files that come with Hydra have all fees at 0.

The batcher therefore never builds or relays a transaction with a fee into the head. While the head charges for anything, deposits are paused, new withdrawals and refunds in the head are refused before the player signs, orders already waiting are held, and a `head-fees` warning names the parameters. Set them to 0 and restart the node with the new file: the service notices by itself and carries on, with the orders that waited.

The rest the service does itself from the batcher's wallet. It publishes the contract's reference script once, which holds about 16 ADA, unless `SCRIPT_REFERENCE` names one. And it keeps the collateral of withdrawals in the head: when the head has no ADA of the batcher's, it deposits 3 ADA (`HEAD_COLLATERAL_LOVELACE`) to the batcher's own address, paying the deposit fee like anybody. The collateral is not spent, so this happens once for a head.

```bash
cp .env.example .env   # fill it in
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build -d
curl http://127.0.0.1:3000/healthz
```

The second file publishes the port on this machine only (`BATCHER_PORT`, 3000). To serve players, put a proxy with TLS in front.

### On Coolify

Choose the build pack **Docker Compose**, not Dockerfile: Compose stops the old container before it starts the new one, and two batchers with one key would spend the same outputs. Set the variables in the application, point a domain at port 3000 of the service `batcher`, and keep one copy. Do not publish a port.

**With Cloudflare in front.** The proxy of Coolify then sees Cloudflare, so the last entry of `X-Forwarded-For` is Cloudflare's and all players would share one rate limit. Set `TRUSTED_PROXY_HEADER=cf-connecting-ip`. This is only safe when the server cannot be reached around Cloudflare (a firewall that admits only Cloudflare's addresses, or a tunnel); otherwise anyone can write that header and be a new client with every request.

The image builds on amd64 and arm64. Data is in the volume `batcher-data` at `/data`. If it is lost, what is waiting or on its way is read again from the chain, and the list of games comes again from the HydraOne portal. Past history is gone, a transfer that finished while the data was lost is not reported, and the daily limits start over.

## The console

A page at `https://<batcher>/admin` shows the head, the wallets, every cycle of the loop with what each step did or why it did nothing, and every batch with its milestones; and settings are changed there without a deploy. It is off until `ADMIN_PASSWORD` is set: without it everything under `/admin` answers 404.

**Settings.** A value saved on the console comes before the environment variable, which comes before the default; each setting shows which is in use and can be put back to the environment. Limits and pace apply from the next cycle. The connection settings (the head, the L1 API, the portal's key and the webhook) are saved only if the head's node and the L1 API answer, and the service then restarts itself within the process; if it cannot start with them, the values before come back and a warning says so. Another head is refused while a deposit or withdrawal batch is open, or an order of the present one is submitted or waiting; a withdrawal batch whose payout has not been found for a day no longer counts. A deposit built for the head before is refused when the player sends it. A new fee applies to deposits built after it: an order a player already signed keeps the fee it was built with.

Never changeable on the page: the batcher's key (only its address is shown), `OPERATOR_KEY_HASH`, `CARDANO_NETWORK`, `ADMIN_PASSWORD`, `TRUSTED_PROXY_HEADER`, `CONSOLE_ALLOWED_ORIGINS`, `PORT`, `DATA_DIR`, the contract files.

**Where the page may point.** The address of the head's node, of the L1 API and of the webhook may only be on the origin of the same variable in the environment, or on one listed in `CONSOLE_ALLOWED_ORIGINS`, separated by commas: `https://` or `wss://`, or `http://` and `ws://` for this machine. `ws://` and `wss://` count as `http://` and `https://` of the same host. Another head behind the same host needs nothing but its path and its token. A value saved earlier whose origin is no longer allowed is left out with a warning.

**What an intruder can do.** The service believes the node and the L1 API it is pointed at. Whoever takes over the page cannot take the batcher's or the operator's key, cannot spend the fee pot, and cannot point the service at a host that is not allowed. They can change the limits, the fee up to 10 ADA among them, pause deposits, and point the service at anything behind an allowed origin. If they control something there, such as a head of their own on a host that serves several, the deposits players sign from then on go to that head, and what a node or API there says can make the service pay from its fee wallet. So allow only hosts you run or trust, and put a second lock such as Cloudflare Access in front of `/admin`.

**When a head is lost.** Its batches and orders may never finish, and the page then keeps refusing another one. Change it in the environment: set `HYDRA_NODE_URL` and `HYDRA_NODE_TOKEN` to the new head and `SETTINGS_FROM_ENV=true`, and deploy. If the head was saved on the page before, press "Back to the environment" for both on the page, then take `SETTINGS_FROM_ENV` out again. Orders of the lost head that are on L1 stay at the script, and their owners can take them back after `refund_after`. Nothing reaches what is inside the lost head; the history calls withdrawal orders that waited there cancelled, and they were not paid.

**Secrets.** Tokens and keys are written and never shown again. They are kept in the database encrypted with a key made from `BATCHER_SIGNING_KEY`, so a new signing key makes them unreadable: they then count as not saved, with a warning. A stored secret is not sent to a new address: when the address of the head's node or of the L1 API changes, its path included, its token or key has to be entered again.

**If a saved value stops the service from starting**, it is left out with a warning and the environment is used. `SETTINGS_FROM_ENV=true` leaves out everything saved, which is also the way back after a change that starts but does not work.

**Who gets in.** One password, a session of 12 hours in a cookie of the page alone, and every change checked to come from the page's own origin over HTTPS (over plain HTTP only on this machine), so turn the redirect to HTTPS on at the proxy, "Always Use HTTPS" on Cloudflare. Five wrong passwords within 15 minutes lock the address for 15 minutes. After 1000 wrong ones from all addresses in that time, only addresses that signed in before may try; they are remembered for 90 days as a keyed hash. Sessions end when the process restarts, so a changed password ends them all. Both limits are only as good as the address the service sees: behind a proxy `TRUSTED_PROXY_HEADER` has to be right, or all visitors count as one address and one person's guesses lock out everybody. With Cloudflare in front set it to `cf-connecting-ip`, and let the server be reached through Cloudflare only, or anyone can write that header and pass for any address. The page is served over plain HTTP by the service itself: put TLS in front, and preferably a second lock such as Cloudflare Access on `/admin`.

**History.** Cycles in a row that did nothing, idle or failed for the same reasons, are one row. Cycles are kept for 14 days and at most 20,000 with work.

The page is in Vietnamese and English, light and dark, and loads nothing from anywhere else. How to work on it without a head or a chain is under [Development](#development).

## Collecting fees

Fees add up in an output at the script, marked with the batcher's and the operator's key hashes. Only the operator key can spend it, so this is run on the operator's own machine, never on the server. It needs Node 24, this repository, and at least 2 ADA at the address of the operator key, which pays the network fee and serves as collateral.

```bash
pnpm install && pnpm build
CARDANO_NETWORK=preprod \
L1_API_URL=https://…/api/v0 L1_API_KEY=… \
OPERATOR_SIGNING_KEY_FILE=operator.skey \
node dist/core/cli.js fees collect          # shows what it would do
node dist/core/cli.js fees collect --yes    # with the same variables: sends it
```

The fees go to the enterprise address of the operator key, or to `--to <address>`. One run takes up to 20 outputs; run it again for the rest. The operator pays the network fees of batches in advance from the fee wallet and collects to make it up.

## Variables

A missing or wrong variable stops the service at start with its name, never its value. An empty value counts as unset. With [the console](#the-console), many of these can also be changed while the service runs.

| Variable | Needed | What it is |
| --- | --- | --- |
| `CARDANO_NETWORK` | yes | `preprod`. Nothing else is accepted. |
| `HYDRA_NODE_URL` | yes | The head's node: `ws://`, `wss://`, `http://` or `https://`. |
| `HYDRA_NODE_TOKEN` | yes, secret | A token of the node with full rights. |
| `L1_API_URL` | yes | A Blockfrost-compatible API of preprod, with `/api/v0` if the provider has it in its paths. |
| `L1_API_KEY` | yes, secret | Its key, sent as `project_id`. |
| `BATCHER_SIGNING_KEY` | yes, secret | The batcher's key: bech32, a cardano-cli key file (its JSON or `cborHex`), or 64 hex characters. |
| `OPERATOR_KEY_HASH` | yes | 56 hex characters. It may not be the batcher's. |
| `DEPOSIT_FEE_LOVELACE` | yes | The fee of one deposit. 1500000 (1.5 ADA) is the default the design suggests. |
| `L1_REQUESTS_PER_SECOND` | no | 4. |
| `MAX_DEPOSIT_LOVELACE` | no | The largest deposit, 500000000 (500 ADA). At least 3 ADA. |
| `PAUSE_BELOW_LOVELACE` | no | No new deposits below this much in the fee wallet. 10 ADA and the fees of a full batch of 20: 40000000 with the fee above. |
| `WARN_BELOW_LOVELACE` | no | The operator is warned below this much. 1.5 times the level above: 60000000. |
| `NODE_WALLET_PAUSE_BELOW_LOVELACE` | no | No new deposits below this much in the node's wallet, 10000000. |
| `NODE_WALLET_WARN_BELOW_LOVELACE` | no | The operator is warned below this much, 30000000. |
| `WITHDRAWALS_PER_DAY` | no | Withdrawals of one key in 24 hours, 10. A withdrawal over it waits. |
| `HEAD_COLLATERAL_LOVELACE` | no | The collateral the service puts into the head from the fee wallet, 3000000 (3 ADA). At least 3 ADA, or `0` to do it yourself. |
| `WITHDRAWAL_BATCHES_BURST` | no | Withdrawal batches the head may make at once, 6. |
| `WITHDRAWAL_BATCH_REFILL_SECONDS` | no | Seconds until it may make one more, 300. Orders that are on L1 are batched once per this period. |
| `DEPOSIT_STALL_SECONDS` | no | A deposit batch the head has not taken this long after its activation is stalled, 600. It is followed to its end while the next one runs; with two stalled, deposits pause. |
| `DEPOSIT_WINDOW_SECONDS` | no | How long after the upper bound of a batch the head has to take it, 3600; never less than the contract's `min_lock`. A shorter window recovers a deposit the head missed sooner. |
| `CONFIRMATION_BLOCKS` | no | Blocks on top of a transaction of the batcher before it is taken for settled, 3. |
| `SCRIPT_REFERENCE` | no | `txHash#index` of the reference script. Without it the service publishes one itself from the fee wallet. |
| `BATCHER_BLUEPRINT`, `BATCHER_PARAMS` | no | The compiled validator and its parameters, `contracts/plutus.json` and `contracts/preprod.json`. |
| `CONTROL_PLANE_KEY_ID`, `CONTROL_PLANE_SECRET` | HydraOne only | The key the HydraOne portal signs the admin API with (secret: at least 16 characters). Without them the admin API answers 404, and every game and origin may deposit. |
| `HYDRAONE_WEBHOOK_URL`, `HYDRAONE_WEBHOOK_KEY_ID`, `HYDRAONE_WEBHOOK_SECRET` | HydraOne only | Where finished transfers are reported (`https://`), and the credential for it. Without them nothing is sent. |
| `TRUSTED_PROXY_HEADER` | no | The header a proxy in front writes the client's address into; its last entry is used. `none` trusts nothing. The service trusts nothing unless told; `docker-compose.yml` sets `x-forwarded-for` for Coolify's proxy. With Cloudflare in front, see above. Never set it without a proxy that writes the header. |
| `RATE_LIMIT_IP_PER_MINUTE` | no | Requests of one client address, 300. |
| `RATE_LIMIT_ADDRESS_PER_MINUTE` | no | Deposits, and separately withdrawals, one client may have built for one wallet, 10. |
| `SWAGGER_ENABLED` | no | `true` serves the API documentation at `/docs`, `false` does not. Unset: off with `NODE_ENV=production`, which the image sets, and on otherwise. |
| `ADMIN_PASSWORD` | no, secret | Opens [the console](#the-console) at `/admin`, at least 16 characters. Without it `/admin` answers 404. |
| `SETTINGS_FROM_ENV` | no | `true` leaves out every setting saved on the console. |
| `CONSOLE_ALLOWED_ORIGINS` | no | Origins [the console](#the-console) may point the head, the L1 API and the webhook at, beside those of their own variables. Separated by commas. |
| `PORT`, `DATA_DIR` | no | 3000 and `./data` (`/data` in the image). |

`fees collect` reads `CARDANO_NETWORK`, `L1_API_URL`, `L1_API_KEY`, `L1_REQUESTS_PER_SECOND`, `BATCHER_BLUEPRINT`, `BATCHER_PARAMS` and `OPERATOR_SIGNING_KEY`, the operator's key itself, which the service never reads.

`HYDRA_NODE_URL` and `L1_API_URL` may be without TLS, for a node or API on the same Docker network. The token or key then crosses that network in the clear, and the service says so once at start when the host is not the machine itself.

Each secret can come from a file instead: `HYDRA_NODE_TOKEN_FILE`, `L1_API_KEY_FILE`, `BATCHER_SIGNING_KEY_FILE`, `OPERATOR_SIGNING_KEY_FILE`, `CONTROL_PLANE_SECRET_FILE`, `HYDRAONE_WEBHOOK_SECRET_FILE`, `ADMIN_PASSWORD_FILE`. `docker-compose.yml` insists on the plain variables, so files are for `docker run` or a compose file of your own.

## Operating it

**Health.** `GET /healthz` answers 200 `{"status":"ok","active":true}` while the process lives. A closed head or an empty fee wallet does not fail it, so that the container is not restarted over them. `active: false` means another process holds the lease: this one then serves only `/healthz` and answers 503 to everything else.

**State.** `GET /v1/info` says whether deposits are paused. With the HydraOne connection, the signed `GET /v1/admin/status` also gives the head's status, the balances of the fee wallet and the fee pot, the running batch and warnings.

**When deposits are paused.** The batcher stops taking new deposits when the fee wallet or the node's wallet is below its limit, the node is not in sync, the head is not `Open`, the node's deposit period does not fit the contract, the head's `utxoCostPerByte` is below L1's, the head [charges fees](#the-heads-parameters-no-fees), or two deposit batches are stalled. Withdrawals and refunds are still accepted, except by a head that charges fees. The logs and, if connected, the warnings of the status say which. Nothing needs to be done for players whose orders are waiting.

**Collateral in the head.** While it is missing, withdrawals wait and the warnings of the status say `head-collateral`: that it is on its way, or that the fee wallet is too low to send it, in which case nothing is done until it is topped up. It is one deposit order for the batcher's own address, batched like any other, with no game, no history and no report to HydraOne. Never a second one while one is on its way, also after a restart or a lost database: the chain is read first, and a new database waits a few minutes for what the old one may have sent. A new head gets its own. An order that no batch took in time, because the head closed first, comes back to the fee wallet after `refund_after`. With `HEAD_COLLATERAL_LOVELACE=0`, deposit at least 1 ADA to the batcher's address through `POST /v1/deposits` yourself, signed with the batcher key.

**Withdrawals in a rush.** Each withdrawal batch costs the node's wallet a decrement, and anybody who can reach the head can write an order into it. So the head has a budget: a quiet head pays out at once, and once the burst is used up orders gather into batches of 20, one per refill period, the keys with the fewest orders waiting going first. A waiting withdrawal can be taken back through `POST /v1/refunds`.

**Requests to the L1 API.** With nothing going on the service reads the script address every 30 seconds and the wallets every 5 minutes, about 3,600 requests a day. While something is under way it reads them about every 10 seconds.

**Reports to HydraOne.** A finished transfer is reported until it is accepted. No answer, 5xx, 401, 403, 404, 408, 425 and 429 are tried again, with growing delays for about 22 hours, so that a wrong secret, a drifting clock or a portal being deployed loses nothing if it is mended in that time. Any other refusal is final. While events wait or were given up, `warnings` of `/v1/admin/status` has a `WEBHOOK_DELIVERY` line with both counts and the last failure; the logs have each one.

**Refunds.** A deposit the head did not take in time is recovered by the service, to each player's own L1 wallet, with the fee paid back from the fee wallet. A deposit that no batch picked up can be taken back by its owner after `refund_after`, with a transaction from `POST /v1/refunds` that they sign. If the batcher is gone, the contract still lets the owner spend the order, but building that transaction then needs another tool, which this repository does not offer.

**The database.** A database of an earlier version is upgraded at start. The history of cycles and batches and the settings saved on the console are in it, so losing the volume loses them; the service then runs on the environment.

**Stopping and upgrading.** On `SIGTERM` the service stops taking requests, saves its state and exits within 30 seconds. A batch already sent is followed up after the restart.

## API

Swagger at `/docs` (and `/docs-json`) describes the routes and their bodies when `SWAGGER_ENABLED` allows it.

Lovelace is a string of digits in JSON, a time is ISO 8601. A deposit is at least 3 ADA, a withdrawal at least 1.6 ADA. Errors are `{ "error": { "code", "message" } }` with a message that can be shown to a player.

A deposit is made from the ADA at the player's address, the ADA held beside tokens included: UTxOs of ADA alone first, those with tokens only when these do not suffice. Every token comes back to the address in the change, and 2 ADA or more stays in an output of ADA alone, which a refund needs as collateral. UTxOs with a datum or a reference script are never spent.

| Endpoint | |
| --- | --- |
| `GET /v1/info` | Head, script address, keys, limits, fee, estimated waits, paused |
| `POST /v1/deposits` | `{ address, amount, game }`, an unsigned transaction. `amount` is what reaches the head |
| `POST /v1/withdrawals` | `{ address, amount, game }`, `amount` may be `"all"` |
| `POST /v1/refunds` | `{ ref }` |
| `POST /v1/transactions/:txId/submit` | `{ txCbor }`, the signed transaction. The same again gives the same answer |
| `GET /v1/transfers/:txId`, `GET /v1/transfers?address=` | One transfer, or a wallet's history |
| `GET /healthz` | |

`game` is optional on a batcher of your own. The console has its own API under `/admin/api`, with the types of its answers in [`src/console/contract.ts`](src/console/contract.ts).

The player API needs no token and is open to every origin, so that a page can always read why it was refused. With the HydraOne connection, a deposit whose `Origin` is not one of an enabled game's gets `403 GAME_NOT_ENABLED`. It refuses fields it does not know.

The admin API (`PUT /v1/admin/games/:slug`, `PUT /v1/admin/games`, `GET /v1/admin/games/:slug/stats`, `GET /v1/admin/status`) is signed: `X-HydraOne-Source: control-plane`, `X-HydraOne-Key-Id`, `X-HydraOne-Timestamp` (within 300 seconds) and `X-HydraOne-Signature`, which is `hex(HMAC_SHA256(secret, timestamp \n METHOD \n path \n body))` over the path and query of the request line and the exact bytes sent. A signed change is applied once. Fields the batcher does not know are ignored. A game with an older `revision` than the stored one is ignored, and a game missing from the full list is switched off.

## Development

Node 24 and pnpm. The HTTP side is NestJS 11 on Express; the core in `src/core` knows nothing of it and is given to the application behind the `BatcherCore` of `src/ports.ts`. No body parser of the framework runs: guards read the bytes, so that the admin signature covers what was sent.

```bash
pnpm install
pnpm test          # transactions against the compiled validator, the loop on a fake chain and head, HTTP
pnpm test:docker   # builds the image and runs it under compose, node and chain unreachable
pnpm lint && pnpm typecheck && pnpm build
```

**The console's page** is in `src/console-ui`: TypeScript and CSS with no framework, built by `pnpm build` into `dist/console`. Its messages are translated by their code in `src/console-ui/codes.ts`; a code without a translation shows the service's English. To work on the page against a mock of the console's API, with data that moves:

```bash
pnpm build && node test/console-mock.ts   # http://127.0.0.1:8787/admin/, password mock-password-123456
```

The mock is for development only and is not in the image.

The tests take the validator from `contracts/`; `TEST_CONTRACT_DIR=<dir with plutus.json and preprod.json>` runs them against another build. The contract has its own tests and build in [`contracts/`](contracts/).

## License

Apache-2.0
