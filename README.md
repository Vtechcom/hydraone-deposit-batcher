# HydraOne deposit batcher

Moves players' ADA between Cardano and a Hydra head, many players at a time.

**Status: not released. An early prototype for the Cardano preprod testnet only. Not audited. Do not use it with real ADA.**

The batching core (chain, head, transactions) is being written apart. In this tree the HTTP side runs against a clearly named development stub, which moves no money and does not start with `NODE_ENV=production`. What this file says about batching, refunds and fees describes the design the core follows.

## What it does

- A player sends ADA to a script. The batcher gathers what is waiting into one deposit of the head.
- The script lets a batch through only if every player receives the full amount, less the fee they signed for, at their own address in the head. The batcher chooses when, not where the money goes.
- Money that no batch picked up can be taken back by its owner after a deadline.
- Withdrawals work the same way in the other direction.
- Fees stay on chain until the operator of the batcher collects them.

## Who has to be trusted for what

The batcher does not hold players' money while they deposit. **Once the money is in a head, players have to trust whoever runs that head.** This is not a system without trust.

| What goes wrong | What happens |
| --- | --- |
| The batcher stops | An order not yet batched: the player takes it back after `refund_after` (60 minutes by default). Already batched: the node still takes it into the head, or it is recovered after the deadline. |
| The batcher's key leaks | Whoever holds it can make batches, but the money still goes only to the head and the recipients written in the orders, and fees go to the fee pot. The damage: delay, the ADA in the fee wallet, and the deposit fees of orders that then miss the head. Collecting fees needs another key. |
| The batcher's API is taken over | It can hand a player a wrong transaction to sign. A client must read a transaction before signing it; the payment template of the HydraOne devkit is built to. |
| The operator of the head is dishonest | **Players can lose money.** A head with one party is signed by one party. The batcher changes nothing about this. |

The script of the batcher is in [`contracts/`](contracts/). It enforces the rules above on chain. Two promises are the service's and not the contract's: that a deposit which misses the head is recovered without the player doing anything, and that its fee is paid back from the fee wallet.

With the HydraOne connection, deposits are limited to games the HydraOne portal has switched on, from those games' own origins. That sorts and limits requests; it is not what protects money, since a tool outside a browser can send any `Origin`. Withdrawals and refunds are never refused because of a game.

## Running your own

A studio can run its own batcher next to its own head, from the same image. Its fees are then its own.

You need:

- A Hydra head on preprod, and a token of its node with full rights. The head runs with `--deposit-activation 10` and `--deposit-period 300`.
- A Blockfrost-compatible API of preprod.
- Two keys. The **batcher** key lives on the server: it signs batches and pays their fees. The **operator** key collects the fees: only its hash goes to the server, never the key.
- ADA for the batcher: about 200 tADA in its L1 wallet (by default a warning below 60, and no new deposits below 40), and one ADA-only UTxO of at least 1 ADA in the head as collateral. The collateral is not spent. The wallet also publishes the contract's reference script once, which holds about 16 ADA, unless `SCRIPT_REFERENCE` names one.

```bash
cp .env.example .env   # fill it in
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build -d
curl http://127.0.0.1:3000/healthz
```

The second file publishes the port on this machine only (`BATCHER_PORT`, 3000). To serve players, put a proxy with TLS in front.

### On Coolify

Choose the build pack **Docker Compose**, not Dockerfile: Compose stops the old container before it starts the new one, and two batchers with one key would spend the same outputs. Set the variables in the application, point a domain at port 3000 of the service `batcher`, and keep one copy. Do not publish a port.

**With Cloudflare in front.** The proxy of Coolify then sees Cloudflare, so the last entry of `X-Forwarded-For` is Cloudflare's and all players would share one rate limit. Set `TRUSTED_PROXY_HEADER=cf-connecting-ip`. This is only safe when the server cannot be reached around Cloudflare (a firewall that admits only Cloudflare's addresses, or a tunnel); otherwise anyone can write that header and be a new client with every request.

