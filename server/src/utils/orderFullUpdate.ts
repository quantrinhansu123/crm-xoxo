import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '../config/supabase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { syncInvoiceWithOrder } from './billingHelper.js';
import { createOrderIncomeTransaction } from './paymentRecordsHelper.js';

export interface FullOrderUpdatePayload {
    customer_id: string;
    customer_items?: any[];
    sale_items?: any[];
    notes?: string;
    discount?: number;
    discount_type?: string;
    discount_value?: number;
    surcharges?: any[];
    paid_amount?: number;
    payment_method?: string;
}

const ORDER_DEPOSIT_TRANSACTION_NOTE_PREFIX = 'Phiếu thu cọc đơn hàng';
const LEGACY_ORDER_DEPOSIT_NOTE_MARKERS = [
    ORDER_DEPOSIT_TRANSACTION_NOTE_PREFIX,
    'Thanh toán tại chỗ khi tạo đơn',
    'Thanh toán khi cập nhật đơn',
];

export function isMissingOrderProductIdColumnError(
    error: { code?: string | null; message?: string | null } | null | undefined
): boolean {
    if (!error) return false;
    const msg = String(error.message || '').toLowerCase();
    // MUST explicitly name order_product_id — never swallow missing-column errors for unrelated columns!
    if (!msg.includes('order_product_id')) return false;
    return (
        error.code === 'PGRST204' ||
        error.code === '42703' ||
        msg.includes('does not exist') ||
        msg.includes('could not find')
    );
}

/**
 * Prevent deleting order_products that have ANY transactions or payment_records
 * linked via order_product_id (including cancelled rows, because ON DELETE SET NULL
 * would permanently wipe historical order_product_id audit links on every referencing row).
 */
export async function assertRemovedProductsHaveNoFinancialLinks(
    supabase: SupabaseClient,
    removedProducts: Array<{ id: string; name?: string | null; product_code?: string | null }>
): Promise<void> {
    if (!removedProducts || removedProducts.length === 0) return;
    const removedIds = removedProducts.map((p) => p.id).filter(Boolean);
    if (removedIds.length === 0) return;

    const productLabelById = new Map<string, string>(
        removedProducts.map((p) => [p.id, p.name || p.product_code || p.id])
    );

    const [txRes, payRes] = await Promise.all([
        supabase
            .from('transactions')
            .select('id, code, order_product_id')
            .in('order_product_id', removedIds)
            .limit(20),
        supabase
            .from('payment_records')
            .select('id, order_product_id')
            .in('order_product_id', removedIds)
            .limit(20),
    ]);

    if (txRes.error && !isMissingOrderProductIdColumnError(txRes.error)) {
        throw new ApiError('Lỗi kiểm tra phiếu thu/chi gắn sản phẩm trước khi xóa: ' + txRes.error.message, 500);
    }
    if (payRes.error && !isMissingOrderProductIdColumnError(payRes.error)) {
        throw new ApiError('Lỗi kiểm tra lịch sử thanh toán gắn sản phẩm trước khi xóa: ' + payRes.error.message, 500);
    }

    const linkedTxs = txRes.error ? [] : (txRes.data || []);
    const linkedPays = payRes.error ? [] : (payRes.data || []);

    if (linkedTxs.length > 0 || linkedPays.length > 0) {
        const affectedLabels = new Set<string>();
        for (const t of linkedTxs) {
            if (t.order_product_id) affectedLabels.add(productLabelById.get(t.order_product_id) || t.order_product_id);
        }
        for (const p of linkedPays) {
            if (p.order_product_id) affectedLabels.add(productLabelById.get(p.order_product_id) || p.order_product_id);
        }
        const txCodes = linkedTxs.map((t: any) => t.code).filter(Boolean);
        throw new ApiError(
            `Không thể xóa sản phẩm (${Array.from(affectedLabels).join(', ')}) khỏi đơn hàng vì có ${linkedTxs.length} phiếu thu/chi${txCodes.length > 0 ? ` (${txCodes.join(', ')})` : ''} và ${linkedPays.length} bản ghi thanh toán (kể cả chứng từ đã hủy) gắn trực tiếp với sản phẩm này. Xóa sản phẩm sẽ làm mất liên kết lịch sử chứng từ.`,
            409
        );
    }
}

export const assertRemovedProductsHaveNoActiveFinancialLinks = assertRemovedProductsHaveNoFinancialLinks;

interface DepositTransactionSnapshot {
    id: string;
    amount: number;
    payment_method: string | null;
    status: string | null;
    notes: string | null;
    updated_at?: string | null;
}

async function findExistingOrderDepositTransaction(orderId: string): Promise<DepositTransactionSnapshot | null> {
    const { data: orderTransactions, error: fetchErr } = await supabaseAdmin
        .from('transactions')
        .select('id, amount, payment_method, status, notes, created_at, updated_at, category')
        .eq('order_id', orderId)
        .eq('type', 'income')
        .neq('status', 'cancelled')
        .order('created_at', { ascending: true })
        .limit(50);

    if (fetchErr) {
        console.error('[OrderUpdateFull] Failed reading order transactions:', fetchErr);
        throw new ApiError('Lỗi đọc phiếu thu cọc đơn hàng: ' + fetchErr.message, 500);
    }

    const existingTransaction = (orderTransactions || []).find((transaction: any) => {
        const notes = String(transaction?.notes || '');
        const category = String(transaction?.category || '');
        const isDepositCategory = category === 'Tiền cọc' || category === 'Thanh toán đơn hàng' || category === 'Đặt cọc';
        return isDepositCategory && LEGACY_ORDER_DEPOSIT_NOTE_MARKERS.some(marker => notes.includes(marker));
    });

    if (!existingTransaction) return null;
    return {
        id: existingTransaction.id,
        amount: Number(existingTransaction.amount) || 0,
        payment_method: existingTransaction.payment_method ?? null,
        status: existingTransaction.status ?? null,
        notes: existingTransaction.notes ?? null,
        updated_at: existingTransaction.updated_at ?? null,
    };
}

async function syncOrderPaymentTransaction(
    order: any,
    existingTransaction: DepositTransactionSnapshot | null,
    paidAmountValue: number,
    paymentMethod: string | undefined,
    userId: string
): Promise<{ action: 'none' | 'cancelled' | 'updated' | 'created'; createdId?: string }> {
    if (paidAmountValue <= 0) {
        if (existingTransaction) {
            const { error } = await supabaseAdmin
                .from('transactions')
                .update({
                    status: 'cancelled',
                    updated_at: new Date().toISOString(),
                })
                .eq('id', existingTransaction.id);
            if (error) {
                console.error('[OrderUpdateFull] Transaction cancellation failed:', error);
                throw new ApiError('Lỗi hủy phiếu thu cọc đơn hàng: ' + error.message, 500);
            }
            return { action: 'cancelled' };
        }
        return { action: 'none' };
    }

    const transactionPayload = {
        amount: paidAmountValue,
        payment_method: paymentMethod || existingTransaction?.payment_method || 'cash',
        notes: `${ORDER_DEPOSIT_TRANSACTION_NOTE_PREFIX} - ${order.order_code}`,
        updated_at: new Date().toISOString(),
    };

    if (existingTransaction) {
        const { error } = await supabaseAdmin
            .from('transactions')
            .update(transactionPayload)
            .eq('id', existingTransaction.id);
        if (error) {
            console.error('[OrderUpdateFull] Transaction update failed:', error);
            throw new ApiError('Lỗi cập nhật phiếu thu cọc đơn hàng: ' + error.message, 500);
        }
        return { action: 'updated' };
    }

    const created = await createOrderIncomeTransaction({
        orderId: order.id,
        orderCode: order.order_code,
        amount: paidAmountValue,
        paymentMethod: paymentMethod || 'cash',
        notes: `${ORDER_DEPOSIT_TRANSACTION_NOTE_PREFIX} - ${order.order_code}`,
        createdBy: userId,
        category: 'Tiền cọc',
    });

    if (!created?.id) {
        throw new ApiError('Không thể tạo phiếu thu cọc đơn hàng trong Sổ quỹ', 500);
    }

    return { action: 'created', createdId: created.id };
}

