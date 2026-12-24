# HydraOne deposit batcher

Moves players' ADA between Cardano and a Hydra head, many players at a time.

**Status: early prototype for the Cardano preprod testnet. Not audited. Do not use it with real ADA.**

- A player sends ADA to a script. The batcher gathers what is waiting into one deposit of the head.
- The script lets a batch through only if every player receives the full amount, less the fee they signed for, at their own address in the head. The batcher chooses when, not where the money goes.
- Money that no batch picked up can be taken back by its owner after a deadline.
- Withdrawals work the same way in the other direction.
- Fees stay on chain until the operator of the batcher collects them.

Once the money is in a head, players rely on whoever runs that head. The batcher does not change that.

## License

Apache-2.0