The image builds on amd64 and arm64. Data is in the volume `batcher-data` at `/data`. If it is lost, what is waiting is read again from the chain, and the list of games comes again from the HydraOne portal; only past history is gone.

## Variables

A missing or wrong variable stops the service at start with its name, never its value. An empty value counts as unset.

| Variable | Needed | What it is |
| --- | --- | --- |
| `CARDANO_NETWORK` | yes | `preprod`. Nothing else is accepted. |
| `HYDRA_NODE_URL` | yes | The head's node: `ws://`, `wss://`, `http://` or `https://`. |
| `HYDRA_NODE_TOKEN` | yes, secret | A token of the node with full rights. |
| `L1_API_URL` | yes | A Blockfrost-compatible API of preprod. |
| `L1_API_KEY` | yes, secret | Its key. |
| `BATCHER_SIGNING_KEY` | yes, secret | The batcher's key: bech32, a cardano-cli key file (its JSON or `cborHex`), or 64 hex characters. |
| `OPERATOR_KEY_HASH` | yes | 56 hex characters. |
| `DEPOSIT_FEE_LOVELACE` | yes | The fee of one deposit. 1500000 (1.5 ADA) is the default the design suggests. |
| `MAX_DEPOSIT_LOVELACE` | no | The largest deposit, 500000000 (500 ADA). At least 3 ADA. |
| `PAUSE_BELOW_LOVELACE` | no | No new deposits below this much in the fee wallet. 10 ADA and the fees of a full batch of 20: 40000000 with the fee above. |
| `WARN_BELOW_LOVELACE` | no | The operator is warned below this much. 1.5 times the level above: 60000000. |
| `WITHDRAWALS_PER_DAY` | no | Withdrawals of one owner in 24 hours, 10. A withdrawal over it waits. |
| `SCRIPT_REFERENCE` | no | `txHash#index` of the reference script. Without it the service publishes one itself from the fee wallet. |
| `CONTROL_PLANE_KEY_ID`, `CONTROL_PLANE_SECRET` | HydraOne only | The key the HydraOne portal signs the admin API with (secret: at least 16 characters). Without them the admin API answers 404, and every game and origin may deposit. |
| `HYDRAONE_WEBHOOK_URL`, `HYDRAONE_WEBHOOK_KEY_ID`, `HYDRAONE_WEBHOOK_SECRET` | HydraOne only | Where finished transfers are reported (`https://`), and the credential for it. Without them nothing is sent. |
| `TRUSTED_PROXY_HEADER` | no | The header a proxy in front writes the client's address into; its last entry is used. `none` trusts nothing. The service trusts nothing unless told; `docker-compose.yml` sets `x-forwarded-for` for Coolify's proxy. With Cloudflare in front, see above. Never set it without a proxy that writes the header. |
| `RATE_LIMIT_IP_PER_MINUTE` | no | Requests of one client address, 300. |
| `RATE_LIMIT_ADDRESS_PER_MINUTE` | no | Deposits, and separately withdrawals, one client may have built for one wallet, 10. |
| `PORT`, `DATA_DIR` | no | 3000 and `./data` (`/data` in the image). |

`HYDRA_NODE_URL` and `L1_API_URL` may be without TLS, for a node or API on the same Docker network. The token or key then crosses that network in the clear, and the service says so once at start when the host is not the machine itself.

Each secret can come from a file instead: `HYDRA_NODE_TOKEN_FILE`, `L1_API_KEY_FILE`, `BATCHER_SIGNING_KEY_FILE`, `CONTROL_PLANE_SECRET_FILE`, `HYDRAONE_WEBHOOK_SECRET_FILE`. `docker-compose.yml` insists on the plain variables, so files are for `docker run` or a compose file of your own.

## Operating it

**Health.** `GET /healthz` answers 200 `{"status":"ok","active":true}` while the process lives. A closed head or an empty fee wallet does not fail it, so that the container is not restarted over them. `active: false` means another process holds the lease: this one then serves only `/healthz` and answers 503 to everything else.