export function resolveProductSnapshotMatches(
    incomingItems: any[],
    oldProductsSnapshot: any[],
    orderId: string
): Map<number, any> {
    const snaps = [...(oldProductsSnapshot || [])];
    const usedOldProductIds = new Set<string>();
    const matchedOldProductByIndex = new Map<number, any>();
    const norm = (v: unknown) => String(v || '').trim().toLowerCase();

    // Pass 1: Khớp chính xác theo id hoặc product_code trước để item không có id không thể chiếm snapshot của item khác
    for (let i = 0; i < incomingItems.length; i++) {
        const item = incomingItems[i];
        let matched: any = null;
        if (item?.id) {
            matched = snaps.find((p) => p.id === item.id && !usedOldProductIds.has(p.id)) || null;
        }
        if (!matched && item?.product_code) {
            matched = snaps.find((p) => p.product_code === item.product_code && !usedOldProductIds.has(p.id)) || null;
        }
        if (matched) {
            usedOldProductIds.add(matched.id);
            matchedOldProductByIndex.set(i, matched);
        }
    }

    // Helper: khớp 1-1 không phụ thuộc thứ tự mảng và kiểm tra mơ hồ theo CẢ HAI CHIỀU
    // (1 item khớp nhiều snapshot HOẶC nhiều item chưa khớp cùng tranh 1 snapshot)
    const runUnambiguousPass = (
        label: 'detailed' | 'name_type',
        predicate: (snap: any, item: any) => boolean
    ) => {
        const candidatesByIndex = new Map<number, any[]>();
        const claimCountBySnapId = new Map<string, number>();

        for (let i = 0; i < incomingItems.length; i++) {
            if (matchedOldProductByIndex.has(i)) continue;
            const item = incomingItems[i];
            const candidates = snaps.filter((p) => !usedOldProductIds.has(p.id) && predicate(p, item));
            if (candidates.length > 1) {
                console.warn(
                    `[orderFullUpdate] Ambiguous ${label} product snapshot match for order ${orderId}, item[${i}]="${item?.name}" (${candidates.length} candidates)`
                );
                throw new ApiError(
                    `Không thể xác định duy nhất sản phẩm "${item?.name || `#${i + 1}`}" trong đơn hàng (trùng ${candidates.length} sản phẩm cùng ${label === 'detailed' ? 'tên/thuộc tính' : 'tên'} và thiếu ID/mã sản phẩm). Vui lòng tải lại trang đơn hàng rồi thử sửa lại để tránh lẫn ảnh/tiến trình.`,
                    409
                );
            }
            if (candidates.length === 1) {
                candidatesByIndex.set(i, candidates);
                const snapId = candidates[0].id;
                claimCountBySnapId.set(snapId, (claimCountBySnapId.get(snapId) || 0) + 1);
            }
        }

        for (const [idx, candidates] of candidatesByIndex.entries()) {
            const snap = candidates[0];
            const claimCount = claimCountBySnapId.get(snap.id) || 0;
            if (claimCount > 1) {
                const item = incomingItems[idx];
                console.warn(
                    `[orderFullUpdate] Competing ${label} product snapshot match for order ${orderId}, snapshot=${snap.id} claimed by ${claimCount} items`
                );
                throw new ApiError(
                    `Có ${claimCount} sản phẩm cùng ${label === 'detailed' ? 'tên/thuộc tính' : 'tên'} "${item?.name || `#${idx + 1}`}" thiếu ID/mã định danh nên không thể xác định sản phẩm nào giữ ảnh và tiến trình cũ. Vui lòng tải lại trang đơn hàng trước khi lưu.`,
                    409
                );
            }
            usedOldProductIds.add(snap.id);
            matchedOldProductByIndex.set(idx, snap);
        }
    };

    // Pass 2: Khớp theo đầy đủ thuộc tính (name + type + brand + color + size), độc lập thứ tự mảng
    runUnambiguousPass(
        'detailed',
        (p, item) =>
            norm(p.name) === norm(item?.name) &&
            (!item?.type || norm(p.type) === norm(item.type)) &&
            norm(p.brand) === norm(item?.brand) &&
            norm(p.color) === norm(item?.color) &&
            norm(p.size) === norm(item?.size)
    );

    // Pass 3: Với phần còn lại, chỉ khớp theo name + type khi là duy nhất theo cả hai chiều
    runUnambiguousPass(
        'name_type',
        (p, item) =>
            norm(p.name) === norm(item?.name) &&
            (!item?.type || norm(p.type) === norm(item.type))
    );

    return matchedOldProductByIndex;
}

/**
 * Unambiguous service snapshot matching for a product:
 * - Pass 1: exact `order_product_service_id` (uniquely distinguishes duplicate services on the same product)
 * - Pass 2: catalog ID (`service_id`/`package_id`), bi-directional ambiguity check -> throws 409
 * - Pass 3: normalized `item_name`, bi-directional ambiguity check -> throws 409
 */
export function resolveServiceSnapshotMatches<T extends { id: string; item_type?: string | null; service_id?: string | null; package_id?: string | null; item_name?: string | null }>(
    incomingSvcs: any[],
    oldSvcs: T[],
    productLabel: string
): Map<number, T> {
    const snaps = [...(oldSvcs || [])];
    const usedIds = new Set<string>();
    const matchedByIndex = new Map<number, T>();
    const norm = (v: unknown) => String(v || '').trim().toLowerCase();

    // Pass 1: exact order_product_service_id
    for (let i = 0; i < incomingSvcs.length; i++) {
        const svc = incomingSvcs[i];
        const rowId = typeof svc?.order_product_service_id === 'string' ? svc.order_product_service_id.trim() : '';
        if (!rowId) continue;
        const found = snaps.find((s) => s.id === rowId && !usedIds.has(s.id));
        if (found) {
            usedIds.add(found.id);
            matchedByIndex.set(i, found);
        }
    }

    const runPass = (label: 'catalog' | 'name', predicate: (snap: T, svc: any) => boolean) => {
        const candidatesByIndex = new Map<number, T[]>();
        const claimCountBySnapId = new Map<string, number>();

        for (let i = 0; i < incomingSvcs.length; i++) {
            if (matchedByIndex.has(i)) continue;
            const svc = incomingSvcs[i];
            const candidates = snaps.filter((s) => !usedIds.has(s.id) && predicate(s, svc));
            if (candidates.length > 1) {
                throw new ApiError(
                    `Không thể xác định duy nhất dịch vụ "${svc?.name || `#${i + 1}`}" trên sản phẩm "${productLabel}" (trùng ${candidates.length} dịch vụ cùng ${label === 'catalog' ? 'mã dịch vụ' : 'tên'} và thiếu order_product_service_id). Vui lòng tải lại trang đơn hàng rồi thử lưu lại để tránh lẫn KTV/tiến trình.`,
                    409
                );
            }
            if (candidates.length === 1) {
                candidatesByIndex.set(i, candidates);
                const snapId = candidates[0].id;
                claimCountBySnapId.set(snapId, (claimCountBySnapId.get(snapId) || 0) + 1);
            }
        }

        for (const [idx, candidates] of candidatesByIndex.entries()) {
            const snap = candidates[0];
            const claimCount = claimCountBySnapId.get(snap.id) || 0;
            if (claimCount > 1) {
                const svc = incomingSvcs[idx];
                throw new ApiError(
                    `Có ${claimCount} dịch vụ trùng "${svc?.name || `#${idx + 1}`}" trên sản phẩm "${productLabel}" thiếu order_product_service_id nên không thể xác định dịch vụ nào giữ KTV và tiến trình cũ. Vui lòng tải lại trang đơn hàng trước khi lưu.`,
                    409
                );
            }
            usedIds.add(snap.id);
            matchedByIndex.set(idx, snap);
        }
    };

    // Pass 2: catalog ID
    runPass('catalog', (s, svc) => {
        const catalogId = svc?.id || svc?.service_id || svc?.package_id || null;
        if (!catalogId) return false;
        if (svc?.type === 'package' || s.item_type === 'package') return s.package_id === catalogId;
        return s.service_id === catalogId;
    });

    // Pass 3: item name
    runPass('name', (s, svc) => {
        const name = norm(svc?.name);
        return Boolean(name) && norm(s.item_name) === name;
    });

    return matchedByIndex;
}

/**
 * Unambiguous add-on `order_items` (`sale_items`) snapshot matching so matched add-on items
 * update IN-PLACE (preserving UUID, item_code, phase, and steps) instead of delete+reinsert.
 */
