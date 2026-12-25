//// Batches players' money into a Hydra head and back out of it.
////
//// One input of a batch (the leader) checks the whole transaction; every other
//// script input only checks that such a leader is there (`Join`). The leader
//// reads every input that carries this script, whatever its own redeemer is,
//// so nothing can be spent beside a batch without being counted by it.
////
//// Parameters, in this order:
////
//// - `hydra_deposit`: hash of the Hydra deposit validator.
//// - `min_lock`: the shortest time, in milliseconds after the upper validity
////   bound of a batch, that the head has to take the deposit. It must exceed
////   the deposit activation plus the deposit period of the head.
//// - `max_lock`: the longest time, in milliseconds after the lower validity
////   bound of a batch, that a deposit can keep money away from its owners.

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{
  Address, Credential, Inline, Pointer, Script, VerificationKey,
}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Redeemer, Spend,
  Transaction,
}

/// Every payout must be at least this much. A Hydra deposit can only be
/// recovered by reproducing each output exactly, so a payout below the minimum
/// ADA of an L1 output would lock the whole deposit for good. An output to an
/// address with a staking part needs about 0.97 ADA today, so this holds until
/// the price of a byte of the ledger doubles.
const min_payout: Int = 2_000_000

pub type Order {
  /// On L1: move this into head `head_id`, for `recipient`.
  Deposit {
    owner: VerificationKeyHash,
    recipient: Address,
    head_id: PolicyId,
    batcher: VerificationKeyHash,
    operator: VerificationKeyHash,
    fee: Int,
    refund_after: Int,
  }
  /// In the head: pay this out to `recipient` on L1. Only `batcher` may batch
  /// it; `owner` can take it back at any time.
  Withdraw {
    owner: VerificationKeyHash,
    recipient: Address,
    batcher: VerificationKeyHash,
  }
  /// The fees collected by one batcher, waiting for its operator.
  Fees { batcher: VerificationKeyHash, operator: VerificationKeyHash }
}

/// The order of the constructors is read by `Join`.
pub type Action {
  BatchDeposit
  BatchWithdraw
  Join { leader: Int }
  Refund
  CollectFees
}

/// `Commit` and `Datum` of the Hydra deposit validator.
pub type Commit {
  input: OutputReference,
  pre_serialized_output: ByteArray,
}

pub type HydraDeposit {
  head_id: PolicyId,
  deadline: Int,
  commits: List<Commit>,
}

validator batcher(hydra_deposit: ScriptHash, min_lock: Int, max_lock: Int) {
  spend(
    datum: Option<Order>,
    action: Action,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(order) = datum
    when action is {
      BatchDeposit ->
        batch_deposit(order, own_ref, self, hydra_deposit, min_lock, max_lock)
      BatchWithdraw -> batch_withdraw(order, own_ref, self)
      Join { leader } -> join(order, own_ref, self, leader)
      Refund ->
        when order is {
          Deposit { owner, refund_after, .. } -> {
            expect Finite(from) = self.validity_range.lower_bound.bound_type
            from > refund_after && list.has(self.extra_signatories, owner)
          }
          Withdraw { owner, .. } -> list.has(self.extra_signatories, owner)
          Fees { .. } -> False
        }
      CollectFees ->
        when order is {
          Fees { operator, .. } -> list.has(self.extra_signatories, operator)
          _ -> False
        }
    }
  }

  else(_) {
    fail
  }
}

fn own_credential(inputs: List<Input>, own_ref: OutputReference) -> Credential {
  expect Some(own) = transaction.find_input(inputs, own_ref)
  own.output.address.payment_credential
}

fn join(
  order: Order,
  own_ref: OutputReference,
  self: Transaction,
  leader: Int,
) -> Bool {
  expect Some(head) = list.at(self.inputs, leader)
  expect Some(redeemer) =
    pairs.get_first(self.redeemers, Spend(head.output_reference))
  let action = builtin.un_constr_data(redeemer).1st
  and {
    head.output.address.payment_credential == own_credential(
      self.inputs,
      own_ref,
    ),
    when order is {
      Withdraw { .. } -> action == 1
      _ -> action == 0
    },
  }
}

type Tally {
  total: Int,
  fees: Int,
  pot: Int,
}

fn batch_deposit(
  order: Order,
  own_ref: OutputReference,
  self: Transaction,
  hydra_deposit: ScriptHash,
  min_lock: Int,
  max_lock: Int,
) -> Bool {
  let (batcher, operator) =
    when order is {
      Deposit { batcher, operator, .. } -> (batcher, operator)
      Fees { batcher, operator } -> (batcher, operator)
      Withdraw { .. } -> fail
    }
  expect Script(own_hash) = own_credential(self.inputs, own_ref)
  expect [deposit, fund, ..] = self.outputs
  expect InlineDatum(raw) = deposit.datum
  expect HydraDeposit { head_id, deadline, commits }: HydraDeposit = raw
  expect Finite(from) = self.validity_range.lower_bound.bound_type
  // hydra-node dates a deposit at its upper validity bound, and only sees one
  // that has it.
  expect Finite(until) = self.validity_range.upper_bound.bound_type
  let tally =
    tally_deposits(
      self.inputs,
      commits,
      Script(own_hash),
      head_id,
      batcher,
      operator,
      until,
      Tally(0, 0, 0),
    )
  let fund_datum: Data = Fees { batcher, operator }
  let fund_lovelace = assets.lovelace_of(fund.value)
  and {
    list.has(self.extra_signatories, batcher),
    tally.total > 0,
    deposit.address == address.from_script(hydra_deposit),
    deposit.value == assets.from_lovelace(tally.total),
    deposit.reference_script == None,
    // Counted from the lower bound, which cannot be in the future.
    deadline <= from + max_lock,
    // Leaves the head the time to take the deposit before it expires.
    deadline >= until + min_lock,
    fund.address == address.from_script(own_hash),
    fund_lovelace >= tally.pot + tally.fees,
    fund.value == assets.from_lovelace(fund_lovelace),
    fund.datum == InlineDatum(fund_datum),
    fund.reference_script == None,
  }
}