**State.** `GET /v1/info` says whether deposits are paused. With the HydraOne connection, the signed `GET /v1/admin/status` also gives the head's status, the balances of the fee wallet and the fee pot, the running batch and warnings.

**When deposits are paused.** The batcher stops taking new deposits when the fee wallet is below `PAUSE_BELOW_LOVELACE`, the node is not in sync, or the head is not `Open`. Withdrawals and refunds are still accepted. Look at the logs and, if connected, the status: top up the fee wallet, or bring the node or the head back. Nothing needs to be done for players whose orders are waiting.

**Reports to HydraOne.** A finished transfer is reported until it is accepted. No answer, 5xx, 401, 403, 404, 408, 425 and 429 are tried again, with growing delays for about 22 hours, so that a wrong secret, a drifting clock or a portal being deployed loses nothing if it is mended in that time. Any other refusal is final. While events wait or were given up, `warnings` of `/v1/admin/status` has a `WEBHOOK_DELIVERY` line with both counts and the last failure; the logs have each one.

**Refunds.** A deposit the head did not take in time is recovered by the service, to each player's own L1 wallet, with the fee paid back from the fee wallet. A deposit that no batch picked up can be taken back by its owner after `refund_after`, with a transaction from `POST /v1/refunds` that they sign. If the batcher is gone, the contract still lets the owner spend the order, but building that transaction then needs another tool, which this repository does not offer.

**Collecting fees.** Fees add up in one output at the script, marked with the batcher's and the operator's key hashes. Only the operator key can spend it, so it is done on the operator's own machine with that key, never on the server. The command for it (`fees collect`) comes with the core and is not in this tree yet. The operator pays the network fees of batches in advance from the fee wallet and collects to make it up.

**Stopping and upgrading.** On `SIGTERM` the service stops taking requests, saves its state and exits within 30 seconds. A batch already sent is followed up after the restart.

## API

Lovelace is a string of digits in JSON, a time is ISO 8601. Errors are `{ "error": { "code", "message" } }` with a message that can be shown to a player.

| Endpoint | |
| --- | --- |
| `GET /v1/info` | Head, script address, keys, limits, fee, estimated waits, paused |
| `POST /v1/deposits` | `{ address, amount, game }`, an unsigned transaction. `amount` is what reaches the head |
| `POST /v1/withdrawals` | `{ address, amount, game }`, `amount` may be `"all"` |
| `POST /v1/refunds` | `{ ref }` |
| `POST /v1/transactions/:txId/submit` | `{ txCbor }`, the signed transaction. The same again gives the same answer |
| `GET /v1/transfers/:txId`, `GET /v1/transfers?address=` | One transfer, or a wallet's history |
| `GET /healthz` | |

`game` is optional on a batcher of your own. The player API needs no token and is open to every origin, so that a page can always read why it was refused. With the HydraOne connection, a deposit whose `Origin` is not one of an enabled game's gets `403 GAME_NOT_ENABLED`. It refuses fields it does not know.

The admin API (`PUT /v1/admin/games/:slug`, `PUT /v1/admin/games`, `GET /v1/admin/games/:slug/stats`, `GET /v1/admin/status`) is signed: `X-HydraOne-Source: control-plane`, `X-HydraOne-Key-Id`, `X-HydraOne-Timestamp` (within 300 seconds) and `X-HydraOne-Signature`, which is `hex(HMAC_SHA256(secret, timestamp \n METHOD \n path \n body))` over the path and query of the request line and the exact bytes sent. A signed change is applied once. Fields the batcher does not know are ignored. A game with an older `revision` than the stored one is ignored, and a game missing from the full list is switched off.

## Development

Node 24 and pnpm.

```bash
pnpm install
pnpm test          # unit and HTTP tests against a fake core
pnpm test:docker   # builds the image and runs it under compose
pnpm lint && pnpm typecheck && pnpm build
```

## License

Apache-2.0