export function resolveSaleItemSnapshotMatches<T extends { id: string; product_id?: string | null; item_code?: string | null; item_name?: string | null }>(
    incomingSaleItems: any[],
    oldItems: T[],
    orderId: string
): Map<number, T> {
    const snaps = [...(oldItems || [])];
    const usedIds = new Set<string>();
    const matchedByIndex = new Map<number, T>();
    const norm = (v: unknown) => String(v || '').trim().toLowerCase();

    // Pass 1: exact order_item_id or item_code
    for (let i = 0; i < incomingSaleItems.length; i++) {
        const item = incomingSaleItems[i];
        const rowId = typeof item?.order_item_id === 'string' ? item.order_item_id.trim() : '';
        let found: T | undefined;
        if (rowId) {
            found = snaps.find((s) => s.id === rowId && !usedIds.has(s.id));
        }
        if (!found && item?.item_code) {
            found = snaps.find((s) => s.item_code === item.item_code && !usedIds.has(s.id));
        }
        if (found) {
            usedIds.add(found.id);
            matchedByIndex.set(i, found);
        }
    }

    const runPass = (label: 'product_id' | 'name', predicate: (snap: T, item: any) => boolean) => {
        const candidatesByIndex = new Map<number, T[]>();
        const claimCountBySnapId = new Map<string, number>();

        for (let i = 0; i < incomingSaleItems.length; i++) {
            if (matchedByIndex.has(i)) continue;
            const item = incomingSaleItems[i];
            const candidates = snaps.filter((s) => !usedIds.has(s.id) && predicate(s, item));
            if (candidates.length > 1) {
                throw new ApiError(
                    `Không thể xác định duy nhất sản phẩm bán kèm "${item?.name || `#${i + 1}`}" trong đơn ${orderId} (trùng ${candidates.length} mục cùng ${label === 'product_id' ? 'mã sản phẩm' : 'tên'} và thiếu order_item_id). Vui lòng tải lại trang đơn hàng trước khi lưu.`,
                    409
                );
            }
            if (candidates.length === 1) {
                candidatesByIndex.set(i, candidates);
                const snapId = candidates[0].id;
                claimCountBySnapId.set(snapId, (claimCountBySnapId.get(snapId) || 0) + 1);
            }
        }

        for (const [idx, candidates] of candidatesByIndex.entries()) {
            const snap = candidates[0];
            const claimCount = claimCountBySnapId.get(snap.id) || 0;
            if (claimCount > 1) {
                const item = incomingSaleItems[idx];
                throw new ApiError(
                    `Có ${claimCount} sản phẩm bán kèm trùng "${item?.name || `#${idx + 1}`}" thiếu order_item_id. Vui lòng tải lại trang đơn hàng trước khi lưu.`,
                    409
                );
            }
            usedIds.add(snap.id);
            matchedByIndex.set(idx, snap);
        }
    };

    // Pass 2: product_id
    runPass('product_id', (s, item) => Boolean(item?.product_id) && s.product_id === item.product_id);

    // Pass 3: item_name
    runPass('name', (s, item) => {
        const name = norm(item?.name);
        return Boolean(name) && norm(s.item_name) === name;
    });

    return matchedByIndex;
}