/// Every order spent here, in the order of the inputs, is one commit of the
/// deposit: same recipient, everything except the agreed fee. Every fee pot
/// spent here belongs to the same batcher and operator.
///
/// The batcher chooses under which name each commit appears in the head, and
/// must not use the order's own reference: it is public early enough for
/// anybody to take the name in the head first, and the head then never takes
/// the batch.
fn tally_deposits(
  inputs: List<Input>,
  commits: List<Commit>,
  script: Credential,
  head: PolicyId,
  batcher: VerificationKeyHash,
  operator: VerificationKeyHash,
  until: Int,
  tally: Tally,
) -> Tally {
  when inputs is {
    [] -> {
      expect [] = commits
      tally
    }
    [Input { output, .. }, ..rest] ->
      if output.address.payment_credential == script {
        expect InlineDatum(raw) = output.datum
        expect order: Order = raw
        when order is {
          Deposit {
            recipient,
            head_id,
            batcher: its_batcher,
            operator: its_operator,
            fee,
            refund_after,
            ..
          } -> {
            // Until then only the batcher can use the order, afterwards only
            // its owner.
            expect until <= refund_after
            expect [Commit { input, pre_serialized_output }, ..others] = commits
            expect sorts_before(input, others)
            let value = assets.lovelace_of(output.value)
            let amount = value - fee
            let paid =
              Output {
                address: recipient,
                value: assets.from_lovelace(amount),
                datum: NoDatum,
                reference_script: None,
              }
            expect fee >= 0
            expect amount >= min_payout
            expect can_be_paid(recipient)
            expect head_id == head
            expect its_batcher == batcher
            expect its_operator == operator
            expect pre_serialized_output == builtin.serialise_data(paid)
            expect output.value == assets.from_lovelace(value)
            tally_deposits(
              rest,
              others,
              script,
              head,
              batcher,
              operator,
              until,
              Tally(tally.total + amount, tally.fees + fee, tally.pot),
            )
          }
          Fees { batcher: its_batcher, operator: its_operator } -> {
            expect its_batcher == batcher
            expect its_operator == operator
            tally_deposits(
              rest,
              commits,
              script,
              head,
              batcher,
              operator,
              until,
              Tally(
                tally.total,
                tally.fees,
                tally.pot + assets.lovelace_of(output.value),
              ),
            )
          }
          Withdraw { .. } -> fail
        }
      } else {
        // Another script could be satisfied by the same outputs.
        expect VerificationKey(_) = output.address.payment_credential
        tally_deposits(
          rest,
          commits,
          script,
          head,
          batcher,
          operator,
          until,
          tally,
        )
      }
  }
}

/// Transaction ids must strictly increase from one commit to the next, compared
/// as bytes. Hydra's recovery sorts the commits by name: in this order it costs
/// little and the outputs are those of the datum, in the worst order a large
/// deposit would cost more than one transaction may, and could never be
/// recovered.
fn sorts_before(name: OutputReference, later: List<Commit>) -> Bool {
  when later is {
    [next, ..] ->
      builtin.less_than_bytearray(
        name.transaction_id,
        next.input.transaction_id,
      )
    [] -> True
  }
}

/// A deposit is recovered by producing every commit as a real output, byte for
/// byte. The types alone let a datum carry an address that no output can have,
/// such as a hash of the wrong length. hydra-node would not take that deposit
/// and nothing could recover it, with everybody else's money in it.
fn can_be_paid(recipient: Address) -> Bool {
  and {
    is_hash(recipient.payment_credential),
    when recipient.stake_credential is {
      None -> True
      Some(Inline(credential)) -> is_hash(credential)
      // Pointer numbers are unbounded here and bounded on the ledger.
      Some(Pointer { .. }) -> False
    },
  }
}

fn is_hash(credential: Credential) -> Bool {
  let hash =
    when credential is {
      VerificationKey(key) -> key
      Script(script) -> script
    }
  bytearray.length(hash) == 28
}

/// Every order of the transaction names the batcher of the leader, who signs.
/// Without that anybody who can reach the head could send an order back to its
/// recipient there, and the withdrawal would never leave the head.
fn batch_withdraw(
  order: Order,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  expect Withdraw { batcher, .. } = order
  and {
    list.has(self.extra_signatories, batcher),
    pays_withdrawals(
      self.inputs,
      self.outputs,
      own_credential(self.inputs, own_ref),
      batcher,
    ),
  }
}

/// Every order spent here, in the order of the inputs, is paid by one output.
/// No other script may be spent: a Hydra recovery or fanout in the same
/// transaction could otherwise count the same output as its own payout.
fn pays_withdrawals(
  inputs: List<Input>,
  outputs: List<Output>,
  script: Credential,
  batcher: VerificationKeyHash,
) -> Bool {
  when inputs is {
    [] -> True
    [Input { output, .. }, ..rest] ->
      if output.address.payment_credential == script {
        expect InlineDatum(raw) = output.datum
        expect Withdraw { recipient, batcher: its_batcher, .. }: Order = raw
        expect its_batcher == batcher
        expect [paid, ..others] = outputs
        expect
          paid == Output {
            address: recipient,
            value: output.value,
            datum: NoDatum,
            reference_script: None,
          }
        pays_withdrawals(rest, others, script, batcher)
      } else {
        expect VerificationKey(_) = output.address.payment_credential
        pays_withdrawals(rest, outputs, script, batcher)
      }
  }
}

