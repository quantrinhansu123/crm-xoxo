export interface ShippingVoucherRecord {
    id: string;
    code?: string | null;
    amount?: number | string | null;
    status?: string | null;
}

export interface ShippingVoucherStepPatch {
    after2_delivery_fee?: number;
    after2_shipping_expense_transaction_id?: string | null;
    after2_shipping_expense_transaction_code?: string | null;
}

export type ShippingVoucherReconcileResult =
    | {
          ok: true;
          persistMarker: boolean;
          createdNew: boolean;
          transactionCode?: string | null;
          patch: ShippingVoucherStepPatch;
      }
    | {
          ok: false;
          errorMessage: string;
      };

export interface ReconcileShippingVoucherParams {
    existingTxId: unknown;
    existingTxCode?: string | null;
    recordedFee?: unknown;
    requestedFee: number;
    formatAmount: (amount: number) => string;
    fetchTransactionById: (id: string) => Promise<{
        transaction: ShippingVoucherRecord | null;
        notFound?: boolean;
    }>;
    createTransaction: () => Promise<{
        transaction: ShippingVoucherRecord | null;
        deduplicated?: boolean;
    }>;
}

export async function reconcileAfter2ShippingExpenseVoucher(
    params: ReconcileShippingVoucherParams
): Promise<ShippingVoucherReconcileResult> {
    const {
        existingTxId,
        existingTxCode,
        recordedFee,
        requestedFee,
        formatAmount,
        fetchTransactionById,
        createTransaction,
    } = params;

    const safeRequestedFee = Number.isFinite(requestedFee) ? requestedFee : 0;
    const recordedNum = Number(recordedFee);
    const hasValidRecordedFee = Number.isFinite(recordedNum) && recordedNum > 0;
    let clearedStaleMarker = false;

    const trimmedExistingId =
        typeof existingTxId === 'string' && existingTxId.trim() ? existingTxId.trim() : '';

    if (trimmedExistingId) {
        const fetched = await fetchTransactionById(trimmedExistingId);
        const liveTx = fetched.transaction;

        if (!fetched.notFound && liveTx && liveTx.status !== 'cancelled') {
            const liveAmount = Number(liveTx.amount);
            if (!Number.isFinite(liveAmount) || liveAmount <= 0) {
                return {
                    ok: false,
                    errorMessage: `Phiếu chi phí ship ${liveTx.code || existingTxCode || ''} có số tiền không hợp lệ. Vui lòng kiểm tra trong Sổ quỹ trước khi tiếp tục.`,
                };
            }
            if (Math.abs(liveAmount - safeRequestedFee) > 0.01) {
                return {
                    ok: false,
                    errorMessage: `Phiếu chi phí ship ${liveTx.code || existingTxCode || ''} đã được tạo với số tiền ${formatAmount(liveAmount)}, khác số tiền đang nhập (${formatAmount(safeRequestedFee)}). Vui lòng sửa hoặc hủy phiếu chi cũ trong Sổ quỹ nếu cần đổi số tiền.`,
                };
            }
            const needsSync =
                !hasValidRecordedFee ||
                Math.abs(recordedNum - liveAmount) > 0.01 ||
                (!existingTxCode && Boolean(liveTx.code));
            return {
                ok: true,
                persistMarker: needsSync,
                createdNew: false,
                transactionCode: liveTx.code || existingTxCode || null,
                patch: {
                    after2_delivery_fee: liveAmount,
                    after2_shipping_expense_transaction_id: liveTx.id,
                    after2_shipping_expense_transaction_code: liveTx.code || existingTxCode || null,
                },
            };
        }

        // Phiếu chi cũ đã bị hủy hoặc không còn tồn tại -> dọn marker cũ
        clearedStaleMarker = true;
        if (safeRequestedFee <= 0) {
            return {
                ok: true,
                persistMarker: true,
                createdNew: false,
                patch: {
                    after2_delivery_fee: 0,
                    after2_shipping_expense_transaction_id: null,
                    after2_shipping_expense_transaction_code: null,
                },
            };
        }
    } else if (existingTxId) {
        // Marker dạng legacy (vd: boolean true) không có UUID giao dịch để tra cứu trực tiếp
        if (hasValidRecordedFee) {
            if (Math.abs(recordedNum - safeRequestedFee) > 0.01) {
                return {
                    ok: false,
                    errorMessage: `Phiếu chi phí ship ${existingTxCode || ''} đã được ghi nhận với số tiền ${formatAmount(recordedNum)}, khác số tiền đang nhập (${formatAmount(safeRequestedFee)}). Vui lòng sửa hoặc hủy phiếu chi cũ trong Sổ quỹ nếu cần đổi số tiền.`,
                };
            }
            return {
                ok: true,
                persistMarker: false,
                createdNew: false,
                transactionCode: existingTxCode || null,
                patch: {},
            };
        }

        if (safeRequestedFee <= 0) {
            return {
                ok: false,
                errorMessage:
                    'Đã có dấu hiệu phiếu chi phí ship nhưng thiếu mã phiếu và số tiền xác thực. Vui lòng kiểm tra Sổ quỹ trước khi lưu.',
            };
        }
        // Có số tiền yêu cầu > 0 nhưng marker thiếu số tiền: gọi server với idempotency_key để server kiểm tra/khớp số tiền hoặc tạo mới
    }

    if (safeRequestedFee <= 0) {
        return {
            ok: true,
            persistMarker: clearedStaleMarker,
            createdNew: false,
            patch: clearedStaleMarker
                ? {
                      after2_delivery_fee: 0,
                      after2_shipping_expense_transaction_id: null,
                      after2_shipping_expense_transaction_code: null,
                  }
                : {},
        };
    }

    const created = await createTransaction();
    const createdTx = created.transaction;
    if (!createdTx?.id) {
        return {
            ok: false,
            errorMessage: 'Phản hồi tạo phiếu chi không hợp lệ',
        };
    }

    const voucherAmount = Number(createdTx.amount);
    if (!Number.isFinite(voucherAmount) || voucherAmount <= 0) {
        return {
            ok: false,
            errorMessage: `Phiếu chi ${createdTx.code || ''} trả về số tiền không hợp lệ.`,
        };
    }
    if (Math.abs(voucherAmount - safeRequestedFee) > 0.01) {
        return {
            ok: false,
            errorMessage: `Phiếu chi ${createdTx.code || ''} đã tồn tại với số tiền ${formatAmount(voucherAmount)}, khác số tiền đang nhập (${formatAmount(safeRequestedFee)}).`,
        };
    }

    return {
        ok: true,
        persistMarker: true,
        createdNew: !created.deduplicated,
        transactionCode: createdTx.code || null,
        patch: {
            after2_delivery_fee: voucherAmount,
            after2_shipping_expense_transaction_id: createdTx.id,
            after2_shipping_expense_transaction_code: createdTx.code || null,
        },
    };
}
