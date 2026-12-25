// Every word of the page, in English and Vietnamese. The words of the service's own messages
// are in codes.ts.

export type Lang = 'en' | 'vi';

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const remember = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // A browser that keeps nothing still works, without the choice being kept.
  }
};

export let lang: Lang =
  (stored('lang') ?? navigator.language).toLowerCase().startsWith('vi') ? 'vi' : 'en';

export function setLang(next: Lang): void {
  lang = next;
  remember('lang', next);
  document.documentElement.lang = next;
}
document.documentElement.lang = lang;

export const savedTheme = (): string => stored('theme') ?? 'auto';

const STRINGS = {
  'app.title': ['Batcher console', 'Trang quản lý batcher'],
  'nav.label': ['Sections', 'Các mục'],
  'nav.overview': ['Overview', 'Tổng quan'],
  'nav.cycles': ['Cycles', 'Cycle'],
  'nav.batches': ['Batches', 'Lô'],
  'nav.settings': ['Settings', 'Tham số'],
  'ui.language': ['Language', 'Ngôn ngữ'],
  'ui.theme': ['Theme', 'Giao diện'],
  'theme.auto': ['System', 'Theo máy'],
  'theme.light': ['Light', 'Sáng'],
  'theme.dark': ['Dark', 'Tối'],
  'ui.signOut': ['Sign out', 'Đăng xuất'],
  'ui.skip': ['Skip to content', 'Chuyển tới nội dung'],
  'ui.loading': ['Loading…', 'Đang tải…'],
  'ui.unreachable': ['Cannot reach the service. Trying again…', 'Không kết nối được với dịch vụ. Đang thử lại…'],
  'ui.unreachableSince': ['Showing what was read at {time}.', 'Đang hiện dữ liệu đọc được lúc {time}.'],
  'ui.refused': ['The service refused: {message}', 'Dịch vụ từ chối: {message}'],
  'ui.notFound': ['Not found.', 'Không tìm thấy.'],
  'ui.back': ['Back to the list', 'Quay lại danh sách'],
  'ui.older': ['Load older', 'Tải thêm mục cũ hơn'],
  'ui.none': ['None', 'Không có'],
  'ui.unknown': ['Unknown', 'Chưa rõ'],

  'login.title': ['Sign in', 'Đăng nhập'],
  'login.password': ['Password', 'Mật khẩu'],
  'login.submit': ['Sign in', 'Đăng nhập'],
  'login.wrong': ['Wrong password.', 'Sai mật khẩu.'],
  'login.locked': ['Too many attempts. Try again in {time}.', 'Sai quá nhiều lần. Thử lại sau {time}.'],

  'ov.head': ['Head', 'Head'],
  'ov.synced': ['In sync', 'Đã đồng bộ'],
  'ov.notSynced': ['Not in sync', 'Chưa đồng bộ'],
  'ov.deposits': ['Deposits', 'Nhận lệnh nạp'],
  'ov.accepting': ['Accepting', 'Đang nhận'],
  'ov.paused': ['Paused', 'Đang tạm dừng'],
  'ov.cycle': ['Cycle', 'Cycle'],
  'ov.nextIn': ['Next in {time}', 'Cycle sau chạy sau {time}'],
  'ov.due': ['Next one is due', 'Sắp chạy cycle sau'],
  'ov.standby': ['Standby: another process holds the lease.', 'Đang chờ: một tiến trình khác đang giữ quyền chạy.'],
  'ov.warnings': ['Warnings', 'Cảnh báo'],
  'ov.noWarnings': ['No warnings', 'Không có cảnh báo'],
  'ov.wallets': ['Wallets', 'Ví'],
  'ov.feeWallet': ['Fee wallet', 'Ví phí'],
  'ov.nodeWallet': ['Node wallet', 'Ví của node'],
  'ov.feePot': ['Fee pot', 'Quỹ phí'],
  'ov.levels': ['Warns under {warn} · pauses under {pause}', 'Cảnh báo dưới {warn} · tạm dừng dưới {pause}'],
  'ov.feePotHint': ['Collected with the operator key', 'Rút bằng khoá thu phí'],
  'ov.queue': ['Orders waiting', 'Lệnh đang chờ'],
  'ov.queue.deposits': ['Deposits', 'Lệnh nạp'],
  'ov.queue.withdrawals': ['Withdrawals', 'Lệnh rút'],
  'ov.queue.refunds': ['Refunds', 'Lệnh hoàn trả'],
  'ov.openBatches': ['Open batches', 'Lô đang chạy'],
  'ov.noOpenBatches': ['No open batches', 'Không có lô nào đang chạy'],
  'ov.running': ['Running cycle', 'Cycle đang chạy'],
  'ov.lastCycle': ['Last cycle', 'Cycle gần nhất'],
  'ov.about': ['Version {version} · up {time}', 'Phiên bản {version} · đã chạy {time}'],

  'cy.filter': ['Show', 'Hiển thị'],
  'cy.filter.all': ['All', 'Tất cả'],
  'cy.filter.work': ['With work', 'Có việc'],
  'cy.filter.error': ['With errors', 'Có lỗi'],
  'cy.when': ['Started', 'Bắt đầu'],
  'cy.duration': ['Took', 'Thời gian chạy'],
  'cy.outcome': ['Result', 'Kết quả'],
  'cy.did': ['What it did', 'Việc đã làm'],
  'cy.idleRow': ['Nothing to do, {count} times in a row, last at {time}', 'Không có việc, {count} lần liên tiếp, lần cuối lúc {time}'],
  'cy.idle': ['Nothing to do', 'Không có việc'],
  'cy.failedRepeat': ['A step failed, {count} times in a row, last at {time}', 'Có bước bị lỗi, {count} lần liên tiếp, lần cuối lúc {time}'],
  'cy.failedRow': ['A step failed. Open the cycle to see which.', 'Có bước bị lỗi. Mở cycle để xem.'],
  'cy.empty': ['No cycles to show', 'Không có cycle nào'],
  'cy.cycle': ['Cycle #{id}', 'Cycle #{id}'],
  'cy.steps': ['Steps', 'Các bước'],

  'outcome.idle': ['Idle', 'Không có việc'],
  'outcome.worked': ['Did work', 'Có việc'],
  'outcome.failed': ['Failed', 'Lỗi'],
  'outcome.running': ['Running', 'Đang chạy'],
  'outcome.nothing': ['Nothing to do', 'Không làm gì'],
  'outcome.did': ['Done', 'Đã làm'],
  'outcome.skipped': ['Skipped', 'Bỏ qua'],

  'step.rebuild': ['Rebuild from the chain', 'Dựng lại trạng thái từ chain'],
  'step.discover': ['Find new orders', 'Tìm lệnh mới'],
  'step.read-world': ['Read L1 and the head', 'Đọc L1 và head'],
  'step.read-money': ['Read the wallets', 'Đọc các ví'],
  'step.reference-publish': ['Reference script', 'Reference script'],
  'step.follow-deposits': ['Follow deposit batches', 'Theo dõi lô nạp'],
  'step.follow-withdrawals': ['Follow withdrawal batches', 'Theo dõi lô rút'],
  'step.follow-players': ["Follow players' transactions", 'Theo dõi giao dịch của người chơi'],
  'step.fee-refunds': ['Refund fees', 'Hoàn phí'],
  'step.withdraw-head': ['Batch withdrawals in the head', 'Gom lệnh rút trong head'],
  'step.withdraw-l1': ['Pay withdrawals on L1', 'Trả lệnh rút trên L1'],
  'step.collateral': ['Collateral in the head', 'Collateral trong head'],
  'step.deposit': ['Start a deposit batch', 'Tạo lô nạp'],

  'kind.deposit': ['Deposit batch', 'Lô nạp'],
  'kind.withdraw-head': ['Withdrawal batch', 'Lô rút'],
  'kind.withdraw-l1': ['Withdrawal on L1', 'Lô rút trên L1'],
  'kind.recover': ['Recovery', 'Thu hồi'],
  'kind.fee-refund': ['Fee refund', 'Hoàn phí'],
  'kind.reference': ['Reference script', 'Reference script'],
  'kind.collateral': ['Collateral', 'Collateral'],

  'state.open': ['Open', 'Đang chạy'],
  'state.done': ['Done', 'Xong'],
  'state.failed': ['Failed', 'Lỗi'],

  'transfer.created': ['Created', 'Đã tạo'],
  'transfer.submitted': ['Submitted', 'Đã gửi'],
  'transfer.waiting': ['Waiting', 'Đang chờ'],
  'transfer.batched': ['In a batch', 'Đã vào lô'],
  'transfer.done': ['Done', 'Xong'],
  'transfer.expired': ['Expired', 'Hết hạn'],
  'transfer.refundable': ['Can be taken back', 'Người chơi lấy lại được'],
  'transfer.refunded': ['Taken back', 'Đã lấy lại'],
  'transfer.returned': ['Returned to wallet', 'Đã trả về ví'],
  'transfer.cancelled': ['Cancelled', 'Đã huỷ'],

  'head.Idle': ['Idle', 'Chưa mở'],
  'head.Open': ['Open', 'Open'],
  'head.Closed': ['Closed', 'Đã đóng'],
  'head.FanoutPossible': ['Ready to fan out', 'Chờ fanout'],
  'head.Final': ['Final', 'Đã kết thúc'],
  'head.Unreachable': ['Unreachable', 'Không kết nối được'],

  'bt.kind': ['Kind', 'Loại lô'],
  'bt.state': ['State', 'Trạng thái'],
  'bt.phase': ['Phase', 'Giai đoạn'],
  'bt.orders': ['Orders', 'Số lệnh'],
  'bt.amount': ['Amount', 'Số tiền'],
  'bt.created': ['Created', 'Tạo lúc'],
  'bt.closed': ['Closed', 'Kết thúc lúc'],
  'bt.tx': ['Transaction', 'Giao dịch'],
  'bt.allKinds': ['All kinds', 'Mọi loại'],
  'bt.allStates': ['Open and closed', 'Tất cả'],
  'bt.open': ['Open', 'Đang chạy'],
  'bt.closedState': ['Closed', 'Đã kết thúc'],
  'bt.empty': ['No batches to show', 'Không có lô nào'],
  'bt.milestones': ['Milestones', 'Các mốc'],
  'bt.noEvents': ['No milestones yet', 'Chưa có mốc nào'],
  'bt.ordersIn': ['Orders in this batch', 'Các lệnh trong lô'],
  'bt.noOrders': ['No orders in this batch', 'Lô này không có lệnh nào'],
  'bt.order': ['Order', 'Lệnh'],
  'bt.address': ['Address', 'Địa chỉ'],
  'bt.fee': ['Fee', 'Phí'],
  'bt.game': ['Game', 'Game'],
  'bt.inCycle': ['Cycle #{id}', 'Cycle #{id}'],
  'bt.explorer': ['Open on cexplorer', 'Xem trên cexplorer'],

  'st.group.limits': ['Fees and limits', 'Phí và giới hạn'],
  'st.group.pace': ['Pace', 'Nhịp chạy'],
  'st.group.connection': ['Connection', 'Kết nối'],
  'st.group.readonly': ['Read only', 'Chỉ xem'],
  'st.applies.live': ['Takes effect from the next cycle, without a restart.', 'Có tác dụng từ cycle kế tiếp, không khởi động lại.'],
  'st.applies.restart': ['The batcher restarts itself after saving.', 'Batcher tự khởi động lại sau khi lưu.'],
  'st.applies.never': ['Can only be changed with an environment variable.', 'Chỉ đổi được bằng biến môi trường.'],
  'st.ignoresStored': [
    'Stored values are ignored: the batcher runs on its environment variables.',
    'Batcher đang bỏ qua các giá trị đã lưu và chạy bằng biến môi trường.',
  ],
  'st.source.stored': ['Set here', 'Lưu trên trang'],
  'st.source.environment': ['Environment', 'Biến môi trường'],
  'st.source.default': ['Default', 'Mặc định'],
  'st.set': ['Set', 'Đã đặt'],
  'st.notSet': ['Not set', 'Chưa đặt'],
  'st.changedAt': ['changed {time}', 'đổi lúc {time}'],
  'st.newValue': ['New value for {name}', 'Giá trị mới: {name}'],
  'st.secretHint': ['Write only. Leave empty to keep the current one.', 'Chỉ ghi, không hiện lại. Để trống thì giữ nguyên.'],
  'st.maskedHint': [
    'Part of this address is hidden. Leave empty to keep it, or type the whole new address.',
    'Một phần địa chỉ đang được che. Để trống thì giữ nguyên, hoặc nhập đầy đủ địa chỉ mới.',
  ],
  'st.reset': ['Back to the environment', 'Trả về giá trị của môi trường'],
  'st.resetPending': ['Saving goes back to {value}.', 'Khi lưu sẽ trở về {value}.'],
  'st.resetSecret': ["Saving goes back to the environment's value.", 'Khi lưu sẽ dùng lại giá trị của môi trường.'],
  'st.undo': ['Undo', 'Hoàn tác'],
  'st.origins': [
    'Only these origins: {origins}. To allow another, add it to CONSOLE_ALLOWED_ORIGINS and deploy again.',
    'Chỉ nhận các origin: {origins}. Muốn thêm, đưa vào biến CONSOLE_ALLOWED_ORIGINS rồi deploy lại.',
  ],
  'st.noOrigins': [
    'No origin is allowed yet. Add one to CONSOLE_ALLOWED_ORIGINS and deploy again.',
    'Chưa cho phép origin nào. Đưa vào biến CONSOLE_ALLOWED_ORIGINS rồi deploy lại.',
  ],
  'st.range': ['From {min} to {max}', 'Từ {min} tới {max}'],
  'st.min': ['At least {min}', 'Ít nhất {min}'],
  'st.max': ['At most {max}', 'Nhiều nhất {max}'],
  'st.unit': ['Unit for {name}', 'Đơn vị: {name}'],
  'unit.s': ['seconds', 'giây'],
  'unit.min': ['minutes', 'phút'],
  'unit.h': ['hours', 'giờ'],
  'st.review': ['Review changes', 'Xem lại thay đổi'],
  'st.discard': ['Discard', 'Bỏ thay đổi'],
  'st.try': ['Try the connection', 'Thử kết nối'],
  'st.trying': ['Trying…', 'Đang thử…'],
  'st.tryFirst': ['Try the connection before saving.', 'Cần thử kết nối trước khi lưu.'],
  'st.testOk': ['Connected', 'Kết nối được'],
  'st.testFail': ['Failed', 'Không kết nối được'],
  'st.head': ['Head', 'Head'],
  'st.l1': ['L1 API', 'L1 API'],
  'st.confirmTitle': ['Review before saving', 'Xem lại trước khi lưu'],
  'st.setting': ['Setting', 'Tham số'],
  'st.old': ['Old', 'Giá trị cũ'],
  'st.new': ['New', 'Giá trị mới'],
  'st.save': ['Save', 'Lưu'],
  'st.saving': ['Saving…', 'Đang lưu…'],
  'st.cancel': ['Cancel', 'Huỷ'],
  'st.secretNew': ['New value (hidden)', 'Giá trị mới (không hiện)'],
  'st.saved': ['Saved. It takes effect from the next cycle.', 'Đã lưu. Có tác dụng từ cycle kế tiếp.'],
  'st.savedRestart': [
    'Saved. The batcher restarts to apply it; a warning on the overview says if it could not.',
    'Đã lưu. Batcher khởi động lại để áp dụng; nếu không được, trang tổng quan sẽ có cảnh báo.',
  ],
  'st.err.number': ['Type a number.', 'Hãy nhập một số.'],
  'st.err.ambiguous': [
    'Write it without a thousands separator: 1500, or 1.5',
    'Viết không có dấu phân cách hàng nghìn: 1500, hoặc 1,5',
  ],
  'st.err.decimals': ['Too many decimals.', 'Quá nhiều chữ số thập phân.'],
  'st.err.whole': ['Type a whole number.', 'Hãy nhập một số nguyên.'],
  'st.err.range': ['Outside what is allowed.', 'Nằm ngoài khoảng cho phép.'],
  'st.fixFirst': ['Correct the marked fields first.', 'Hãy sửa các ô đang báo lỗi trước.'],
  'st.invalid': ['Not saved. Correct the marked fields.', 'Chưa lưu. Hãy sửa các ô đang báo lỗi.'],
  'st.batchesOpen': [
    'Not saved: the head cannot change while these batches or orders are not finished.',
    'Chưa lưu: chưa đổi được head khi các lô hoặc lệnh sau chưa xong.',
  ],
  'st.openOrders': ['Orders not yet in a batch', 'Lệnh chưa vào lô'],
  'st.leftOut': ['A saved value is left out and not in use.', 'Có giá trị đã lưu đang bị bỏ qua, không được dùng.'],
  'order.deposit': ['Deposit', 'Lệnh nạp'],
  'order.withdrawal': ['Withdrawal', 'Lệnh rút'],
  'st.cannotConnect': ['Not saved: the connection failed.', 'Chưa lưu: không kết nối được.'],
  'st.saveUnknown': [
    'No answer came, so it is unknown whether this was saved. Check the history below before saving again.',
    'Không nhận được phản hồi nên chưa rõ đã lưu hay chưa. Hãy xem lịch sử ở dưới trước khi lưu lại.',
  ],
  'st.history': ['History of changes', 'Lịch sử thay đổi'],
  'st.when': ['When', 'Thời gian'],
  'st.noHistory': ['Nothing has been changed here yet', 'Chưa có lần thay đổi nào'],
  'st.environmentValue': ['Environment', 'Theo môi trường'],
  'st.changedSecret': ['Changed', 'Đã đổi'],

  'restart.title': ['The batcher is restarting', 'Batcher đang khởi động lại'],
  'restart.body': [
    'The settings are saved. This page goes on when the batcher answers again.',
    'Đã lưu tham số. Trang sẽ tiếp tục khi batcher trả lời trở lại.',
  ],
  'restart.elapsed': ['Waiting for {time}', 'Đã chờ {time}'],
  'restart.slow': [
    'This is taking longer than usual. Check the logs of the container. A stored value that stops the batcher from starting is ignored, and this page then says so.',
    'Đang lâu hơn bình thường. Hãy xem log của container. Nếu giá trị đã lưu làm batcher không khởi động được thì batcher bỏ qua giá trị đó và trang này sẽ báo.',
  ],
  'restart.done': ['The batcher is back.', 'Batcher đã chạy trở lại.'],

  'set.DEPOSIT_FEE_LOVELACE': ['Deposit fee', 'Phí nạp'],
  'set.MAX_DEPOSIT_LOVELACE': ['Largest deposit', 'Mức nạp lớn nhất'],
  'set.WITHDRAWALS_PER_DAY': ['Withdrawals of one key in 24 hours', 'Số lần rút của mỗi khoá trong 24 giờ'],
  'set.PAUSE_BELOW_LOVELACE': ['Fee wallet: pause under', 'Ví phí: tạm dừng khi dưới'],
  'set.WARN_BELOW_LOVELACE': ['Fee wallet: warn under', 'Ví phí: cảnh báo khi dưới'],
  'set.NODE_WALLET_PAUSE_BELOW_LOVELACE': ['Node wallet: pause under', 'Ví của node: tạm dừng khi dưới'],
  'set.NODE_WALLET_WARN_BELOW_LOVELACE': ['Node wallet: warn under', 'Ví của node: cảnh báo khi dưới'],
  'set.HEAD_COLLATERAL_LOVELACE': ['Collateral put into the head', 'Collateral đưa vào head'],
  'set.WITHDRAWAL_BATCHES_BURST': ['Withdrawal batches in a row', 'Số lô rút liên tiếp'],
  'set.WITHDRAWAL_BATCH_REFILL_SECONDS': ['Time to earn one more withdrawal batch', 'Thời gian hồi một lô rút'],
  'set.DEPOSIT_STALL_SECONDS': ['A deposit batch is stalled after', 'Coi lô nạp là treo sau'],
  'set.DEPOSIT_WINDOW_SECONDS': ['Deposit window', 'Cửa sổ nạp'],
  'set.CONFIRMATION_BLOCKS': ['Confirmation blocks', 'Số block xác nhận'],
  'set.L1_REQUESTS_PER_SECOND': ['L1 requests per second', 'Số lần gọi L1 mỗi giây'],
  'set.RATE_LIMIT_IP_PER_MINUTE': ['Requests of one IP address per minute', 'Số yêu cầu mỗi phút của một địa chỉ IP'],
  'set.RATE_LIMIT_ADDRESS_PER_MINUTE': ['Transactions built for one wallet per minute', 'Số giao dịch dựng mỗi phút cho một ví'],
  'set.HYDRA_NODE_URL': ['Head node address', 'Địa chỉ node của head'],
  'set.HYDRA_NODE_TOKEN': ['Head node token', 'Token của head'],
  'set.L1_API_URL': ['L1 API address', 'Địa chỉ L1 API'],
  'set.L1_API_KEY': ['L1 API key', 'Khoá L1 API'],
  'set.CONTROL_PLANE_KEY_ID': ['Control-plane key id', 'Mã khoá của control-plane'],
  'set.CONTROL_PLANE_SECRET': ['Control-plane secret', 'Khoá bí mật của control-plane'],
  'set.HYDRAONE_WEBHOOK_URL': ['Webhook address', 'Địa chỉ webhook'],
  'set.HYDRAONE_WEBHOOK_KEY_ID': ['Webhook key id', 'Mã khoá của webhook'],
  'set.HYDRAONE_WEBHOOK_SECRET': ['Webhook secret', 'Khoá bí mật của webhook'],
  'set.BATCHER_SIGNING_KEY': ['Fee wallet key (address only)', 'Khoá ví phí (chỉ hiện địa chỉ)'],
  'set.OPERATOR_KEY_HASH': ['Operator key hash', 'Mã khoá thu phí'],
  'set.CARDANO_NETWORK': ['Network', 'Network'],
  'set.TRUSTED_PROXY_HEADER': ['Header of the proxy', 'Header của proxy'],
  'set.PORT': ['Port', 'Cổng'],
  'set.DATA_DIR': ['Data directory', 'Thư mục dữ liệu'],
  'set.SCRIPT_REFERENCE': ['Reference script', 'Reference script'],
  'set.SWAGGER_ENABLED': ['API documentation', 'Tài liệu API'],
} as const satisfies Record<string, readonly [string, string]>;

export type Key = keyof typeof STRINGS;

const has = (key: string): key is Key => Object.hasOwn(STRINGS, key);

export const fill = (template: string, params: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole));

export const t = (key: Key, params: Record<string, string | number> = {}): string =>
  fill(STRINGS[key][lang === 'vi' ? 1 : 0], params);

/** For names that come from the service: its own word when the page has none. */
export const label = (prefix: 'step' | 'kind' | 'state' | 'transfer' | 'head' | 'set' | 'order', name: string): string => {
  const key = `${prefix}.${name}`;
  return has(key) ? t(key) : name;
};