// ---- fixtures -------------------------------------------------------------

const own: ScriptHash =
  #"aa000000000000000000000000000000000000000000000000000000"

const hyd: ScriptHash =
  #"bb000000000000000000000000000000000000000000000000000000"

const bat: VerificationKeyHash =
  #"cc000000000000000000000000000000000000000000000000000000"

const usr: VerificationKeyHash =
  #"dd000000000000000000000000000000000000000000000000000000"

const hid: PolicyId =
  #"ee000000000000000000000000000000000000000000000000000000"

const opr: VerificationKeyHash =
  #"ff000000000000000000000000000000000000000000000000000000"

const other: VerificationKeyHash =
  #"99000000000000000000000000000000000000000000000000000000"

const tid: ByteArray =
  #"1100000000000000000000000000000000000000000000000000000000000000"

const min_lock: Int = 1_000

const max_lock: Int = 10_000

const fee: Int = 1_500_000

const paid_in: Int = 6_500_000

const paid_out: Int = 5_000_000

const pot: Int = 2_000_000

fn wallet() -> Address {
  Address(VerificationKey(usr), Some(address.Inline(VerificationKey(usr))))
}

fn staked(hash: ScriptHash) -> Address {
  Address(Script(hash), Some(address.Inline(VerificationKey(other))))
}

fn ref(i: Int) -> OutputReference {
  OutputReference { transaction_id: tid, output_index: i }
}

fn at_script(i: Int, order: Order, lovelace: Int) -> Input {
  let datum: Data = order
  Input(
    ref(i),
    Output(
      address.from_script(own),
      assets.from_lovelace(lovelace),
      InlineDatum(datum),
      None,
    ),
  )
}

fn key_input(i: Int) -> Input {
  Input(
    ref(i),
    Output(wallet(), assets.from_lovelace(9_000_000), NoDatum, None),
  )
}

fn deposit_order(
  head_id: PolicyId,
  batcher: VerificationKeyHash,
  operator: VerificationKeyHash,
  fee: Int,
) -> Order {
  Deposit {
    owner: usr,
    recipient: wallet(),
    head_id,
    batcher,
    operator,
    fee,
    refund_after: 1000,
  }
}

fn dep() -> Order {
  deposit_order(hid, bat, opr, fee)
}

fn wd() -> Order {
  Withdraw { owner: usr, recipient: wallet(), batcher: bat }
}

fn fund() -> Order {
  Fees { batcher: bat, operator: opr }
}

fn pay(q: Int) -> Output {
  Output(wallet(), assets.from_lovelace(q), NoDatum, None)
}

/// A name in the head. Its transaction id sorts as `i` does.
fn name(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: builtin.integer_to_bytearray(True, 32, i),
    output_index: 0,
  }
}

fn commit(i: Int, q: Int) -> Commit {
  Commit(name(i), builtin.serialise_data(pay(q)))
}

fn hydra_output(n: Int, commits: List<Commit>, deadline: Int) -> Output {
  let datum: Data = HydraDeposit(hid, deadline, commits)
  Output(
    address.from_script(hyd),
    assets.from_lovelace(n * paid_out),
    InlineDatum(datum),
    None,
  )
}

fn fund_output(lovelace: Int) -> Output {
  let datum: Data = fund()
  Output(
    address.from_script(own),
    assets.from_lovelace(lovelace),
    InlineDatum(datum),
    None,
  )
}

fn redeemers(
  refs: List<OutputReference>,
  lead: Action,
) -> Pairs<transaction.ScriptPurpose, Redeemer> {
  let first: Data = lead
  let rest: Data = Join { leader: 0 }
  expect [head, ..others] = refs
  [Pair(Spend(head), first), ..list.map(others, fn(r) { Pair(Spend(r), rest) })]
}

fn counting(from: Int, to: Int) -> List<Int> {
  if from > to {
    []
  } else {
    list.range(from, to)
  }
}

/// `n` deposits at inputs 0..n-1, the fee pot at input n, a batcher wallet
/// input at n+1.
fn dtx(n: Int) -> Transaction {
  let idx = counting(0, n - 1)
  let inputs =
    list.concat(
      list.map(idx, fn(i) { at_script(i, dep(), paid_in) }),
      [at_script(n, fund(), pot), key_input(n + 1)],
    )
  Transaction {
    ..transaction.placeholder,
    inputs,
    outputs: [
      hydra_output(n, list.map(idx, fn(i) { commit(i, paid_out) }), 9_000),
      fund_output(pot + n * fee),
    ],
    extra_signatories: [bat],
    validity_range: interval.between(100, 500),
    redeemers: redeemers(list.map(counting(0, n), ref), BatchDeposit),
  }
}

fn wtx(n: Int) -> Transaction {
  let idx = counting(0, n - 1)
  Transaction {
    ..transaction.placeholder,
    inputs: list.map(idx, fn(i) { at_script(i, wd(), paid_out) }),
    outputs: list.map(idx, fn(_) { pay(paid_out) }),
    extra_signatories: [bat],
    redeemers: redeemers(list.map(idx, ref), BatchWithdraw),
  }
}

fn run(order: Order, action: Action, at: Int, tx: Transaction) -> Bool {
  batcher.spend(hyd, min_lock, max_lock, Some(order), action, ref(at), tx)
}

fn lead_deposit(tx: Transaction) -> Bool {
  run(dep(), BatchDeposit, 0, tx)
}

fn lead_withdraw(tx: Transaction) -> Bool {
  run(wd(), BatchWithdraw, 0, tx)
}

fn with_input(tx: Transaction, at: Int, input: Input) -> Transaction {
  Transaction {
    ..tx,
    inputs: list.indexed_map(
      tx.inputs,
      fn(i, x) {
        if i == at {
          input
        } else {
          x
        }
      },
    ),
  }
}

