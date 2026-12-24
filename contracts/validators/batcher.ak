//// Batches players' money into a Hydra head and back out of it.
////
//// One input of a batch (the leader) checks the whole transaction; every other
//// script input only checks that such a leader is there (`Join`).

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Redeemer, Spend,
  Transaction,
}

/// Every payout must be at least this much. A Hydra deposit can only be
/// recovered by reproducing each output exactly, so a payout below the minimum
/// ADA of an L1 output would lock the whole deposit for good.
const min_payout: Int = 1_000_000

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
  /// In the head: pay this out to `recipient` on L1.
  Withdraw { owner: VerificationKeyHash, recipient: Address }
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

validator batcher(hydra_deposit: ScriptHash, max_lock: Int) {
  spend(
    datum: Option<Order>,
    action: Action,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(order) = datum
    when action is {
      BatchDeposit ->
        batch_deposit(order, own_ref, self, hydra_deposit, max_lock)
      BatchWithdraw ->
        batch_withdraw(
          self.inputs,
          self.outputs,
          own_credential(self.inputs, own_ref),
        )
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
  // hydra-node only sees a deposit that has an upper validity bound.
  expect Finite(_) = self.validity_range.upper_bound.bound_type
  let tally =
    tally_deposits(
      self.inputs,
      commits,
      Script(own_hash),
      head_id,
      batcher,
      operator,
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
    fund.address == address.from_script(own_hash),
    fund_lovelace >= tally.pot + tally.fees,
    fund.value == assets.from_lovelace(fund_lovelace),
    fund.datum == InlineDatum(fund_datum),
    fund.reference_script == None,
  }
}

/// Every order spent here, in the order of the inputs, is one commit of the
/// deposit: same reference, same recipient, everything except the agreed fee.
/// Every fee pot spent here belongs to the same batcher and operator.
fn tally_deposits(
  inputs: List<Input>,
  commits: List<Commit>,
  script: Credential,
  head: PolicyId,
  batcher: VerificationKeyHash,
  operator: VerificationKeyHash,
  tally: Tally,
) -> Tally {
  when inputs is {
    [] -> {
      expect [] = commits
      tally
    }
    [Input { output_reference, output }, ..rest] ->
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
            ..
          } -> {
            expect [Commit { input, pre_serialized_output }, ..others] = commits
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
            expect head_id == head
            expect its_batcher == batcher
            expect its_operator == operator
            expect input == output_reference
            expect pre_serialized_output == builtin.serialise_data(paid)
            expect output.value == assets.from_lovelace(value)
            tally_deposits(
              rest,
              others,
              script,
              head,
              batcher,
              operator,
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
        tally_deposits(rest, commits, script, head, batcher, operator, tally)
      }
  }
}

/// Every order spent here, in the order of the inputs, is paid by one output.
/// No other script may be spent: a Hydra recovery or fanout in the same
/// transaction could otherwise count the same output as its own payout.
fn batch_withdraw(
  inputs: List<Input>,
  outputs: List<Output>,
  script: Credential,
) -> Bool {
  when inputs is {
    [] -> True
    [Input { output, .. }, ..rest] ->
      if output.address.payment_credential == script {
        expect InlineDatum(raw) = output.datum
        expect Withdraw { recipient, .. }: Order = raw
        expect [paid, ..others] = outputs
        expect
          paid == Output {
            address: recipient,
            value: output.value,
            datum: NoDatum,
            reference_script: None,
          }
        batch_withdraw(rest, others, script)
      } else {
        expect VerificationKey(_) = output.address.payment_credential
        batch_withdraw(rest, outputs, script)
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

const lock: Int = 10_000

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
  Withdraw { owner: usr, recipient: wallet() }
}

fn fund() -> Order {
  Fees { batcher: bat, operator: opr }
}

fn pay(q: Int) -> Output {
  Output(wallet(), assets.from_lovelace(q), NoDatum, None)
}

fn commit(i: Int, q: Int) -> Commit {
  Commit(ref(i), builtin.serialise_data(pay(q)))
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
    redeemers: redeemers(list.map(idx, ref), BatchWithdraw),
  }
}

fn run(order: Order, action: Action, at: Int, tx: Transaction) -> Bool {
  batcher.spend(hyd, lock, Some(order), action, ref(at), tx)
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

test deposit_rejects_another_reference() fail {
  lead_deposit(
    with_commits(
      [commit(7, paid_out), commit(1, paid_out), commit(2, paid_out)],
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
        Commit(ref(0), builtin.serialise_data(thief)),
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

test deposit_rejects_a_payout_below_the_minimum() fail {
  let tx = first_order(dep(), fee + min_payout - 1, commit(0, min_payout - 1))
  lead_deposit(
    with_hydra(
      tx,
      fn(o) {
        Output {
          ..o,
          value: assets.from_lovelace(2 * paid_out + min_payout - 1),
        }
      },
    ),
  )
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

test deposit_rejects_a_long_lock() fail {
  let commits = list.map([0, 1, 2], fn(i) { commit(i, paid_out) })
  lead_deposit(
    with_hydra(dtx(3), fn(_) { hydra_output(3, commits, 100 + lock + 1) }),
  )
}

/// The upper bound may be far away, so it must not extend the lock.
test deposit_lock_counts_from_the_lower_bound() fail {
  let commits = list.map([0, 1, 2], fn(i) { commit(i, paid_out) })
  let far =
    Transaction { ..dtx(3), validity_range: interval.between(100, 90_000) }
  lead_deposit(
    with_hydra(far, fn(_) { hydra_output(3, commits, 90_000 + lock) }),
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
  batcher.spend(hyd, lock, None, BatchDeposit, ref(0), dtx(3))
}

// ---- BatchWithdraw --------------------------------------------------------

test withdraw_ok() {
  let tx = wtx(3)
  lead_withdraw(tx) && run(wd(), Join { leader: 0 }, 2, tx)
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

// ---- cost -----------------------------------------------------------------
// `_base` builds the fixture only; subtract it from `_lead` and `_join`.

test cost_d01_base() {
  dtx(1).fee == 0
}

test cost_d01_lead() {
  dtx(1).fee == 0 && lead_deposit(dtx(1))
}

test cost_d01_join() {
  dtx(1).fee == 0 && run(fund(), Join { leader: 0 }, 1, dtx(1))
}

test cost_d10_base() {
  let tx = dtx(10)
  tx.fee == 0
}

test cost_d10_lead() {
  let tx = dtx(10)
  tx.fee == 0 && lead_deposit(tx)
}

test cost_d10_join() {
  let tx = dtx(10)
  tx.fee == 0 && run(dep(), Join { leader: 0 }, 5, tx)
}

test cost_d20_base() {
  let tx = dtx(20)
  tx.fee == 0
}

test cost_d20_lead() {
  let tx = dtx(20)
  tx.fee == 0 && lead_deposit(tx)
}

test cost_d20_join() {
  let tx = dtx(20)
  tx.fee == 0 && run(dep(), Join { leader: 0 }, 10, tx)
}

test cost_d40_base() {
  let tx = dtx(40)
  tx.fee == 0
}

test cost_d40_lead() {
  let tx = dtx(40)
  tx.fee == 0 && lead_deposit(tx)
}

test cost_d40_join() {
  let tx = dtx(40)
  tx.fee == 0 && run(dep(), Join { leader: 0 }, 20, tx)
}
