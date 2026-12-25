// The codes of the service's messages, in both languages. A code may have several sentences: the
// first whose parameters all came is used. A code the page does not know, or one that comes
// without what its sentences need, is shown with the service's own English.
// `{name}` is a parameter as it is; `{name:form}` reads it as `ada` (lovelace), `seconds`, `tx`
// (a transaction id), `kind` (of a batch), `head` (a status of the head), `step` (a step of the
// cycle) or `time` (milliseconds since 1970).

import { ada, duration, short, time } from './format.ts';
import { label, lang } from './i18n.ts';
import type { Text } from './types.ts';

type Sentence = readonly [en: string, vi: string];

const one = (en: string, vi: string): Sentence[] => [[en, vi]];

const CODES: Record<string, Sentence[]> = {
  // ---- steps: what a cycle found and did
  error: one('The step failed: {reason}', 'Bước này bị lỗi: {reason}'),
  'nothing-to-do': one('There was nothing to do', 'Không có việc gì để làm'),
  'world-read': one('Head {status:head}; {count} outputs at the script', 'Head {status:head}; {count} output tại script'),
  'money-read': one('Read the fee wallet', 'Đã đọc ví phí'),
  'money-cached': one(
    'Nothing is going on: the fee wallet is read every five minutes',
    'Đang không có việc: ví phí được đọc lại mỗi 5 phút',
  ),
  'orders-found': [
    ['Found {count} new orders', 'Tìm thấy {count} lệnh mới'],
    ['Found new orders', 'Tìm thấy lệnh mới'],
  ],
  'no-new-orders': one('No new order', 'Không có lệnh mới'),
  'transfers-updated': one('Updated {count} orders of players', 'Đã cập nhật {count} lệnh của người chơi'),
  'no-transfer-changes': one('No order of a player changed', 'Không lệnh nào của người chơi thay đổi'),
  'reference-present': one('The validator is published', 'Validator đã được đăng lên chain'),
  'reference-invalid': one(
    'SCRIPT_REFERENCE does not hold the validator of this service',
    'SCRIPT_REFERENCE không chứa validator của dịch vụ này',
  ),
  'reference-pending': one('The validator is being published', 'Đang đăng validator lên chain'),
  'reference-no-funds': one(
    'The validator is not published: the fee wallet has nothing to pay with',
    'Chưa đăng được validator: ví phí không còn ADA để trả',
  ),
  'no-reference-script': one('The validator is not published yet', 'Validator chưa được đăng lên chain'),
  'rebuild-pending': one(
    'What is in flight has not been read from the chain yet',
    'Chưa đọc xong từ chain những gì đang dở dang',
  ),
  'not-holding-lease': one(
    'This process stopped or lost its lease',
    'Tiến trình này đang dừng hoặc đã mất quyền chạy',
  ),

  // ---- why no batch was made
  'head-not-open': one('The head is {status:head}', 'Head đang ở trạng thái {status:head}'),
  'head-not-synced': one('The node is not in sync with the chain', 'Node chưa đồng bộ với chain'),
  'head-unreadable': [
    ['The head cannot be read: {reason}', 'Không đọc được head: {reason}'],
    ['The head cannot be read', 'Không đọc được head'],
  ],
  'head-busy': one('The head is taking a deposit', 'Head đang nhận một lô nạp'),
  'head-min-ada': one("The head's utxoCostPerByte is below L1's", 'utxoCostPerByte của head thấp hơn của L1'),
  'node-wallet-low': one("The node's wallet is too low", 'Ví của node không đủ ADA'),
  'fee-wallet-low': one(
    'The fee wallet has {free:ada} free, and {pauseBelow:ada} are needed',
    'Ví phí còn {free:ada} dùng được, cần ít nhất {pauseBelow:ada}',
  ),
  'fee-wallet-reserved': one('The fee wallet holds only what is owed to players', 'Ví phí chỉ còn phần đang nợ người chơi'),
  'fee-wallet-empty': one('The fee wallet has nothing to pay with', 'Ví phí không còn ADA để trả'),
  'no-deposits': one('No deposit order is waiting', 'Không có lệnh nạp nào đang chờ'),
  'no-eligible-deposits': one(
    'None of the {count} orders at the script can be taken now',
    'Chưa gom được lệnh nào trong {count} lệnh tại script',
  ),
  'deposit-batch-open': one('Deposit batch {txId:tx} is not finished', 'Lô nạp {txId:tx} chưa xong'),
  'deposits-stalled': one('The head has not taken two batches', 'Có hai lô mà head chưa nhận'),
  'deposit-timing': one(
    "Deposits cannot be taken with the node's settings: {reason}",
    'Không nhận được lệnh nạp với cấu hình hiện tại của node: {reason}',
  ),
  'batch-does-not-fit': one(
    'No batch of the waiting orders fits the limits of the ledger',
    'Không ghép được lô nào từ các lệnh đang chờ mà nằm trong giới hạn của ledger',
  ),
  'no-withdrawals': one('No withdrawal order can be paid now', 'Không có lệnh rút nào trả được lúc này'),
  'withdrawals-held': one(
    '{count} waiting orders cannot be taken now (their limit, or not payable)',
    '{count} lệnh đang chờ chưa gom được (hết hạn mức, hoặc không trả được)',
  ),
  'withdrawal-budget-used-up': one(
    'The next withdrawal batch may be made in {seconds:seconds}',
    'Lô rút kế tiếp được tạo sau {seconds:seconds} nữa',
  ),
  'withdrawal-batch-open': one('Withdrawal batch {txId:tx} is not finished', 'Lô rút {txId:tx} chưa xong'),
  'no-withdrawal-batches': one('No withdrawal batch is on its way', 'Không có lô rút nào đang chạy'),
  'no-deposit-batches': one('No deposit batch is on its way', 'Không có lô nạp nào đang chạy'),
  'no-fee-owed': one('No fee is owed to anybody', 'Không nợ phí người nào'),
  'fee-refund-pending': one('A fee refund is on its way', 'Một giao dịch hoàn phí đang chạy'),
  'fee-refund-holdoff': one(
    'The database is new: fee refunds wait a few minutes for what may have been sent',
    'Database mới tạo: chờ vài phút trước khi hoàn phí, phòng khi đã gửi từ trước',
  ),
  'fee-refund-found': one('The fees owed were given back already', 'Các khoản phí đang nợ đã được hoàn từ trước'),
  'fee-refund-no-funds': one(
    'The fee wallet cannot give back any of the fees it owes; top it up',
    'Ví phí không đủ để hoàn khoản phí nào; hãy nạp thêm ADA',
  ),

  // ---- collateral
  'collateral-placed': one('Sent {amount:ada} of collateral to the head', 'Đã gửi {amount:ada} collateral vào head'),
  'collateral-taken-back': one(
    'Took back an order of the collateral that no batch can take',
    'Đã lấy lại một lệnh collateral mà không lô nào gom được',
  ),
  'collateral-disabled': one(
    'The service keeps no collateral in the head: its amount is 0',
    'Dịch vụ không giữ collateral trong head: số tiền đặt là 0',
  ),
  'collateral-present': one('The head holds the collateral', 'Head đã có collateral'),
  'collateral-waits': one(
    'The batcher has no ADA in the head to put up as collateral; withdrawals wait',
    'Batcher chưa có ADA trong head để làm collateral; lệnh rút phải chờ',
  ),
  'collateral-coming': one(
    'The collateral is on its way into the head; withdrawals wait for it',
    'Collateral đang trên đường vào head; lệnh rút chờ tới khi có',
  ),
  'collateral-wallet-low': one(
    'The head has no collateral and the fee wallet is too low to send some: top it up',
    'Head chưa có collateral và ví phí không đủ để gửi vào: hãy nạp thêm ADA',
  ),
  'no-collateral': one('The head holds no collateral of the batcher', 'Head chưa có collateral của batcher'),

  // ---- warnings of a part that failed; the reason after the colon is the service's own
  'step-failed': one('The step "{step:step}" failed: {reason}', 'Bước "{step:step}" bị lỗi: {reason}'),
  chain: one('The L1 API cannot be used: {reason}', 'Không dùng được L1 API: {reason}'),
  'head-api': one('The head does not answer as it should: {reason}', 'Head không trả lời đúng cách: {reason}'),
  loop: one('The last cycle failed: {reason}', 'Cycle gần nhất bị lỗi: {reason}'),
  'reference-script': [
    ['{variable} does not hold the validator of this service', '{variable} không chứa validator của dịch vụ này'],
    ['The validator is not published yet; batches wait', 'Validator chưa được đăng lên chain; các lô phải chờ'],
  ],
  'deposit-mismatch': one(
    'The head holds something else than the deposit of {ref}',
    'Head đang giữ giá trị khác với khoản nạp của {ref}',
  ),
  'node-wallet-unknown': one(
    'The node did not name its Cardano key: its wallet, which pays increments and decrements, is not watched',
    'Node không cho biết khoá Cardano của nó: không theo dõi được ví trả phí increment và decrement',
  ),
  'settings-reverted': one(
    'The service could not start with the new {names}. The values before are back.',
    'Dịch vụ không khởi động được với {names} mới. Đã quay về giá trị trước đó.',
  ),

  // ---- what happens to a batch, in a step (with its figures) and as a milestone (without)
  'batch-built': one('Built and signed', 'Đã dựng và ký'),
  'batch-sent': [
    ['Sent the {kind:kind} transaction', 'Đã gửi giao dịch: {kind:kind}'],
    ['Sent', 'Đã gửi'],
  ],
  'batch-resent': [
    ['Sent the {kind:kind} transaction again', 'Đã gửi lại giao dịch: {kind:kind}'],
    ['Sent again', 'Đã gửi lại'],
  ],
  'send-failed': one('The transaction was not taken; it is sent again: {reason}', 'Giao dịch không được nhận, sẽ gửi lại: {reason}'),
  'batch-in-block': one('In a block', 'Đã vào block'),
  'batch-confirmed': one('Deep enough to be settled', 'Đã đủ số block xác nhận'),
  'batch-head-accepted': one('The head accepted the request', 'Head đã nhận yêu cầu'),
  'batch-head-active': [
    ['The head is about to take {txId:tx}', 'Head sắp nhận lô {txId:tx}'],
    ['The head is about to take it', 'Head sắp nhận lô'],
  ],
  'batch-head-took': one('The head took it', 'Head đã nhận'),
  'batch-head-refused': [
    ['The head refused it: {reason}', 'Head từ chối: {reason}'],
    ['The head refused it', 'Head từ chối'],
  ],
  'head-refused': one('The head refused withdrawal {txId:tx}: {reason}', 'Head từ chối lô rút {txId:tx}: {reason}'),
  'batch-stalled': [
    ['The head has not taken {txId:tx} in time', 'Head chưa nhận lô {txId:tx} đúng hạn'],
    ['The head has not taken it in time', 'Head chưa nhận lô đúng hạn'],
  ],
  'batch-overdue': [
    ['The head will no longer take {txId:tx}', 'Head sẽ không nhận lô {txId:tx} nữa'],
    ['The head will no longer take it', 'Head sẽ không nhận lô này nữa'],
  ],
  'batch-rolled-back': [
    ['{txId:tx} was rolled back', '{txId:tx} bị rollback'],
    ['Rolled back: it is sent again', 'Bị rollback, sẽ gửi lại'],
  ],
  'batch-reopened': [
    ['{txId:tx} is in a block after all', '{txId:tx} rốt cuộc đã vào block'],
    ['Found in a block after it was given up', 'Đã vào block sau khi bị coi là bỏ'],
  ],
  'batch-rebuilt': [
    ['Read {txId:tx} again from the chain', 'Đã đọc lại {txId:tx} từ chain'],
    ['Read again from the chain', 'Đã đọc lại từ chain'],
  ],
  'batch-recovery-sent': one(
    'Sent a transaction that takes the money back to its owners',
    'Đã gửi giao dịch thu hồi, trả tiền về cho chủ lệnh',
  ),
  'batch-recovered': one("The money went back to the owners' wallets", 'Tiền đã về ví của chủ lệnh'),
  'batch-unproven': one('No payout was found on L1', 'Không tìm thấy khoản trả trên L1'),
  'batch-released': one('Not paid out on this way: its orders are paid again', 'Lô này không trả tiền: các lệnh được xử lý lại'),
  'batch-done': one('Done', 'Xong'),
  'batch-failed': one('Given up: it can no longer reach the chain', 'Bỏ lô: giao dịch không còn vào chain được'),
  'job-done': one('{kind:kind} {txId:tx} is done', '{kind:kind} {txId:tx} đã xong'),
  'job-failed': [
    ['{kind:kind} {txId:tx} failed: {reason}', '{kind:kind} {txId:tx} bị lỗi: {reason}'],
    ['{kind:kind} {txId:tx} was given up', 'Đã bỏ {kind:kind} {txId:tx}'],
  ],
  'deposit-batch': one('Made a deposit batch of {orders} orders, {amount:ada}', 'Đã tạo lô nạp gồm {orders} lệnh, {amount:ada}'),
  'withdrawal-batch': one('Made a withdrawal batch of {orders} orders, {amount:ada}', 'Đã tạo lô rút gồm {orders} lệnh, {amount:ada}'),
  'deposit-in-block': one('Deposit batch {txId:tx} is in a block', 'Lô nạp {txId:tx} đã vào block'),
  'deposit-waits-block': one('{txId:tx} waits for a block', '{txId:tx} đang chờ vào block'),
  'deposit-waits-head': one('{txId:tx} waits for the head', '{txId:tx} đang chờ head nhận'),
  'deposit-not-listed': one(
    'The head took {txId:tx}, and not all of its outputs can be checked yet',
    'Head đã nhận {txId:tx}, nhưng chưa kiểm tra được hết các output',
  ),
  'recovery-pending': one('The recovery of {txId:tx} is on its way', 'Đang thu hồi {txId:tx}'),
  'recovery-waits-block': one('The recovery of {txId:tx} waits for more blocks', 'Giao dịch thu hồi {txId:tx} đang chờ thêm block'),
  'recovery-waits-deadline': one(
    '{txId:tx} is recovered once the chain is past its deadline',
    '{txId:tx} được thu hồi khi chain qua deadline của lô',
  ),
  'withdrawal-waits-block': one('Withdrawal {txId:tx} waits for blocks', 'Lô rút {txId:tx} đang chờ block'),
  'withdrawal-waits-head': one('Withdrawal {txId:tx} waits for the head', 'Lô rút {txId:tx} đang chờ head'),
  'withdrawal-waits-payout': one('Withdrawal {txId:tx} waits for its payout on L1', 'Lô rút {txId:tx} đang chờ khoản trả trên L1'),
  'withdrawal-unproven': [
    ['No payout of {txId:tx} was found on L1', 'Không tìm thấy khoản trả của {txId:tx} trên L1'],
    [
      'No payout on L1 was found for {txIds}: nothing is reported for their orders',
      'Không tìm thấy khoản trả trên L1 của {txIds}: các lệnh trong đó không được báo hoàn thành',
    ],
  ],

  // ---- warnings
  standby: one('Another process holds the lease', 'Một tiến trình khác đang giữ quyền chạy'),
  'setting-unreadable': one(
    'The stored value of {name} cannot be read and counts as not stored. Was the signing key changed?',
    'Không đọc được giá trị đã lưu của {name} nên coi như chưa lưu. Khoá ký có bị đổi không?',
  ),
  'setting-ignored': one(
    'The stored value of {name} would stop the start and is left out',
    'Giá trị đã lưu của {name} làm batcher không khởi động được nên bị bỏ qua',
  ),
  'setting-without-secret': one(
    'The stored {name} is left out: there is no stored {secret} for it',
    'Bỏ qua {name} đã lưu vì chưa lưu {secret} đi kèm',
  ),
  'setting-origin-refused': one(
    'The stored {name} is left out: its origin is neither that of the environment nor in CONSOLE_ALLOWED_ORIGINS',
    'Bỏ qua {name} đã lưu: origin của nó không phải của biến môi trường và không có trong CONSOLE_ALLOWED_ORIGINS',
  ),
  'deposits-held': one(
    'The saved address of the head is left out: deposits are paused until it is saved or removed on this page',
    'Địa chỉ head đã lưu đang bị bỏ qua: tạm dừng nhận lệnh nạp cho tới khi lưu lại hoặc gỡ địa chỉ đó trên trang này',
  ),
  'fee-doubted': one(
    'A batch read from the chain ({txId:tx}) claims a fee of {fee:ada} for one order, more than this service ever asks. No debt is kept for it: look at it',
    'Một lô đọc từ chain ({txId:tx}) ghi phí {fee:ada} cho một lệnh, lớn hơn mọi mức phí dịch vụ từng thu. Không ghi nợ khoản này: cần người xem lại',
  ),
  'batch-fee-doubted': one(
    'A fee in it is more than this service ever asks: no debt is kept for it',
    'Có khoản phí lớn hơn mọi mức dịch vụ từng thu: không ghi nợ khoản này',
  ),
  'settings-from-env': one(
    'SETTINGS_FROM_ENV is set: every stored setting is left out',
    'SETTINGS_FROM_ENV đang bật: mọi giá trị đã lưu đều bị bỏ qua',
  ),

  'head-fees': [
    [
      "The head charges fees ({parameters}), and a fee paid in a head stops it from ever being fanned out: deposits, withdrawals and refunds in the head wait. Set txFeePerByte, txFeeFixed, executionUnitPrices and minFeeRefScriptCostPerByte to 0 and restart the head's node.",
      'Head đang thu phí ({parameters}), mà phí trả trong head làm head không fanout được: lệnh nạp, lệnh rút và hoàn trả trong head phải chờ. Hãy đặt txFeePerByte, txFeeFixed, executionUnitPrices và minFeeRefScriptCostPerByte về 0 rồi khởi động lại node của head.',
    ],
    ['Withdrawal {txId:tx} is held: the head charges fees', 'Lô rút {txId:tx} bị giữ lại: head đang thu phí'],
    ['The head charges fees', 'Head đang thu phí'],
  ],
  'fee-debts': one(
    'The fee wallet cannot give back every fee it owes; top it up',
    'Ví phí không đủ để hoàn hết các khoản phí đang nợ; hãy nạp thêm ADA',
  ),
  'l1-withdrawals-held': one(
    'Withdrawals on L1 wait: the fee wallet holds only what is owed to players',
    'Lệnh rút trên L1 phải chờ: ví phí chỉ còn phần đang nợ người chơi',
  ),
  'head-collateral': one(
    'The head has no collateral of the batcher; withdrawals wait',
    'Head chưa có collateral của batcher nên lệnh rút phải chờ',
  ),

  // Warnings with figures: shown in these words once the service sends the figures as params.
  'fee-wallet': [
    [
      'The fee wallet has {free:ada} free, under {pauseBelow:ada}: deposits are paused',
      'Ví phí còn {free:ada} dùng được, dưới mức {pauseBelow:ada}: tạm dừng nhận lệnh nạp',
    ],
    ['The fee wallet has {free:ada} free, under {warnBelow:ada}', 'Ví phí còn {free:ada} dùng được, dưới mức {warnBelow:ada}'],
  ],
  'node-wallet': [
    [
      "The node's wallet holds {free:ada}, under {pauseBelow:ada}: deposits are paused",
      'Ví của node còn {free:ada}, dưới mức {pauseBelow:ada}: tạm dừng nhận lệnh nạp',
    ],
    ["The node's wallet holds {free:ada}, under {warnBelow:ada}", 'Ví của node còn {free:ada}, dưới mức {warnBelow:ada}'],
  ],
  head: one('The head is {status:head}', 'Head đang ở trạng thái {status:head}'),
  clock: one(
    "This machine's clock and the chain differ by {seconds} seconds; set the clock",
    'Đồng hồ máy lệch với chain {seconds} giây; hãy chỉnh lại đồng hồ',
  ),
  'stalled-batch': one(
    'The head has not taken {count} deposit batches in time; they are recovered after their deadline',
    'Head chưa nhận {count} lô nạp đúng hạn; các lô này được thu hồi sau deadline',
  ),
  'withdrawal-queue': one(
    "{count} withdrawals are waiting; the head's budget of decommits is used up",
    '{count} lệnh rút đang chờ; head đã dùng hết lượt decommit',
  ),
  WEBHOOK_DELIVERY: [
    [
      'Events not reported to HydraOne: {waiting} waiting to be sent again, {givenUp} given up in the last 7 days. Last failure, at {at:time}: {type} {txId:tx}, {reason}',
      'Sự kiện chưa báo được cho HydraOne: {waiting} đang chờ gửi lại, {givenUp} đã bỏ trong 7 ngày qua. Lỗi gần nhất lúc {at:time}: {type} {txId:tx}, {reason}',
    ],
    [
      'Events not reported to HydraOne: {waiting} waiting to be sent again, {givenUp} given up in the last 7 days',
      'Sự kiện chưa báo được cho HydraOne: {waiting} đang chờ gửi lại, {givenUp} đã bỏ trong 7 ngày qua',
    ],
  ],

  // ---- "Try the connection"
  'head-ok': one('The node of the head answers: the head is {status:head}', 'Node của head trả lời: head {status:head}'),
  'head-failed': one('The node of the head cannot be used: {reason}', 'Không dùng được node của head: {reason}'),
  'l1-ok': one('The L1 API answers', 'L1 API trả lời'),
  'l1-failed': one('The L1 API cannot be used: {reason}', 'Không dùng được L1 API: {reason}'),
};

const PLACEHOLDER = /\{(\w+)(?::(\w+))?\}/g;

function read(value: string | number, form: string | undefined): string {
  if (form === 'ada') return ada(String(value));
  if (form === 'seconds') return duration(Number(value) * 1000);
  if (form === 'tx') return short(String(value));
  if (form === 'kind') return label('kind', String(value));
  if (form === 'head') return label('head', String(value));
  if (form === 'step') return label('step', String(value));
  if (form === 'time') return time(Number(value));
  return String(value);
}

export function say(text: Text): string {
  const sentences = Object.hasOwn(CODES, text.code) ? CODES[text.code]! : [];
  const found = sentences.find((sentence) =>
    [...sentence[0].matchAll(PLACEHOLDER)].every((match) => Object.hasOwn(text.params, match[1]!)),
  );
  if (!found) return text.message;
  return found[lang === 'vi' ? 1 : 0].replace(PLACEHOLDER, (_, name: string, form?: string) => read(text.params[name]!, form));
}