fn with_hydra(tx: Transaction, f: fn(Output) -> Output) -> Transaction {
  expect [deposit, ..rest] = tx.outputs
  Transaction { ..tx, outputs: [f(deposit), ..rest] }
}

fn with_fund(tx: Transaction, f: fn(Output) -> Output) -> Transaction {
  expect [deposit, old, ..rest] = tx.outputs
  Transaction { ..tx, outputs: [deposit, f(old), ..rest] }
}

/// A batch of 3 whose first order is `order` holding `lovelace`, paid by
/// `first`.
fn first_order(order: Order, lovelace: Int, first: Commit) -> Transaction {
  let tx = with_input(dtx(3), 0, at_script(0, order, lovelace))
  with_hydra(
    tx,
    fn(o) {
      let commits = [first, commit(1, paid_out), commit(2, paid_out)]
      let datum: Data = HydraDeposit(hid, 9_000, commits)
      Output { ..o, datum: InlineDatum(datum) }
    },
  )
}

fn with_commits(commits: List<Commit>) -> Transaction {
  with_hydra(dtx(3), fn(_) { hydra_output(3, commits, 9_000) })
}

fn token() {
  assets.add(assets.from_lovelace(paid_in), hid, "junk", 1)
}

// ---- BatchDeposit ---------------------------------------------------------

test deposit_ok() {
  let tx = dtx(3)
  and {
    lead_deposit(tx),
    run(dep(), Join { leader: 0 }, 1, tx),
    run(dep(), Join { leader: 0 }, 2, tx),
    run(fund(), Join { leader: 0 }, 3, tx),
  }
}

test deposit_ok_led_by_the_fee_pot() {
  let tx = dtx(2)
  let lead: Data = BatchDeposit
  let follow: Data = Join { leader: 2 }
  let led =
    Transaction {
      ..tx,
      redeemers: [
        Pair(Spend(ref(2)), lead),
        Pair(Spend(ref(0)), follow),
        Pair(Spend(ref(1)), follow),
      ],
    }
  run(fund(), BatchDeposit, 2, led) && run(dep(), Join { leader: 2 }, 0, led)
}

test deposit_ok_without_a_pot() {
  let tx = dtx(2)
  let no_pot =
    Transaction {
      ..tx,
      inputs: list.filter(tx.inputs, fn(i) { i.output_reference != ref(2) }),
    }
  lead_deposit(with_fund(no_pot, fn(_) { fund_output(2 * fee) }))
}

test deposit_needs_the_batcher() fail {
  lead_deposit(Transaction { ..dtx(3), extra_signatories: [opr, usr] })
}

test deposit_cannot_be_led_by_a_withdrawal() fail {
  run(wd(), BatchDeposit, 0, with_input(dtx(3), 0, at_script(0, wd(), paid_in)))
}

test deposit_rejects_a_missing_commit() fail {
  lead_deposit(with_commits([commit(0, paid_out), commit(1, paid_out)]))
}

test deposit_rejects_an_extra_commit() fail {
  lead_deposit(
    with_commits(
      [
        commit(0, paid_out),
        commit(1, paid_out),
        commit(2, paid_out),
        commit(7, paid_out),
      ],
    ),
  )
}

fn named(id: ByteArray, index: Int) -> Commit {
  Commit(OutputReference(id, index), builtin.serialise_data(pay(paid_out)))
}