export async function applyFullOrderUpdate(orderId: string, payload: FullOrderUpdatePayload, userId: string) {
    const { customer_id, customer_items, sale_items, notes, discount, discount_type, discount_value, surcharges, paid_amount, payment_method } = payload;

    // ── BƯỚC 1: Đọc TOÀN BỘ snapshot & kiểm tra khớp + kiểm tra ràng buộc FK TRƯỚC khi mutate bất kỳ bảng nào ──
    const { data: existingOrder, error: existingOrderErr } = await supabaseAdmin
        .from('orders')
        .select('*')
        .eq('id', orderId)
        .single();

    if (existingOrderErr) {
        throw new ApiError('Lỗi đọc thông tin đơn hàng: ' + existingOrderErr.message, 500);
    }
    if (!existingOrder) {
        throw new ApiError('Không tìm thấy đơn hàng', 404);
    }

    const { data: oldItems, error: oldItemsErr } = await supabaseAdmin
        .from('order_items')
        .select('*')
        .eq('order_id', orderId);

    if (oldItemsErr) {
        throw new ApiError('Không thể đọc snapshot hạng mục bán kèm hiện tại: ' + oldItemsErr.message, 500);
    }

    const oldItemsList = oldItems || [];
    const oldItemById = new Map<string, any>(oldItemsList.map((it: any) => [it.id, it]));
    const oldItemIds = oldItemsList.map((it: any) => it.id).filter(Boolean);
    let oldItemSales: any[] = [];
    let oldItemStepsSnap: any[] = [];
    if (oldItemIds.length > 0) {
        const [itemSalesRes, itemStepsRes] = await Promise.all([
            supabaseAdmin.from('order_item_sales').select('*').in('order_item_id', oldItemIds),
            supabaseAdmin.from('order_item_steps').select('*').in('order_item_id', oldItemIds),
        ]);
        if (itemSalesRes.error) {
            throw new ApiError('Không thể đọc snapshot phân bổ sale bán kèm: ' + itemSalesRes.error.message, 500);
        }
        if (itemStepsRes.error) {
            throw new ApiError('Không thể đọc snapshot bước kỹ thuật hạng mục bán kèm: ' + itemStepsRes.error.message, 500);
        }
        oldItemSales = itemSalesRes.data || [];
        oldItemStepsSnap = itemStepsRes.data || [];
    }

    const { data: oldProductsSnapshot, error: oldProductsErr } = await supabaseAdmin
        .from('order_products')
        .select('*')
        .eq('order_id', orderId)
        .order('product_code', { ascending: true })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true });

    if (oldProductsErr) {
        throw new ApiError('Không thể đọc snapshot sản phẩm hiện tại của đơn hàng: ' + oldProductsErr.message, 500);
    }

    const oldProductsList = oldProductsSnapshot || [];
    const oldProductById = new Map<string, any>(oldProductsList.map((p: any) => [p.id, p]));

    type OldSvcSnap = Record<string, any> & {
        id: string;
        order_product_id: string;
        steps: any[];
    };

    const oldSvcByProductId = new Map<string, OldSvcSnap[]>();
    const oldSvcById = new Map<string, any>();
    let oldSvcsSnap: any[] = [];
    let oldStepsSnap: any[] = [];
    let oldSvcTechsSnap: any[] = [];
    let oldSvcSalesSnap: any[] = [];

    if (oldProductsList.length > 0) {
        const productIds = oldProductsList.map((p: any) => p.id);
        const { data: svcsRows, error: oldSvcsErr } = await supabaseAdmin
            .from('order_product_services')
            .select('*')
            .in('order_product_id', productIds)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true });

        if (oldSvcsErr) {
            throw new ApiError('Không thể đọc snapshot dịch vụ hiện tại của đơn hàng: ' + oldSvcsErr.message, 500);
        }
        oldSvcsSnap = svcsRows || [];
        for (const s of oldSvcsSnap) {
            oldSvcById.set(s.id, s);
        }

        const svcIds = oldSvcsSnap.map((s: any) => s.id);
        const stepsBySvcId = new Map<string, any[]>();
        if (svcIds.length > 0) {
            const [stepsRes, techsRes, salesRes] = await Promise.all([
                supabaseAdmin.from('order_item_steps').select('*').in('order_product_service_id', svcIds),
                supabaseAdmin.from('order_product_service_technicians').select('*').in('order_product_service_id', svcIds),
                supabaseAdmin.from('order_product_service_sales').select('*').in('order_product_service_id', svcIds),
            ]);
            if (stepsRes.error) {
                throw new ApiError('Không thể đọc snapshot các bước kỹ thuật hiện tại: ' + stepsRes.error.message, 500);
            }
            if (techsRes.error) {
                throw new ApiError('Không thể đọc snapshot KTV dịch vụ hiện tại: ' + techsRes.error.message, 500);
            }
            if (salesRes.error) {
                throw new ApiError('Không thể đọc snapshot Sale dịch vụ hiện tại: ' + salesRes.error.message, 500);
            }
            oldStepsSnap = stepsRes.data || [];
            oldSvcTechsSnap = techsRes.data || [];
            oldSvcSalesSnap = salesRes.data || [];

            for (const step of oldStepsSnap) {
                const key = step.order_product_service_id;
                if (!stepsBySvcId.has(key)) stepsBySvcId.set(key, []);
                stepsBySvcId.get(key)!.push(step);
            }
        }

        for (const svc of oldSvcsSnap) {
            const list = oldSvcByProductId.get(svc.order_product_id) || [];
            list.push({ ...svc, steps: stepsBySvcId.get(svc.id) || [] });
            oldSvcByProductId.set(svc.order_product_id, list);
        }
    }

    // Kiểm tra khớp sản phẩm TRƯỚC khi mutate (fail-fast 409 nếu trùng tên mơ hồ)
    const incomingItems = Array.isArray(customer_items) ? customer_items : [];
    const matchedOldProductByIndex = resolveProductSnapshotMatches(
        incomingItems,
        oldProductsList,
        orderId
    );
    const matchOldProduct = (_item: any, index: number) => matchedOldProductByIndex.get(index) || null;
    const matchedOldProductIds = new Set<string>(
        Array.from(matchedOldProductByIndex.values()).map((p: any) => p.id)
    );
    const removedOldProducts = oldProductsList.filter((p: any) => !matchedOldProductIds.has(p.id));

    // Chặn xóa sản phẩm đang có phiếu thu/chi hoặc payment_records gắn order_product_id (kể cả đã hủy vì ON DELETE SET NULL)
    await assertRemovedProductsHaveNoFinancialLinks(supabaseAdmin, removedOldProducts);

    // Kiểm tra khớp dịch vụ trên tất cả sản phẩm đã khớp TRƯỚC khi mutate (fail-fast 409 nếu trùng dịch vụ thiếu order_product_service_id)
    const matchedServicesByProductIndex = new Map<number, Map<number, OldSvcSnap>>();
    for (let i = 0; i < incomingItems.length; i++) {
        const oldProduct = matchOldProduct(incomingItems[i], i);
        if (!oldProduct) continue;
        const oldSvcsForProduct = oldSvcByProductId.get(oldProduct.id) || [];
        const incomingSvcs = Array.isArray(incomingItems[i]?.services) ? incomingItems[i].services : [];
        matchedServicesByProductIndex.set(
            i,
            resolveServiceSnapshotMatches(
                incomingSvcs,
                oldSvcsForProduct,
                incomingItems[i]?.name || oldProduct.name || oldProduct.product_code || oldProduct.id
            )
        );
    }

    // Kiểm tra khớp hạng mục bán kèm (sale_items) TRƯỚC khi mutate để cập nhật tại chỗ (giữ nguyên UUID)
    const incomingSaleItems = Array.isArray(sale_items) ? sale_items : [];
    const matchedOldSaleItemByIndex = resolveSaleItemSnapshotMatches(
        incomingSaleItems,
        oldItemsList,
        orderId
    );
    const matchedOldSaleItemIds = new Set<string>(
        Array.from(matchedOldSaleItemByIndex.values()).map((it: any) => it.id)
    );
    const removedOldSaleItems = oldItemsList.filter((it: any) => !matchedOldSaleItemIds.has(it.id));

    // Đọc snapshot phiếu thu cọc hiện có TRƯỚC khi mutate để có thể rollback đồng bộ
    const existingDepositTx = await findExistingOrderDepositTransaction(orderId);

    let subtotal = 0;
    for (const item of incomingItems) {
        if (item.services && Array.isArray(item.services)) {
            for (const svc of item.services) {
                subtotal += Number(svc.price) || 0;
            }
        }
        subtotal += Number(item.surcharge_amount) || 0;
    }
    if (incomingSaleItems.length > 0) {
        for (const item of incomingSaleItems) {
            subtotal += (Number(item.quantity) || 1) * (Number(item.unit_price) || 0);
            subtotal += Number(item.surcharge_amount) || 0;
        }
    }

    const discountAmount = Number(discount) || 0;
    const topLevelSurchargeAmount = Array.isArray(surcharges)
        ? surcharges.reduce((sum: number, surcharge: any) => sum + (Number(surcharge?.amount) || 0), 0)
        : 0;
    const paidAmountValue = Number(paid_amount) || 0;
    const totalAmount = Math.max(0, subtotal - discountAmount + topLevelSurchargeAmount);
    const remainingDebt = Math.max(0, totalAmount - paidAmountValue);

    const restoredPhases: string[] = [];

    // Theo dõi chính xác TỪNG bảng CHỈ SAU KHI mutation đó thực sự thành công để rollback chính xác (không 23505)
    let orderUpdated = false;
    let depositTxAction: 'none' | 'cancelled' | 'updated' | 'created' = 'none';
    let createdDepositTxId: string | null = null;
    const insertedProductIds: string[] = [];
    const insertedServiceIds: string[] = [];
    const updatedOldProductIds = new Set<string>();
    const deletedOldProductIds = new Set<string>();
    const updatedOldServiceIds = new Set<string>();
    const deletedOldServiceIds = new Set<string>();
    const deletedTechsSvcIds = new Set<string>();
    const deletedSalesSvcIds = new Set<string>();
    const deletedStepsSvcIds = new Set<string>();
    const insertedSaleItemIds: string[] = [];
    const updatedOldSaleItemIds = new Set<string>();
    const deletedOldSaleItemIds = new Set<string>();
    const deletedSaleItemSalesIds = new Set<string>();
    const deletedSaleItemStepsIds = new Set<string>();
    const stockAdjustments: Array<{ productId: string; delta: number }> = [];

    const rollbackFullUpdate = async (): Promise<string[]> => {
        const rollbackErrors: string[] = [];
        const recordRollbackErr = (step: string, err: { message?: string } | null | undefined) => {
            if (!err) return;
            const msg = `${step}: ${err.message || 'unknown error'}`;
            rollbackErrors.push(msg);
            console.error(`[orderFullUpdate] Rollback ${msg}`);
        };

        // 1. Hoàn tác phiếu thu cọc nếu đã thay đổi/tạo mới
        if (depositTxAction === 'created' && createdDepositTxId) {
            const delDep = await supabaseAdmin.from('transactions').delete().eq('id', createdDepositTxId);
            if (delDep.error) {
                const cancelDep = await supabaseAdmin
                    .from('transactions')
                    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
                    .eq('id', createdDepositTxId);
                recordRollbackErr(`revert created deposit transaction(${createdDepositTxId})`, cancelDep.error);
            }
        } else if ((depositTxAction === 'updated' || depositTxAction === 'cancelled') && existingDepositTx) {
            const restDep = await supabaseAdmin
                .from('transactions')
                .update({
                    amount: existingDepositTx.amount,
                    payment_method: existingDepositTx.payment_method,
                    status: existingDepositTx.status,
                    notes: existingDepositTx.notes,
                    updated_at: existingDepositTx.updated_at || new Date().toISOString(),
                })
                .eq('id', existingDepositTx.id);
            recordRollbackErr(`restore deposit transaction(${existingDepositTx.id})`, restDep.error);
        }

        // 2. Xóa các dịch vụ & sản phẩm MỚI tạo (KHÔNG xóa các order_products cũ đã khớp để giữ nguyên FK)
        if (insertedServiceIds.length > 0) {
            const r1 = await supabaseAdmin.from('order_product_service_technicians').delete().in('order_product_service_id', insertedServiceIds);
            recordRollbackErr('delete inserted svc techs', r1.error);
            const r2 = await supabaseAdmin.from('order_product_service_sales').delete().in('order_product_service_id', insertedServiceIds);
            recordRollbackErr('delete inserted svc sales', r2.error);
            const r3 = await supabaseAdmin.from('order_item_steps').delete().in('order_product_service_id', insertedServiceIds);
            recordRollbackErr('delete inserted svc steps', r3.error);
            const r4 = await supabaseAdmin.from('order_product_services').delete().in('id', insertedServiceIds);
            recordRollbackErr('delete inserted svcs', r4.error);
        }
        if (insertedProductIds.length > 0) {
            const r5 = await supabaseAdmin.from('order_products').delete().in('id', insertedProductIds);
            recordRollbackErr('delete inserted products', r5.error);
        }

        // 3. Khôi phục các order_products cũ: UPDATE tại chỗ cho sản phẩm đã khớp, INSERT lại phần đã xóa
        if (updatedOldProductIds.size > 0) {
            const tmpSuffix = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
            for (const prodId of updatedOldProductIds) {
                const tmpRes = await supabaseAdmin
                    .from('order_products')
                    .update({ product_code: `__rb_${prodId.slice(0, 8)}_${tmpSuffix}` })
                    .eq('id', prodId);
                recordRollbackErr(`temp rename product_code(${prodId})`, tmpRes.error);
            }
            for (const prodId of updatedOldProductIds) {
                const snap = oldProductById.get(prodId);
                if (!snap) continue;
                const { id: _id, ...restoreFields } = snap;
                const updRes = await supabaseAdmin
                    .from('order_products')
                    .update(restoreFields)
                    .eq('id', prodId);
                recordRollbackErr(`restore order_products(${prodId})`, updRes.error);
            }
        }
        if (deletedOldProductIds.size > 0) {
            const toRestoreProds = oldProductsList.filter((p: any) => deletedOldProductIds.has(p.id));
            if (toRestoreProds.length > 0) {
                const insProds = await supabaseAdmin.from('order_products').insert(toRestoreProds);
                recordRollbackErr('restore deleted order_products', insProds.error);
            }
        }

        // 4. Khôi phục các order_product_services cũ: UPDATE tại chỗ & INSERT lại phần đã xóa
        if (updatedOldServiceIds.size > 0) {
            for (const svcId of updatedOldServiceIds) {
                const snap = oldSvcById.get(svcId);
                if (!snap) continue;
                const { id: _id, ...restoreFields } = snap;
                const updSvc = await supabaseAdmin
                    .from('order_product_services')
                    .update(restoreFields)
                    .eq('id', svcId);
                recordRollbackErr(`restore order_product_services(${svcId})`, updSvc.error);
            }
        }
        if (deletedOldServiceIds.size > 0) {
            const toRestoreSvcs = oldSvcsSnap.filter((s: any) => deletedOldServiceIds.has(s.id));
            if (toRestoreSvcs.length > 0) {
                const insSvcs = await supabaseAdmin.from('order_product_services').insert(toRestoreSvcs);
                recordRollbackErr('restore deleted order_product_services', insSvcs.error);
            }
        }

        // 5. Khôi phục phân công KTV, Sale & bước kỹ thuật CHỈ cho các dịch vụ thực sự đã xóa bảng tương ứng
        if (deletedTechsSvcIds.size > 0) {
            const techSvcIds = Array.from(deletedTechsSvcIds);
            const d1 = await supabaseAdmin.from('order_product_service_technicians').delete().in('order_product_service_id', techSvcIds);
            recordRollbackErr('clear modified svc techs', d1.error);
            const techsToRestore = oldSvcTechsSnap.filter((t: any) => deletedTechsSvcIds.has(t.order_product_service_id));
            if (techsToRestore.length > 0) {
                const insTechs = await supabaseAdmin.from('order_product_service_technicians').insert(techsToRestore);
                recordRollbackErr('restore techs', insTechs.error);
            }
        }
        if (deletedSalesSvcIds.size > 0) {
            const saleSvcIds = Array.from(deletedSalesSvcIds);
            const d2 = await supabaseAdmin.from('order_product_service_sales').delete().in('order_product_service_id', saleSvcIds);
            recordRollbackErr('clear modified svc sales', d2.error);
            const salesToRestore = oldSvcSalesSnap.filter((s: any) => deletedSalesSvcIds.has(s.order_product_service_id));
            if (salesToRestore.length > 0) {
                const insSales = await supabaseAdmin.from('order_product_service_sales').insert(salesToRestore);
                recordRollbackErr('restore svc sales', insSales.error);
            }
        }
        if (deletedStepsSvcIds.size > 0) {
            const stepSvcIds = Array.from(deletedStepsSvcIds);
            const d3 = await supabaseAdmin.from('order_item_steps').delete().in('order_product_service_id', stepSvcIds);
            recordRollbackErr('clear modified svc steps', d3.error);
            const stepsToRestore = oldStepsSnap.filter((st: any) => deletedStepsSvcIds.has(st.order_product_service_id));
            if (stepsToRestore.length > 0) {
                const insSteps = await supabaseAdmin.from('order_item_steps').insert(stepsToRestore);
                recordRollbackErr('restore svc steps', insSteps.error);
            }
        }

        // 6. Khôi phục hạng mục bán kèm (order_items) CHỈ cho những dòng/bảng thực sự đã bị sửa/xóa/thêm
        if (insertedSaleItemIds.length > 0) {
            const delInsSales = await supabaseAdmin.from('order_item_sales').delete().in('order_item_id', insertedSaleItemIds);
            recordRollbackErr('delete inserted order_item_sales', delInsSales.error);
            const delInsItems = await supabaseAdmin.from('order_items').delete().in('id', insertedSaleItemIds);
            recordRollbackErr('delete inserted order_items', delInsItems.error);
        }
        if (updatedOldSaleItemIds.size > 0) {
            for (const itemId of updatedOldSaleItemIds) {
                const snap = oldItemById.get(itemId);
                if (!snap) continue;
                const { id: _id, ...restoreFields } = snap;
                const updIt = await supabaseAdmin.from('order_items').update(restoreFields).eq('id', itemId);
                recordRollbackErr(`restore order_items(${itemId})`, updIt.error);
            }
        }
        if (deletedOldSaleItemIds.size > 0) {
            const itemsToRestore = oldItemsList.filter((it: any) => deletedOldSaleItemIds.has(it.id));
            if (itemsToRestore.length > 0) {
                const insItems = await supabaseAdmin.from('order_items').insert(itemsToRestore);
                recordRollbackErr('restore deleted order_items', insItems.error);
            }
        }
        if (deletedSaleItemSalesIds.size > 0) {
            const saleIds = Array.from(deletedSaleItemSalesIds);
            const clrSales = await supabaseAdmin.from('order_item_sales').delete().in('order_item_id', saleIds);
            recordRollbackErr('clear modified order_item_sales', clrSales.error);
            const salesToRestore = oldItemSales.filter((s: any) => deletedSaleItemSalesIds.has(s.order_item_id));
            if (salesToRestore.length > 0) {
                const insItemSales = await supabaseAdmin.from('order_item_sales').insert(salesToRestore);
                recordRollbackErr('restore order_item_sales', insItemSales.error);
            }
        }
        if (deletedSaleItemStepsIds.size > 0) {
            const stepIds = Array.from(deletedSaleItemStepsIds);
            const clrSteps = await supabaseAdmin.from('order_item_steps').delete().in('order_item_id', stepIds);
            recordRollbackErr('clear modified order_item steps', clrSteps.error);
            const stepsToRestore = oldItemStepsSnap.filter((st: any) => deletedSaleItemStepsIds.has(st.order_item_id));
            if (stepsToRestore.length > 0) {
                const insItemSteps = await supabaseAdmin.from('order_item_steps').insert(stepsToRestore);
                recordRollbackErr('restore order_item steps', insItemSteps.error);
            }
        }

        // 7. Hoàn tác thay đổi tồn kho theo chiều ngược lại (dùng đúng actualDelta đã áp)
        for (let i = stockAdjustments.length - 1; i >= 0; i--) {
            const adj = stockAdjustments[i];
            const { data: prod, error: prodErr } = await supabaseAdmin
                .from('products')
                .select('stock')
                .eq('id', adj.productId)
                .single();
            if (prodErr || !prod) {
                recordRollbackErr(`read stock(${adj.productId})`, prodErr || { message: 'not found' });
                continue;
            }
            const { error: stockUpdErr } = await supabaseAdmin
                .from('products')
                .update({ stock: Math.max(0, (prod.stock || 0) - adj.delta) })
                .eq('id', adj.productId);
            recordRollbackErr(`restore stock(${adj.productId})`, stockUpdErr);
        }

        // 8. Khôi phục đơn hàng gốc
        if (orderUpdated) {
            const { error: restoreOrderErr } = await supabaseAdmin
                .from('orders')
                .update({
                    customer_id: existingOrder.customer_id,
                    subtotal: existingOrder.subtotal,
                    discount: existingOrder.discount,
                    discount_type: existingOrder.discount_type,
                    discount_value: existingOrder.discount_value,
                    total_amount: existingOrder.total_amount,
                    notes: existingOrder.notes,
                    paid_amount: existingOrder.paid_amount,
                    remaining_debt: existingOrder.remaining_debt,
                    payment_status: existingOrder.payment_status,
                    status: existingOrder.status,
                    surcharges: existingOrder.surcharges,
                    surcharges_amount: existingOrder.surcharges_amount,
                    updated_at: existingOrder.updated_at,
                })
                .eq('id', orderId);
            recordRollbackErr('restore orders', restoreOrderErr);
        }

        return rollbackErrors;
    };

    // ── BƯỚC 2: Thực thi mutation cập nhật TẠI CHỖ (giữ nguyên UUID của sản phẩm/dịch vụ đã khớp) & rollback chặt ──
    let order: any = null;
    try {
        const nowIso = new Date().toISOString();
        const { data: updatedOrderRow, error: orderError } = await supabaseAdmin
            .from('orders')
            .update({
                customer_id,
                subtotal,
                discount: discountAmount,
                discount_type,
                discount_value,
                total_amount: totalAmount,
                notes,
                paid_amount: paidAmountValue,
                remaining_debt: remainingDebt,
                payment_status: remainingDebt <= 0 ? 'paid' : (paidAmountValue > 0 ? 'partial' : 'unpaid'),
                surcharges: surcharges || [],
                surcharges_amount: topLevelSurchargeAmount,
                updated_at: nowIso,
            })
            .eq('id', orderId)
            .select()
            .single();

        if (orderError || !updatedOrderRow) {
            throw new ApiError('Lỗi khi cập nhật đơn hàng: ' + (orderError?.message || ''), 500);
        }
        order = updatedOrderRow;
        orderUpdated = true;

        if (oldItems) {
            for (const item of oldItems) {
                if (item.product_id && item.item_type === 'product') {
                    const { data: prod, error: prodErr } = await supabaseAdmin.from('products').select('stock').eq('id', item.product_id).single();
                    if (prodErr && prodErr.code !== 'PGRST116') {
                        throw new ApiError('Lỗi đọc tồn kho khi hoàn lại sản phẩm cũ: ' + prodErr.message, 500);
                    }
                    if (prod) {
                        const prevStock = Number(prod.stock) || 0;
                        const qty = Number(item.quantity) || 0;
                        const newStock = prevStock + qty;
                        const { error: stockErr } = await supabaseAdmin.from('products').update({ stock: newStock }).eq('id', item.product_id);
                        if (stockErr) {
                            throw new ApiError('Lỗi hoàn tồn kho khi cập nhật đơn hàng: ' + stockErr.message, 500);
                        }
                        stockAdjustments.push({ productId: item.product_id, delta: newStock - prevStock });
                    }
                }
            }
        }

        // Xóa CHỈ những order_products thực sự bị gỡ khỏi đơn (ghi nhận rollback CHỈ SAU KHI mỗi lệnh delete thành công)
        if (removedOldProducts.length > 0) {
            const removedProductIds = removedOldProducts.map((p: any) => p.id);
            const removedSvcIds = oldSvcsSnap
                .filter((s: any) => removedProductIds.includes(s.order_product_id))
                .map((s: any) => s.id);
            if (removedSvcIds.length > 0) {
                const { error: delTechErr } = await supabaseAdmin.from('order_product_service_technicians').delete().in('order_product_service_id', removedSvcIds);
                if (delTechErr) throw new ApiError('Lỗi xóa phân công KTV của sản phẩm bị gỡ: ' + delTechErr.message, 500);
                for (const sId of removedSvcIds) deletedTechsSvcIds.add(sId);

                const { error: delSvcSalesErr } = await supabaseAdmin.from('order_product_service_sales').delete().in('order_product_service_id', removedSvcIds);
                if (delSvcSalesErr) throw new ApiError('Lỗi xóa phân bổ sale dịch vụ của sản phẩm bị gỡ: ' + delSvcSalesErr.message, 500);
                for (const sId of removedSvcIds) deletedSalesSvcIds.add(sId);

                const { error: delStepsErr } = await supabaseAdmin.from('order_item_steps').delete().in('order_product_service_id', removedSvcIds);
                if (delStepsErr) throw new ApiError('Lỗi xóa bước kỹ thuật của sản phẩm bị gỡ: ' + delStepsErr.message, 500);
                for (const sId of removedSvcIds) deletedStepsSvcIds.add(sId);

                const { error: delSvcsErr } = await supabaseAdmin.from('order_product_services').delete().in('id', removedSvcIds);
                if (delSvcsErr) throw new ApiError('Lỗi xóa dịch vụ của sản phẩm bị gỡ: ' + delSvcsErr.message, 500);
                for (const sId of removedSvcIds) deletedOldServiceIds.add(sId);
            }
            const { error: delProductsErr } = await supabaseAdmin.from('order_products').delete().in('id', removedProductIds);
            if (delProductsErr) throw new ApiError('Lỗi xóa sản phẩm bị gỡ khỏi đơn: ' + delProductsErr.message, 500);
            for (const pId of removedProductIds) deletedOldProductIds.add(pId);
        }

        // Tránh va chạm UNIQUE product_code khi đổi thứ tự các sản phẩm đã khớp
        const orderCode = order.order_code;
        const tmpCodeSuffix = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        for (let i = 0; i < incomingItems.length; i++) {
            const oldProduct = matchOldProduct(incomingItems[i], i);
            const nextCode = `${orderCode}-${i + 1}`;
            if (oldProduct && oldProduct.product_code !== nextCode) {
                const { error: tmpCodeErr } = await supabaseAdmin
                    .from('order_products')
                    .update({ product_code: `__tmp_${oldProduct.id.slice(0, 8)}_${tmpCodeSuffix}` })
                    .eq('id', oldProduct.id);
                if (tmpCodeErr) {
                    throw new ApiError('Lỗi cập nhật tạm mã sản phẩm khi sắp xếp lại đơn: ' + tmpCodeErr.message, 500);
                }
                updatedOldProductIds.add(oldProduct.id);
            }
        }

        // Cập nhật TẠI CHỖ sản phẩm đã khớp (giữ nguyên UUID & FK) và INSERT sản phẩm mới
        for (let i = 0; i < incomingItems.length; i++) {
            const item = incomingItems[i];
            const productCode = `${orderCode}-${i + 1}`;
            const oldProduct = matchOldProduct(item, i);

            const productPhase = oldProduct?.current_phase || 'sales';
            const productStage = oldProduct?.phase_stage || 'step1';
            restoredPhases.push(productPhase);

            const resolvedImages =
                Array.isArray(item.images) && item.images.length > 0
                    ? item.images
                    : Array.isArray((oldProduct as any)?.images)
                        ? (oldProduct as any).images
                        : [];
            const resolvedSurcharges =
                item.surcharges !== undefined
                    ? (Array.isArray(item.surcharges) ? item.surcharges : [])
                    : ((oldProduct as any)?.surcharges || []);
            const resolvedSurchargeAmount =
                item.surcharge_amount !== undefined
                    ? (Number(item.surcharge_amount) || 0)
                    : (Number((oldProduct as any)?.surcharge_amount) || 0);

            let orderProduct: any = null;
            if (oldProduct) {
                const { data: updatedProd, error: updProdErr } = await supabaseAdmin
                    .from('order_products')
                    .update({
                        product_code: productCode,
                        name: item.name,
                        type: item.type,
                        brand: item.brand,
                        color: item.color,
                        size: item.size,
                        material: item.material,
                        condition_before: item.condition_before,
                        images: resolvedImages,
                        notes: item.notes,
                        due_at: item.due_at || oldProduct.due_at || null,
                        surcharges: resolvedSurcharges,
                        surcharge_amount: resolvedSurchargeAmount,
                        updated_at: nowIso,
                    })
                    .eq('id', oldProduct.id)
                    .select()
                    .single();

                if (updProdErr || !updatedProd) {
                    throw new ApiError(`Lỗi cập nhật sản phẩm "${item.name || productCode}": ${updProdErr?.message || 'Không thể cập nhật bản ghi'}`, 500);
                }
                updatedOldProductIds.add(oldProduct.id);
                orderProduct = updatedProd;
            } else {
                const { data: insertedProd, error: pError } = await supabaseAdmin
                    .from('order_products')
                    .insert({
                        order_id: orderId,
                        product_code: productCode,
                        name: item.name,
                        type: item.type,
                        brand: item.brand,
                        color: item.color,
                        size: item.size,
                        material: item.material,
                        condition_before: item.condition_before,
                        images: resolvedImages,
                        notes: item.notes,
                        due_at: item.due_at || null,
                        status: 'pending',
                        surcharges: resolvedSurcharges,
                        surcharge_amount: resolvedSurchargeAmount,
                        current_phase: productPhase,
                        phase_stage: productStage,
                        after_sale_stage: null,
                        sales_step_data: {},
                    })
                    .select()
                    .single();

                if (pError || !insertedProd) {
                    throw new ApiError(`Lỗi lưu sản phẩm "${item.name || productCode}": ${pError?.message || 'Không thể tạo bản ghi'}`, 500);
                }
                orderProduct = insertedProd;
                insertedProductIds.push(orderProduct.id);
            }

            const oldSvcsForProduct = oldProduct ? (oldSvcByProductId.get(oldProduct.id) || []) : [];
            const matchedSvcByIdx = matchedServicesByProductIndex.get(i) || new Map<number, OldSvcSnap>();
            const keptOldSvcIdsForProduct = new Set<string>(
                Array.from(matchedSvcByIdx.values()).map((s) => s.id)
            );

            if (item.services && Array.isArray(item.services)) {
                for (let svcIdx = 0; svcIdx < item.services.length; svcIdx++) {
                    const svc = item.services[svcIdx];
                    const oldSvc = matchedSvcByIdx.get(svcIdx) || null;

                    const hasTechs = svc.technicians && svc.technicians.length > 0;
                    const techId = hasTechs
                        ? svc.technicians[0].technician_id
                        : (oldSvc?.technician_id || null);
                    const svcPhase = oldSvc?.current_phase || productPhase || 'sales';
                    const svcStage = oldSvc?.phase_stage || productStage || 'step1';
                    const svcStatus = hasTechs
                        ? (oldSvc?.status && ['in_progress', 'completed'].includes(oldSvc.status) ? oldSvc.status : 'assigned')
                        : (oldSvc?.status || (techId ? 'assigned' : 'pending'));
                    const newServiceId = svc.type === 'service' ? svc.id : null;
                    const newPackageId = svc.type === 'package' ? svc.id : null;

                    let activeSvc: any = null;
                    if (oldSvc) {
                        const { data: updatedSvc, error: sUpdErr } = await supabaseAdmin
                            .from('order_product_services')
                            .update({
                                service_id: newServiceId,
                                package_id: newPackageId,
                                item_name: svc.name,
                                item_type: svc.type,
                                unit_price: Number(svc.price) || 0,
                                deposit_amount: Math.max(0, Number(svc.deposit_amount) || 0),
                                technician_id: techId,
                                status: svcStatus,
                                assigned_at: hasTechs
                                    ? (oldSvc.assigned_at || nowIso)
                                    : (oldSvc.assigned_at || (techId ? nowIso : null)),
                                current_phase: svcPhase,
                                phase_stage: svcStage,
                                updated_at: nowIso,
                            })
                            .eq('id', oldSvc.id)
                            .select()
                            .single();

                        if (sUpdErr || !updatedSvc) {
                            throw new ApiError(`Lỗi cập nhật dịch vụ "${svc.name || ''}": ${sUpdErr?.message || 'Không thể cập nhật bản ghi'}`, 500);
                        }
                        updatedOldServiceIds.add(oldSvc.id);
                        activeSvc = updatedSvc;

                        // Cập nhật lại phân công KTV & Sale (ghi nhận rollback CHỈ SAU KHI mỗi lệnh delete thành công)
                        const { error: clrTechErr } = await supabaseAdmin
                            .from('order_product_service_technicians')
                            .delete()
                            .eq('order_product_service_id', oldSvc.id);
                        if (clrTechErr) throw new ApiError('Lỗi cập nhật phân công KTV dịch vụ: ' + clrTechErr.message, 500);
                        deletedTechsSvcIds.add(oldSvc.id);

                        const { error: clrSaleErr } = await supabaseAdmin
                            .from('order_product_service_sales')
                            .delete()
                            .eq('order_product_service_id', oldSvc.id);
                        if (clrSaleErr) throw new ApiError('Lỗi cập nhật phân bổ sale dịch vụ: ' + clrSaleErr.message, 500);
                        deletedSalesSvcIds.add(oldSvc.id);
                    } else {
                        const { data: createdSvc, error: sError } = await supabaseAdmin
                            .from('order_product_services')
                            .insert({
                                order_product_id: orderProduct.id,
                                service_id: newServiceId,
                                package_id: newPackageId,
                                item_name: svc.name,
                                item_type: svc.type,
                                unit_price: Number(svc.price) || 0,
                                deposit_amount: Math.max(0, Number(svc.deposit_amount) || 0),
                                technician_id: techId,
                                status: svcStatus,
                                assigned_at: hasTechs ? nowIso : (techId ? nowIso : null),
                                current_phase: svcPhase,
                                phase_stage: svcStage,
                            })
                            .select()
                            .single();

                        if (sError || !createdSvc) {
                            throw new ApiError(`Lỗi lưu dịch vụ "${svc.name || ''}": ${sError?.message || 'Không thể tạo bản ghi'}`, 500);
                        }
                        activeSvc = createdSvc;
                        insertedServiceIds.push(activeSvc.id);
                    }

                    if (hasTechs) {
                        const techPayload = svc.technicians.map((t: any) => ({
                            order_product_service_id: activeSvc.id,
                            technician_id: t.technician_id,
                            commission: t.commission || 0,
                            assigned_by: userId,
                            assigned_at: nowIso,
                            status: 'assigned'
                        }));
                        const { error: techInsErr } = await supabaseAdmin.from('order_product_service_technicians').insert(techPayload);
                        if (techInsErr) {
                            throw new ApiError('Lỗi lưu phân công KTV dịch vụ: ' + techInsErr.message, 500);
                        }
                    }

                    const hasSales = svc.sales && svc.sales.length > 0;
                    if (hasSales) {
                        const salePayload = svc.sales.map((s: any) => ({
                            order_product_service_id: activeSvc.id,
                            sale_id: s.sale_id || s.id,
                            commission: s.commission || 0,
                            assigned_by: userId,
                            assigned_at: nowIso
                        }));
                        const { error: saleInsErr } = await supabaseAdmin.from('order_product_service_sales').insert(salePayload);
                        if (saleInsErr) {
                            throw new ApiError('Lỗi lưu phân bổ sale dịch vụ: ' + saleInsErr.message, 500);
                        }
                    }

                    // Giữ nguyên các bước kỹ thuật hiện có nếu dịch vụ giữ nguyên service_id; chỉ tạo/thay khi mới hoặc đổi dịch vụ
                    const canKeepExistingSteps =
                        oldSvc !== null &&
                        oldSvc.service_id === newServiceId &&
                        Array.isArray(oldSvc.steps) &&
                        oldSvc.steps.length > 0;

                    if (!canKeepExistingSteps) {
                        if (oldSvc && oldSvc.steps.length > 0) {
                            const { error: delOldStepsErr } = await supabaseAdmin
                                .from('order_item_steps')
                                .delete()
                                .eq('order_product_service_id', oldSvc.id);
                            if (delOldStepsErr) {
                                throw new ApiError('Lỗi làm mới bước kỹ thuật của dịch vụ: ' + delOldStepsErr.message, 500);
                            }
                            deletedStepsSvcIds.add(oldSvc.id);
                        }

                        if (svc.type === 'service' && svc.id) {
                            const { data: sData, error: sLookupErr } = await supabaseAdmin
                                .from('services')
                                .select('workflow_id')
                                .eq('id', svc.id)
                                .maybeSingle();
                            if (sLookupErr) {
                                throw new ApiError('Lỗi đọc cấu hình quy trình dịch vụ: ' + sLookupErr.message, 500);
                            }
                            if (sData?.workflow_id) {
                                const { data: wSteps, error: wStepsErr } = await supabaseAdmin
                                    .from('workflow_steps')
                                    .select('*')
                                    .eq('workflow_id', sData.workflow_id)
                                    .order('step_order', { ascending: true });
                                if (wStepsErr) {
                                    throw new ApiError('Lỗi đọc bước quy trình dịch vụ: ' + wStepsErr.message, 500);
                                }
                                if (wSteps && wSteps.length > 0) {
                                    const oldSteps = oldSvc?.steps || [];
                                    const itemSteps = wSteps.map((ws: any) => {
                                        const matched = oldSteps.find(
                                            (os: any) =>
                                                os.workflow_step_id === ws.id ||
                                                (Number(os.step_order) === Number(ws.step_order) &&
                                                    String(os.step_name || '') === String(ws.name || `Bước ${ws.step_order}`))
                                        );
                                        return {
                                            order_product_service_id: activeSvc.id,
                                            workflow_step_id: ws.id,
                                            step_order: ws.step_order,
                                            step_name: ws.name || `Bước ${ws.step_order}`,
                                            department_id: ws.department_id,
                                            status: matched?.status || 'pending',
                                            estimated_duration: matched?.estimated_duration ?? ws.estimated_duration,
                                            started_at: matched?.started_at || null,
                                            completed_at: matched?.completed_at || null,
                                            technician_id: matched?.technician_id || null,
                                            notes: matched?.notes || null,
                                            photos: matched?.photos || null,
                                        };
                                    });
                                    const { error: stepsInsErr } = await supabaseAdmin.from('order_item_steps').insert(itemSteps);
                                    if (stepsInsErr) {
                                        throw new ApiError('Lỗi tạo các bước kỹ thuật của dịch vụ: ' + stepsInsErr.message, 500);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Xóa CHỈ những dịch vụ cũ bị gỡ khỏi sản phẩm đã khớp (ghi nhận rollback CHỈ SAU KHI mỗi lệnh delete thành công)
            const removedSvcsOnProduct = oldSvcsForProduct.filter((s) => !keptOldSvcIdsForProduct.has(s.id));
            if (removedSvcsOnProduct.length > 0) {
                const remSvcIds = removedSvcsOnProduct.map((s) => s.id);
                const { error: delTechErr } = await supabaseAdmin.from('order_product_service_technicians').delete().in('order_product_service_id', remSvcIds);
                if (delTechErr) throw new ApiError('Lỗi xóa KTV dịch vụ bị gỡ: ' + delTechErr.message, 500);
                for (const sId of remSvcIds) deletedTechsSvcIds.add(sId);

                const { error: delSaleErr } = await supabaseAdmin.from('order_product_service_sales').delete().in('order_product_service_id', remSvcIds);
                if (delSaleErr) throw new ApiError('Lỗi xóa sale dịch vụ bị gỡ: ' + delSaleErr.message, 500);
                for (const sId of remSvcIds) deletedSalesSvcIds.add(sId);

                const { error: delStepErr } = await supabaseAdmin.from('order_item_steps').delete().in('order_product_service_id', remSvcIds);
                if (delStepErr) throw new ApiError('Lỗi xóa bước kỹ thuật dịch vụ bị gỡ: ' + delStepErr.message, 500);
                for (const sId of remSvcIds) deletedStepsSvcIds.add(sId);

                const { error: delSvcErr } = await supabaseAdmin.from('order_product_services').delete().in('id', remSvcIds);
                if (delSvcErr) throw new ApiError('Lỗi xóa dịch vụ bị gỡ: ' + delSvcErr.message, 500);
                for (const sId of remSvcIds) deletedOldServiceIds.add(sId);
            }
        }

        // Đồng bộ trạng thái đơn theo phase đã giữ (tránh badge "Đang lên đơn" trong khi SP đã ở Tiến trình)
        const phaseRank = (p: string) =>
            p === 'care' || p === 'warranty' ? 4 : p === 'aftersale' || p === 'after_sale' ? 3 : p === 'workflow' ? 2 : 1;
        const maxPhase = restoredPhases.reduce((best, p) => (phaseRank(p) > phaseRank(best) ? p : best), 'sales');
        const desiredOrderStatus =
            maxPhase === 'care' || maxPhase === 'warranty'
                ? (existingOrder.status === 'after_sale' || existingOrder.status === 'archived' ? existingOrder.status : 'after_sale')
                : maxPhase === 'aftersale' || maxPhase === 'after_sale'
                    ? 'after_sale'
                    : maxPhase === 'workflow'
                        ? 'in_progress'
                        : existingOrder.status;
        if (
            desiredOrderStatus &&
            desiredOrderStatus !== existingOrder.status &&
            !['cancelled', 'archived'].includes(String(existingOrder.status || ''))
        ) {
            const { error: statusSyncErr } = await supabaseAdmin
                .from('orders')
                .update({ status: desiredOrderStatus, updated_at: nowIso })
                .eq('id', orderId);
            if (statusSyncErr) {
                throw new ApiError('Lỗi đồng bộ trạng thái đơn hàng: ' + statusSyncErr.message, 500);
            }
        }

        // Cập nhật hạng mục bán kèm (order_items) TẠI CHỖ cho mục đã khớp (giữ nguyên UUID) và chỉ xóa mục bị gỡ
        if (removedOldSaleItems.length > 0) {
            const remSaleIds = removedOldSaleItems.map((it: any) => it.id);
            const { error: delItemSalesErr } = await supabaseAdmin.from('order_item_sales').delete().in('order_item_id', remSaleIds);
            if (delItemSalesErr) throw new ApiError('Lỗi xóa phân bổ sale bán kèm bị gỡ: ' + delItemSalesErr.message, 500);
            for (const rid of remSaleIds) deletedSaleItemSalesIds.add(rid);

            const remHasSteps = oldItemStepsSnap.some((st: any) => remSaleIds.includes(st.order_item_id));
            if (remHasSteps) {
                const { error: delItemStepsErr } = await supabaseAdmin.from('order_item_steps').delete().in('order_item_id', remSaleIds);
                if (delItemStepsErr) throw new ApiError('Lỗi xóa bước kỹ thuật hạng mục bán kèm bị gỡ: ' + delItemStepsErr.message, 500);
                for (const rid of remSaleIds) deletedSaleItemStepsIds.add(rid);
            }

            const { error: delItemsErr } = await supabaseAdmin.from('order_items').delete().in('id', remSaleIds);
            if (delItemsErr) throw new ApiError('Lỗi xóa hạng mục bán kèm bị gỡ: ' + delItemsErr.message, 500);
            for (const rid of remSaleIds) deletedOldSaleItemIds.add(rid);
        }

        if (incomingSaleItems.length > 0) {
            const saleItemAssignments: any[] = [];
            for (let idx = 0; idx < incomingSaleItems.length; idx++) {
                const a = incomingSaleItems[idx];
                const oldItem = matchedOldSaleItemByIndex.get(idx) || null;
                const qty = Number(a.quantity) || 1;
                const unitPrice = Number(a.unit_price) || 0;
                const totalPrice = qty * unitPrice;

                let activeItem: any = null;
                if (oldItem) {
                    const { data: updatedItem, error: updItemErr } = await supabaseAdmin
                        .from('order_items')
                        .update({
                            product_id: a.product_id ?? oldItem.product_id,
                            item_name: a.name,
                            quantity: qty,
                            unit_price: unitPrice,
                            total_price: totalPrice,
                            surcharges: a.surcharges || [],
                            surcharge_amount: Number(a.surcharge_amount) || 0,
                        })
                        .eq('id', oldItem.id)
                        .select()
                        .single();

                    if (updItemErr || !updatedItem) {
                        throw new ApiError('Lỗi cập nhật sản phẩm bán kèm: ' + (updItemErr?.message || 'Không thể cập nhật bản ghi'), 500);
                    }
                    updatedOldSaleItemIds.add(oldItem.id);
                    activeItem = updatedItem;

                    const { error: clrItemSalesErr } = await supabaseAdmin
                        .from('order_item_sales')
                        .delete()
                        .eq('order_item_id', oldItem.id);
                    if (clrItemSalesErr) {
                        throw new ApiError('Lỗi cập nhật phân bổ sale bán kèm: ' + clrItemSalesErr.message, 500);
                    }
                    deletedSaleItemSalesIds.add(oldItem.id);
                } else {
                    const { data: createdItem, error: insItemErr } = await supabaseAdmin
                        .from('order_items')
                        .insert({
                            order_id: orderId,
                            product_id: a.product_id,
                            item_type: 'product',
                            item_name: a.name,
                            quantity: qty,
                            unit_price: unitPrice,
                            total_price: totalPrice,
                            item_code: a.item_code || `IT${Date.now().toString().slice(-8)}${Math.floor(Math.random() * 100).toString().padStart(2, '0')}`,
                            surcharges: a.surcharges || [],
                            surcharge_amount: Number(a.surcharge_amount) || 0,
                            current_phase: 'sales',
                            phase_stage: 'step1'
                        })
                        .select()
                        .single();

                    if (insItemErr || !createdItem) {
                        throw new ApiError('Lỗi lưu sản phẩm bán kèm: ' + (insItemErr?.message || 'Không thể tạo bản ghi'), 500);
                    }
                    insertedSaleItemIds.push(createdItem.id);
                    activeItem = createdItem;
                }

                const sales = a.sales || [];
                for (const s of sales) {
                    saleItemAssignments.push({
                        order_item_id: activeItem.id,
                        sale_id: s.sale_id || s.id,
                        commission: s.commission || 0,
                        assigned_by: userId,
                        assigned_at: nowIso
                    });
                }

                if (activeItem.product_id && activeItem.item_type === 'product') {
                    const { data: prod, error: prodErr } = await supabaseAdmin.from('products').select('stock').eq('id', activeItem.product_id).single();
                    if (prodErr && prodErr.code !== 'PGRST116') {
                        throw new ApiError('Lỗi đọc tồn kho sản phẩm bán kèm: ' + prodErr.message, 500);
                    }
                    if (prod) {
                        const prevStock = Number(prod.stock) || 0;
                        const itemQty = Number(activeItem.quantity) || 0;
                        const newStock = Math.max(0, prevStock - itemQty);
                        const { error: stockErr } = await supabaseAdmin.from('products').update({ stock: newStock }).eq('id', activeItem.product_id);
                        if (stockErr) {
                            throw new ApiError('Lỗi trừ tồn kho sản phẩm bán kèm: ' + stockErr.message, 500);
                        }
                        stockAdjustments.push({ productId: activeItem.product_id, delta: newStock - prevStock });
                    }
                }
            }
            if (saleItemAssignments.length > 0) {
                const { error: assignErr } = await supabaseAdmin.from('order_item_sales').insert(saleItemAssignments);
                if (assignErr) {
                    throw new ApiError('Lỗi lưu phân bổ sale bán kèm: ' + assignErr.message, 500);
                }
            }
        }

        // Đồng bộ phiếu thu cọc NẰM TRONG phạm vi rollback để đơn hàng và sổ quỹ không bị lệch khi lỗi
        const depositSync = await syncOrderPaymentTransaction(
            order,
            existingDepositTx,
            paidAmountValue,
            payment_method,
            userId
        );
        depositTxAction = depositSync.action;
        createdDepositTxId = depositSync.createdId || null;
    } catch (mutationErr) {
        let rollbackErrors: string[] = [];
        try {
            rollbackErrors = await rollbackFullUpdate();
        } catch (rollbackErr: any) {
            console.error('[orderFullUpdate] Unexpected error during compensating rollback:', rollbackErr);
            rollbackErrors.push(rollbackErr?.message || String(rollbackErr));
        }
        if (rollbackErrors.length > 0) {
            console.error(
                `[orderFullUpdate] CRITICAL: Compensating rollback incomplete for order ${orderId}:`,
                rollbackErrors
            );
            const baseMsg = mutationErr instanceof Error ? mutationErr.message : String(mutationErr);
            const statusCode = mutationErr instanceof ApiError ? mutationErr.statusCode : 500;
            throw new ApiError(
                `${baseMsg} (Cảnh báo: hoàn tác tự động gặp lỗi cục bộ: ${rollbackErrors.join('; ')})`,
                statusCode
            );
        }
        throw mutationErr;
    }

    syncInvoiceWithOrder(orderId, payment_method).catch(err => console.error('[OrderUpdate] Failed to sync invoice:', err));

    const { data: updatedOrder } = await supabaseAdmin
        .from('orders')
        .select(`
            *,
            customer:customers(id, name, phone, email),
            sales_user:users!orders_sales_id_fkey(id, name),
            items:order_items(
                id, order_id, product_id, service_id, item_type, item_name, quantity, unit_price, total_price,
                sales:order_item_sales(
                    id, sale_id, commission, assigned_at,
                    sale:users!order_item_sales_sale_id_fkey(id, name, avatar)
                )
            )
        `)
        .eq('id', orderId)
        .single();

    return updatedOrder;
}