/// Names are the batcher's to choose: any length, any index, as long as the
/// ids increase.
test deposit_accepts_names_of_the_batchers_choosing() {
  lead_deposit(
    with_commits(
      [named(#"", -1), named(#"00", 0), named(#"0000", 99999999999999999999)],
    ),
  )
}

test deposit_rejects_equal_ids() fail {
  let id = name(0).transaction_id
  lead_deposit(with_commits([named(id, 0), named(id, 1), commit(2, paid_out)]))
}

test deposit_rejects_a_pair_of_ids_out_of_order() fail {
  lead_deposit(
    with_commits(
      [commit(0, paid_out), commit(2, paid_out), commit(1, paid_out)],
    ),
  )
}

test deposit_rejects_another_recipient() fail {
  let thief =
    Output(
      address.from_verification_key(other),
      assets.from_lovelace(paid_out),
      NoDatum,
      None,
    )
  lead_deposit(
    with_commits(
      [
        Commit(name(0), builtin.serialise_data(thief)),
        commit(1, paid_out),
        commit(2, paid_out),
      ],
    ),
  )
}

test deposit_rejects_a_short_commit() fail {
  lead_deposit(
    with_commits(
      [commit(0, paid_out - 1), commit(1, paid_out), commit(2, paid_out)],
    ),
  )
}

test deposit_rejects_a_negative_fee() fail {
  let order = deposit_order(hid, bat, opr, -1)
  lead_deposit(first_order(order, paid_out - 1, commit(0, paid_out)))
}

/// A batch of 3 whose first order pays out `amount`.
fn paying_first(amount: Int) -> Transaction {
  let tx = first_order(dep(), fee + amount, commit(0, amount))
  with_hydra(
    tx,
    fn(o) { Output { ..o, value: assets.from_lovelace(2 * paid_out + amount) } },
  )
}

test deposit_accepts_a_payout_of_two_ada() {
  lead_deposit(paying_first(2_000_000))
}

test deposit_rejects_a_payout_below_two_ada() fail {
  lead_deposit(paying_first(1_999_999))
}

test deposit_rejects_an_order_with_tokens() fail {
  let tx = dtx(3)
  expect Some(first) = list.head(tx.inputs)
  let dirty =
    Input { ..first, output: Output { ..first.output, value: token() } }
  lead_deposit(with_input(tx, 0, dirty))
}

test deposit_rejects_another_head() fail {
  let order = deposit_order(other, bat, opr, fee)
  lead_deposit(with_input(dtx(3), 1, at_script(1, order, paid_in)))
}

test deposit_rejects_another_batcher() fail {
  let order = deposit_order(hid, other, opr, fee)
  lead_deposit(with_input(dtx(3), 1, at_script(1, order, paid_in)))
}

test deposit_rejects_another_operator() fail {
  let order = deposit_order(hid, bat, other, fee)
  lead_deposit(with_input(dtx(3), 1, at_script(1, order, paid_in)))
}

test deposit_rejects_the_pot_of_another_batcher() fail {
  lead_deposit(
    with_input(
      dtx(3),
      3,
      at_script(3, Fees { batcher: other, operator: opr }, pot),
    ),
  )
}

test deposit_rejects_the_pot_of_another_operator() fail {
  lead_deposit(
    with_input(
      dtx(3),
      3,
      at_script(3, Fees { batcher: bat, operator: other }, pot),
    ),
  )
}

test deposit_rejects_a_withdrawal_in_the_batch() fail {
  lead_deposit(with_input(dtx(3), 3, at_script(3, wd(), pot)))
}

test deposit_rejects_a_foreign_script_input() fail {
  let foreign =
    Input(
      ref(4),
      Output(
        address.from_script(hyd),
        assets.from_lovelace(9_000_000),
        NoDatum,
        None,
      ),
    )
  lead_deposit(with_input(dtx(3), 4, foreign))
}

/// A stake part does not hide an order from the leader.
test deposit_counts_orders_with_a_stake_part() fail {
  let tx = dtx(3)
  expect Some(first) = list.head(tx.inputs)
  let hidden =
    Input {
      output_reference: ref(8),
      output: Output { ..first.output, address: staked(own) },
    }
  lead_deposit(Transaction { ..tx, inputs: list.push(tx.inputs, hidden) })
}

test deposit_rejects_another_script() fail {
  lead_deposit(
    with_hydra(
      dtx(3),
      fn(o) { Output { ..o, address: address.from_script(own) } },
    ),
  )
}

test deposit_rejects_a_stake_part_on_the_hydra_output() fail {
  lead_deposit(
    with_hydra(dtx(3), fn(o) { Output { ..o, address: staked(hyd) } }),
  )
}

test deposit_rejects_a_wrong_hydra_value() fail {
  lead_deposit(
    with_hydra(
      dtx(3),
      fn(o) { Output { ..o, value: assets.from_lovelace(3 * paid_out + 1) } },
    ),
  )
}

test deposit_rejects_a_reference_script_on_the_hydra_output() fail {
  lead_deposit(
    with_hydra(dtx(3), fn(o) { Output { ..o, reference_script: Some(own) } }),
  )
}

/// The fixture is valid from 100 to 500.
fn with_deadline(tx: Transaction, deadline: Int) -> Transaction {
  let commits = list.map([0, 1, 2], fn(i) { commit(i, paid_out) })
  with_hydra(tx, fn(_) { hydra_output(3, commits, deadline) })
}

test deposit_accepts_both_ends_of_the_lock() {
  and {
    lead_deposit(with_deadline(dtx(3), 500 + min_lock)),
    lead_deposit(with_deadline(dtx(3), 100 + max_lock)),
  }
}

test deposit_rejects_a_long_lock() fail {
  lead_deposit(with_deadline(dtx(3), 100 + max_lock + 1))
}

test deposit_rejects_a_short_lock() fail {
  lead_deposit(with_deadline(dtx(3), 500 + min_lock - 1))
}

/// The upper bound may be far away, so it must not extend the lock.
/// The three orders of the fixture, refundable only after `time`.
fn refundable_after(tx: Transaction, time: Int) -> Transaction {
  let order =
    Deposit {
      owner: usr,
      recipient: wallet(),
      head_id: hid,
      batcher: bat,
      operator: opr,
      fee,
      refund_after: time,
    }
  list.foldl(
    [0, 1, 2],
    tx,
    fn(i, changed) { with_input(changed, i, at_script(i, order, paid_in)) },
  )
}

test deposit_lock_counts_from_the_lower_bound() fail {
  let far =
    Transaction { ..dtx(3), validity_range: interval.between(100, 90_000) }
  lead_deposit(with_deadline(refundable_after(far, 90_000), 90_000 + min_lock))
}

/// The fixture orders are refundable after 1000.
test deposit_accepts_a_batch_that_ends_as_the_refund_opens() {
  lead_deposit(
    Transaction { ..dtx(3), validity_range: interval.between(100, 1_000) },
  )
}

test deposit_rejects_a_batch_that_may_run_after_refund_after() fail {
  lead_deposit(
    Transaction { ..dtx(3), validity_range: interval.between(100, 1_001) },
  )
}

test deposit_needs_a_lower_bound() fail {
  lead_deposit(Transaction { ..dtx(3), validity_range: interval.before(500) })
}

test deposit_needs_an_upper_bound() fail {
  lead_deposit(Transaction { ..dtx(3), validity_range: interval.after(100) })
}

test deposit_rejects_a_pot_elsewhere() fail {
  lead_deposit(
    with_fund(dtx(3), fn(o) { Output { ..o, address: staked(own) } }),
  )
}

test deposit_rejects_a_short_pot() fail {
  lead_deposit(with_fund(dtx(3), fn(_) { fund_output(pot + 3 * fee - 1) }))
}

test deposit_rejects_tokens_in_the_pot() fail {
  lead_deposit(
    with_fund(
      dtx(3),
      fn(o) { Output { ..o, value: assets.add(o.value, hid, "junk", 1) } },
    ),
  )
}

test deposit_rejects_another_pot_datum() fail {
  let datum: Data = Fees { batcher: bat, operator: bat }
  lead_deposit(
    with_fund(dtx(3), fn(o) { Output { ..o, datum: InlineDatum(datum) } }),
  )
}

test deposit_rejects_a_reference_script_on_the_pot() fail {
  lead_deposit(
    with_fund(dtx(3), fn(o) { Output { ..o, reference_script: Some(own) } }),
  )
}

test deposit_needs_a_deposit() fail {
  let tx = dtx(0)
  run(fund(), BatchDeposit, 0, tx)
}

test spend_needs_a_datum() fail {
  batcher.spend(hyd, min_lock, max_lock, None, BatchDeposit, ref(0), dtx(3))
}

// ---- recipients no output can have ----------------------------------------
// Each batch is consistent in everything but the address itself: the commit
// records exactly the output the datum asks for.

fn batched_for(recipient: Address) -> Bool {
  expect Deposit { .. } as order = dep()
  let datum: Data = order
  let fields = builtin.un_constr_data(datum).2nd
  let address: Data = recipient
  let moved: Data =
    builtin.constr_data(
      0,
      [
        builtin.head_list(fields),
        address,
        ..builtin.tail_list(builtin.tail_list(fields))
      ],
    )
  let paid = Output(recipient, assets.from_lovelace(paid_out), NoDatum, None)
  let tx = with_datum(dtx(3), 0, moved)
  lead_deposit(
    with_commits_on(
      tx,
      [
        Commit(name(0), builtin.serialise_data(paid)),
        commit(1, paid_out),
        commit(2, paid_out),
      ],
    ),
  )
}

fn with_datum(tx: Transaction, at: Int, datum: Data) -> Transaction {
  expect Some(input) = list.at(tx.inputs, at)
  let changed =
    Input {
      ..input,
      output: Output { ..input.output, datum: InlineDatum(datum) },
    }
  with_input(tx, at, changed)
}

fn with_commits_on(tx: Transaction, commits: List<Commit>) -> Transaction {
  with_hydra(tx, fn(_) { hydra_output(3, commits, 9_000) })
}

fn key(hash: ByteArray) -> Address {
  address.from_verification_key(hash)
}

test deposit_accepts_a_script_recipient() {
  batched_for(address.from_script(other))
}

test deposit_rejects_a_payment_hash_of_the_wrong_length() fail {
  batched_for(key(#"00"))
}

test deposit_rejects_a_stake_hash_of_the_wrong_length() fail {
  batched_for(
    Address(VerificationKey(usr), Some(address.Inline(VerificationKey(#"00")))),
  )
}

test deposit_rejects_a_stake_pointer() fail {
  batched_for(Address(VerificationKey(usr), Some(address.Pointer(1, 1, 1))))
}

// ---- datums of another shape ----------------------------------------------

/// The datum of the first order with its fields passed through `change`.
fn reshaped(change: fn(List<Data>) -> List<Data>) -> Transaction {
  let datum: Data = dep()
  let parts = builtin.un_constr_data(datum)
  with_datum(dtx(3), 0, builtin.constr_data(parts.1st, change(parts.2nd)))
}

test deposit_accepts_the_datum_it_rebuilds() {
  run(fund(), BatchDeposit, 3, reshaped(fn(fields) { fields }))
}

test deposit_rejects_a_datum_with_an_extra_field() fail {
  run(
    fund(),
    BatchDeposit,
    3,
    reshaped(fn(fields) { list.push(fields, builtin.i_data(0)) }),
  )
}

test deposit_rejects_a_datum_with_a_missing_field() fail {
  run(fund(), BatchDeposit, 3, reshaped(fn(fields) { list.take(fields, 6) }))
}

/// Extra fields inside the address would end up in the commit, where no output
/// could reproduce them.
test deposit_rejects_an_extra_field_inside_the_recipient() fail {
  let address: Data = wallet()
  let parts = builtin.un_constr_data(address)
  let longer =
    builtin.constr_data(parts.1st, list.concat(parts.2nd, [builtin.i_data(0)]))
  run(
    fund(),
    BatchDeposit,
    3,
    reshaped(
      fn(fields) {
        [
          builtin.head_list(fields),
          longer,
          ..builtin.tail_list(builtin.tail_list(fields))
        ]
      },
    ),
  )
}

test deposit_rejects_an_order_with_a_datum_hash() fail {
  let tx = dtx(3)
  expect Some(first) = list.head(tx.inputs)
  let hashed =
    Input {
      ..first,
      output: Output { ..first.output, datum: transaction.DatumHash(tid) },
    }
  run(fund(), BatchDeposit, 3, with_input(tx, 0, hashed))
}

// ---- the Hydra datum, field by field --------------------------------------
// hydra-node and its validator would not read a datum with anything added, so
// the whole deposit would be stuck.

fn hydra_raw(datum: Data) -> Transaction {
  with_hydra(dtx(3), fn(o) { Output { ..o, datum: InlineDatum(datum) } })
}

fn grown(d: Data) -> Data {
  let parts = builtin.un_constr_data(d)
  builtin.constr_data(parts.1st, list.concat(parts.2nd, [builtin.i_data(0)]))
}

fn commits3() -> List<Commit> {
  [commit(0, paid_out), commit(1, paid_out), commit(2, paid_out)]
}

fn deposit_data(commits: Data) -> Data {
  builtin.constr_data(0, [builtin.b_data(hid), builtin.i_data(9_000), commits])
}

/// The first commit passed through `change`.
fn with_first_commit(change: fn(Data) -> Data) -> Transaction {
  let commits: Data = commits3()
  expect [first, ..rest] = builtin.un_list_data(commits)
  hydra_raw(deposit_data(builtin.list_data([change(first), ..rest])))
}

test deposit_accepts_a_hydra_datum_built_by_hand() {
  lead_deposit(with_first_commit(fn(c) { c }))
}

test deposit_rejects_an_extra_field_in_the_hydra_datum() fail {
  let commits: Data = commits3()
  lead_deposit(hydra_raw(grown(deposit_data(commits))))
}

test deposit_rejects_another_constructor_for_the_hydra_datum() fail {
  let commits: Data = commits3()
  lead_deposit(
    hydra_raw(
      builtin.constr_data(
        1,
        [builtin.b_data(hid), builtin.i_data(9_000), commits],
      ),
    ),
  )
}

test deposit_rejects_an_extra_field_in_a_commit() fail {
  lead_deposit(with_first_commit(grown))
}

test deposit_rejects_another_constructor_for_a_commit() fail {
  lead_deposit(
    with_first_commit(
      fn(c) { builtin.constr_data(1, builtin.un_constr_data(c).2nd) },
    ),
  )
}

test deposit_rejects_an_extra_field_in_the_name_of_a_commit() fail {
  lead_deposit(
    with_first_commit(
      fn(c) {
        let parts = builtin.un_constr_data(c)
        expect [reference, bytes] = parts.2nd
        builtin.constr_data(parts.1st, [grown(reference), bytes])
      },
    ),
  )
}

// ---- left to the service --------------------------------------------------
// The contract lets these through. They are here so that a change in any of
// them is noticed.

fn change_output(
  tx: Transaction,
  at: Int,
  f: fn(Output) -> Output,
) -> Transaction {
  expect Some(input) = list.at(tx.inputs, at)
  with_input(tx, at, Input { ..input, output: f(input.output) })
}

test an_order_with_a_reference_script_is_batched() {
  lead_deposit(
    change_output(
      dtx(3),
      1,
      fn(o) { Output { ..o, reference_script: Some(other) } },
    ),
  )
}

test a_withdrawal_of_one_lovelace_is_paid() {
  let tx = wtx(1)
  lead_withdraw(
    Transaction { ..tx, inputs: [at_script(0, wd(), 1)], outputs: [pay(1)] },
  )
}

test a_withdrawal_batch_needs_no_validity_bound() {
  lead_withdraw(Transaction { ..wtx(3), validity_range: interval.everything })
}

test a_batch_may_mint_beside() {
  lead_deposit(
    Transaction { ..dtx(3), mint: assets.from_asset(hid, "HydraHeadV2", 1) },
  )
}

test tokens_in_a_fee_pot_leave_with_the_batcher() {
  lead_deposit(
    change_output(
      dtx(3),
      3,
      fn(o) { Output { ..o, value: assets.add(o.value, hid, "junk", 1) } },
    ),
  )
}

test a_second_hydra_output_is_not_counted() {
  let tx = dtx(3)
  lead_deposit(
    Transaction {
      ..tx,
      outputs: list.concat(tx.outputs, [hydra_output(3, commits3(), 9_000)]),
    },
  )
}

// ---- mixing ---------------------------------------------------------------

/// Signing a refund does not take an order out of a batch it is spent in.
test deposit_counts_an_order_refunded_beside_it() fail {
  let tx = dtx(3)
  lead_deposit(
    with_hydra(
      Transaction { ..tx, extra_signatories: [bat, usr] },
      fn(_) {
        hydra_output(2, [commit(1, paid_out), commit(2, paid_out)], 9_000)
      },
    ),
  )
}

test join_rejects_a_negative_index() fail {
  run(dep(), Join { leader: -1 }, 1, dtx(3))
}

/// A reference input is not spent, so it cannot stand behind a commit.
test deposit_rejects_a_commit_for_a_reference_input() fail {
  let tx = dtx(3)
  expect Some(first) = list.head(tx.inputs)
  lead_deposit_at(
    1,
    Transaction {
      ..tx,
      inputs: list.drop(tx.inputs, 1),
      reference_inputs: [first],
    },
  )
}

fn lead_deposit_at(at: Int, tx: Transaction) -> Bool {
  run(dep(), BatchDeposit, at, tx)
}

/// The leader counts a fee pot whatever its redeemer says, so collecting it
/// beside a batch still leaves the fees to be put back.
test deposit_counts_a_pot_collected_beside_it() fail {
  let lead: Data = BatchDeposit
  let collect: Data = CollectFees
  let follow: Data = Join { leader: 0 }
  let tx = dtx(2)
  lead_deposit(
    with_fund(
      Transaction {
        ..tx,
        redeemers: [
          Pair(Spend(ref(0)), lead),
          Pair(Spend(ref(1)), follow),
          Pair(Spend(ref(2)), collect),
        ],
        extra_signatories: [bat, opr],
      },
      fn(_) { fund_output(2 * fee) },
    ),
  )
}

test two_leaders_each_check_the_whole_batch() {
  let tx = dtx(2)
  lead_deposit(tx) && lead_deposit_at(1, tx)
}

// ---- BatchWithdraw --------------------------------------------------------

test withdraw_ok() {
  let tx = wtx(3)
  lead_withdraw(tx) && run(wd(), Join { leader: 0 }, 2, tx)
}

test withdraw_needs_the_batcher() fail {
  lead_withdraw(Transaction { ..wtx(3), extra_signatories: [usr] })
}

test withdraw_rejects_an_order_of_another_batcher() fail {
  let theirs = Withdraw { owner: usr, recipient: wallet(), batcher: other }
  let tx = with_input(wtx(3), 1, at_script(1, theirs, paid_out))
  lead_withdraw(Transaction { ..tx, extra_signatories: [bat, other] })
}

test withdraw_cannot_be_led_by_a_fee_pot() fail {
  run(
    fund(),
    BatchWithdraw,
    0,
    with_input(wtx(3), 0, at_script(0, fund(), paid_out)),
  )
}

test withdraw_rejects_a_short_payout() fail {
  let tx = wtx(3)
  lead_withdraw(
    Transaction {
      ..tx,
      outputs: [pay(paid_out), pay(paid_out - 1), pay(paid_out)],
    },
  )
}

test withdraw_rejects_another_address() fail {
  let thief =
    Output { ..pay(paid_out), address: address.from_verification_key(other) }
  lead_withdraw(
    Transaction { ..wtx(3), outputs: [pay(paid_out), thief, pay(paid_out)] },
  )
}

/// Two orders cannot both count the same output.
test withdraw_rejects_a_missing_output() fail {
  lead_withdraw(
    Transaction { ..wtx(3), outputs: [pay(paid_out), pay(paid_out)] },
  )
}

test withdraw_matches_in_input_order() fail {
  let bigger = at_script(1, wd(), paid_out + 1)
  let tx = with_input(wtx(2), 1, bigger)
  lead_withdraw(
    Transaction { ..tx, outputs: [pay(paid_out + 1), pay(paid_out)] },
  )
}

test withdraw_rejects_a_datum_on_the_payout() fail {
  let tagged = Output { ..pay(paid_out), datum: InlineDatum(ref(0)) }
  lead_withdraw(Transaction { ..wtx(1), outputs: [tagged] })
}

test withdraw_rejects_a_reference_script_on_the_payout() fail {
  let loaded = Output { ..pay(paid_out), reference_script: Some(own) }
  lead_withdraw(Transaction { ..wtx(1), outputs: [loaded] })
}

test withdraw_rejects_a_deposit_in_the_batch() fail {
  lead_withdraw(with_input(wtx(3), 1, at_script(1, dep(), paid_out)))
}

test withdraw_rejects_a_fee_pot_in_the_batch() fail {
  lead_withdraw(with_input(wtx(3), 1, at_script(1, fund(), paid_out)))
}

test withdraw_rejects_a_foreign_script_input() fail {
  let tx = wtx(2)
  let foreign =
    Input(
      ref(4),
      Output(
        address.from_script(hyd),
        assets.from_lovelace(paid_out),
        NoDatum,
        None,
      ),
    )
  lead_withdraw(Transaction { ..tx, inputs: list.push(tx.inputs, foreign) })
}

// ---- Join -----------------------------------------------------------------

test join_needs_a_leader_of_this_script() fail {
  let tx = dtx(2)
  let fake =
    Input(
      ref(0),
      Output(address.from_script(hyd), assets.from_lovelace(1), NoDatum, None),
    )
  run(dep(), Join { leader: 0 }, 1, with_input(tx, 0, fake))
}

test join_needs_a_batching_leader() fail {
  let tx = dtx(2)
  run(
    dep(),
    Join { leader: 0 },
    1,
    Transaction { ..tx, redeemers: redeemers([ref(0), ref(1), ref(2)], Refund) },
  )
}

test join_cannot_follow_itself() fail {
  let tx = dtx(2)
  run(dep(), Join { leader: 1 }, 1, tx)
}

test join_needs_an_existing_leader() fail {
  run(dep(), Join { leader: 9 }, 1, dtx(2))
}

test join_of_a_withdrawal_needs_a_withdrawal_batch() fail {
  run(wd(), Join { leader: 0 }, 1, dtx(2))
}

test join_of_a_deposit_needs_a_deposit_batch() fail {
  run(dep(), Join { leader: 0 }, 1, wtx(2))
}

test join_of_a_fee_pot_needs_a_deposit_batch() fail {
  run(fund(), Join { leader: 0 }, 1, wtx(2))
}

// ---- Refund and CollectFees -----------------------------------------------

fn signed(who: VerificationKeyHash, after: Int) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [at_script(0, dep(), paid_in)],
    extra_signatories: [who],
    validity_range: interval.after(after),
  }
}

test refund_ok() {
  run(dep(), Refund, 0, signed(usr, 1001))
}

test refund_is_not_early() fail {
  run(dep(), Refund, 0, signed(usr, 1000))
}

test refund_needs_a_lower_bound() fail {
  run(
    dep(),
    Refund,
    0,
    Transaction { ..signed(usr, 1001), validity_range: interval.everything },
  )
}

test refund_needs_the_owner() fail {
  run(dep(), Refund, 0, signed(bat, 1001))
}

test refund_of_a_withdrawal_any_time() {
  run(wd(), Refund, 0, signed(usr, 0))
}

test refund_of_a_withdrawal_needs_the_owner() fail {
  run(wd(), Refund, 0, signed(bat, 0))
}

test fee_pot_cannot_be_refunded() fail {
  run(fund(), Refund, 0, signed(opr, 1001))
}

test collect_ok() {
  run(fund(), CollectFees, 0, signed(opr, 0))
}

test collect_is_not_for_the_batcher() fail {
  run(fund(), CollectFees, 0, signed(bat, 0))
}

test collect_is_not_for_deposits() fail {
  run(dep(), CollectFees, 0, signed(opr, 0))
}

test collect_is_not_for_withdrawals() fail {
  run(wd(), CollectFees, 0, signed(opr, 0))
}

// ---- largest batches -------------------------------------------------------
// The sizes that fit one transaction on preprod; test/limits.test.mjs measures
// them on the whole transaction.

test largest_deposit_batch() {
  let tx = dtx(53)
  lead_deposit(tx) && run(dep(), Join { leader: 0 }, 52, tx) && run(
    fund(),
    Join { leader: 0 },
    53,
    tx,
  )
}

test largest_withdrawal_batch() {
  let tx = wtx(67)
  lead_withdraw(tx) && run(wd(), Join { leader: 0 }, 66, tx)
}
