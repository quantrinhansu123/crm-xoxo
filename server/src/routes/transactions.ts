import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { authenticate, AuthenticatedRequest, authorize } from '../middleware/auth.js';
import { notifyFinanceEvent } from '../utils/financeNotifications.js';
import {
    assertTransactionAmountMatches,
    buildIdempotencyLockKey,
    isUniqueConstraintError,
    normalizeIdempotencyMetadata,
    withTransactionIdempotencyLock,
} from '../utils/transactionIdempotency.js';

const router = Router();

const EDITABLE_FIELDS = ['category', 'amount', 'payment_method', 'notes', 'image_url', 'date'] as const;
const FIELD_LABELS: Record<string, string> = {
    category: 'Loại',
    amount: 'Số tiền',
    payment_method: 'Phương thức',
    notes: 'Ghi chú',
    image_url: 'Ảnh chứng từ',
    date: 'Ngày',
};

function buildTransactionChanges(
    before: Record<string, any>,
    after: Record<string, any>,
): Array<{ field: string; label: string; old_value: any; new_value: any }> {
    const changes: Array<{ field: string; label: string; old_value: any; new_value: any }> = [];
    for (const field of EDITABLE_FIELDS) {
        const oldVal = before[field] ?? null;
        const newVal = after[field] ?? null;
        const oldNorm = field === 'amount' ? Number(oldVal || 0) : (oldVal ?? '');
        const newNorm = field === 'amount' ? Number(newVal || 0) : (newVal ?? '');
        if (String(oldNorm) !== String(newNorm)) {
            changes.push({
                field,
                label: FIELD_LABELS[field] || field,
                old_value: oldVal,
                new_value: newVal,
            });
        }
    }
    return changes;
}

// Generate transaction code
async function generateTransactionCode(type: 'income' | 'expense'): Promise<string> {
    const prefix = type === 'income' ? 'PT' : 'PC';

    const { data: transactions, error } = await supabaseAdmin
        .from('transactions')
        .select('code')
        .like('code', `${prefix}%`)
        .order('created_at', { ascending: false })
        .limit(100);

    if (error) {
        throw new ApiError('Lỗi sinh mã phiếu giao dịch: ' + error.message, 500);
    }

    let maxNumber = 0;
    if (transactions && transactions.length > 0) {
        for (const trans of transactions) {
            const numStr = String(trans.code || '').replace(prefix, '');
            const num = parseInt(numStr, 10);
            if (!isNaN(num) && num > maxNumber) maxNumber = num;
        }
    }

    return `${prefix}${String(maxNumber + 1).padStart(6, '0')}`;
}

// Get all transactions
router.get('/', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { type, status, search, payment_method, category, page = 1, limit = 100, start_date, end_date } = req.query;
        const pageNum = Math.max(1, Number(page) || 1);
        const limitNum = Math.min(1000, Math.max(1, Number(limit) || 100));
        const offset = (pageNum - 1) * limitNum;

        let matchedOrderIdsFromSearch: string[] = [];
        const searchStr = typeof search === 'string' ? search.trim() : '';
        if (searchStr) {
            const { data: matchedCustomers } = await supabaseAdmin
                .from('customers')
                .select('id')
                .or(`name.ilike.%${searchStr}%,phone.ilike.%${searchStr}%`)
                .limit(100);
            const customerIds = (matchedCustomers || []).map((c: any) => c.id);
            const orderFilters: string[] = [`order_code.ilike.%${searchStr}%`];
            if (customerIds.length > 0) {
                orderFilters.push(`customer_id.in.(${customerIds.join(',')})`);
            }
            const { data: matchedOrders } = await supabaseAdmin
                .from('orders')
                .select('id')
                .or(orderFilters.join(','))
                .limit(200);
            matchedOrderIdsFromSearch = (matchedOrders || []).map((o: any) => o.id);
        }

        let query = supabaseAdmin
            .from('transactions')
            .select(`
                *,
                created_by_user:users!transactions_created_by_fkey(id, name, avatar),
                approved_by_user:users!transactions_approved_by_fkey(id, name)
            `, { count: 'exact' })
            .order('date', { ascending: false })
            .order('created_at', { ascending: false })
            .range(offset, offset + limitNum - 1);

        if (type) query = query.eq('type', type);
        if (status && status !== 'all') query = query.eq('status', status);
        if (payment_method && payment_method !== 'all') query = query.eq('payment_method', payment_method);
        if (category && category !== 'all') query = query.eq('category', category);
        if (searchStr) {
            const orParts = [
                `code.ilike.%${searchStr}%`,
                `category.ilike.%${searchStr}%`,
                `notes.ilike.%${searchStr}%`,
                `order_code.ilike.%${searchStr}%`,
            ];
            if (matchedOrderIdsFromSearch.length > 0) {
                orParts.push(`order_id.in.(${matchedOrderIdsFromSearch.join(',')})`);
            }
            query = query.or(orParts.join(','));
        }
        if (start_date) query = query.gte('date', start_date);
        if (end_date) query = query.lte('date', end_date);

        const { data: transactions, error, count } = await query;
        
        if (error) {
            console.error('Error fetching transactions:', error);
            throw new ApiError('Lỗi khi lấy danh sách giao dịch', 500);
        }

        // Enrich transactions with order + customer data (batch fetch)
        const enrichedTransactions = transactions || [];
        const orderIds = [...new Set(enrichedTransactions.filter(t => t.order_id).map(t => t.order_id))];
        const productIds = [
            ...new Set(
                enrichedTransactions
                    .map((t) => t.order_product_id as string | undefined)
                    .filter(Boolean) as string[]
            ),
        ];

        if (orderIds.length > 0) {
            const { data: orders, error: ordersError } = await supabaseAdmin
                .from('orders')
                .select(`
                    id, 
                    order_code, 
                    customer_id,
                    customer:customers(id, name, phone)
                `)
                .in('id', orderIds);
            
            if (!ordersError && orders) {
                const orderMap = new Map(orders.map(o => {
                    const orderItem = { ...o };
                    // Handle array format from Supabase join
                    if (Array.isArray(orderItem.customer)) {
                        (orderItem as any).customer = orderItem.customer[0];
                    }
                    return [orderItem.id, orderItem];
                }));
                
                for (const trans of enrichedTransactions) {
                    if (trans.order_id && orderMap.has(trans.order_id)) {
                        (trans as any).order = orderMap.get(trans.order_id);
                    }
                }
            }
        }

        if (productIds.length > 0) {
            const { data: products } = await supabaseAdmin
                .from('order_products')
                .select('id, product_code, name, images')
                .in('id', productIds);

            const productMap = new Map((products || []).map((p) => [p.id, p]));
            for (const trans of enrichedTransactions) {
                const pid = trans.order_product_id as string | undefined;
                if (pid && productMap.has(pid)) {
                    (trans as any).order_product = productMap.get(pid);
                } else if (trans.metadata?.product_code) {
                    (trans as any).order_product = {
                        product_code: trans.metadata.product_code,
                        name: trans.metadata.product_name || null,
                    };
                }
            }
        }

        res.json({
            status: 'success',
            data: {
                transactions: enrichedTransactions,
                pagination: {
                    page: Number(page),
                    limit: Number(limit),
                    total: count || 0,
                    totalPages: Math.ceil((count || 0) / Number(limit)),
                }
            },
        });
    } catch (error) {
        next(error);
    }
});

// Get transaction summary (totals)
router.get('/summary', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { start_date, end_date, payment_method, category, status, search } = req.query;

        // Base queries
        const getBaseQuery = () => supabaseAdmin.from('transactions');
        const effectiveStatusForTotals =
            status && status !== 'all' ? String(status) : 'approved';

        let incomeQuery = getBaseQuery().select('amount').eq('type', 'income').eq('status', effectiveStatusForTotals);
        let expenseQuery = getBaseQuery().select('amount').eq('type', 'expense').eq('status', effectiveStatusForTotals);
        let incomeCountQuery = getBaseQuery().select('*', { count: 'exact', head: true }).eq('type', 'income');
        let expenseCountQuery = getBaseQuery().select('*', { count: 'exact', head: true }).eq('type', 'expense');
        let pendingIncomeQuery = getBaseQuery().select('*', { count: 'exact', head: true }).eq('type', 'income').eq('status', 'pending');
        let pendingExpenseQuery = getBaseQuery().select('*', { count: 'exact', head: true }).eq('type', 'expense').eq('status', 'pending');

        const searchStr = typeof search === 'string' ? search.trim() : '';
        let matchedOrderIdsFromSearch: string[] = [];
        if (searchStr) {
            const { data: matchedCustomers } = await supabaseAdmin
                .from('customers')
                .select('id')
                .or(`name.ilike.%${searchStr}%,phone.ilike.%${searchStr}%`)
                .limit(100);
            const customerIds = (matchedCustomers || []).map((c: any) => c.id);
            const orderFilters: string[] = [`order_code.ilike.%${searchStr}%`];
            if (customerIds.length > 0) {
                orderFilters.push(`customer_id.in.(${customerIds.join(',')})`);
            }
            const { data: matchedOrders } = await supabaseAdmin
                .from('orders')
                .select('id')
                .or(orderFilters.join(','))
                .limit(200);
            matchedOrderIdsFromSearch = (matchedOrders || []).map((o: any) => o.id);
        }

        // Apply shared filters
        const queries = [
            incomeQuery, expenseQuery,
            incomeCountQuery, expenseCountQuery,
            pendingIncomeQuery, pendingExpenseQuery
        ];

        for (let q of queries) {
            if (start_date) q.gte('date', start_date);
            if (end_date) q.lte('date', end_date);
            if (payment_method && payment_method !== 'all') q.eq('payment_method', payment_method);
            if (category && category !== 'all') q.eq('category', category);
            if (searchStr) {
                const orParts = [
                    `code.ilike.%${searchStr}%`,
                    `category.ilike.%${searchStr}%`,
                    `notes.ilike.%${searchStr}%`,
                    `order_code.ilike.%${searchStr}%`,
                ];
                if (matchedOrderIdsFromSearch.length > 0) {
                    orParts.push(`order_id.in.(${matchedOrderIdsFromSearch.join(',')})`);
                }
                q.or(orParts.join(','));
            }
        }
        if (status && status !== 'all') {
            incomeCountQuery.eq('status', status);
            expenseCountQuery.eq('status', status);
        }

        const [incomeRes, expenseRes, incomeCountRes, expenseCountRes, pIncRes, pExpRes] = await Promise.all([
            incomeQuery,
            expenseQuery,
            incomeCountQuery,
            expenseCountQuery,
            pendingIncomeQuery,
            pendingExpenseQuery
        ]);

        // Check for any errors
        const errors = [incomeRes, expenseRes, incomeCountRes, expenseCountRes, pIncRes, pExpRes]
            .filter(r => r.error)
            .map(r => r.error);
        
        if (errors.length > 0) {
            console.error('Error fetching summary data:', errors);
            throw new ApiError('Lỗi khi lấy dữ liệu tổng hợp', 500);
        }

        const totalIncome = (incomeRes.data || []).reduce((sum: number, t: any) => sum + Number(t.amount || 0), 0);
        const totalExpense = (expenseRes.data || []).reduce((sum: number, t: any) => sum + Number(t.amount || 0), 0);

        res.json({
            status: 'success',
            data: {
                totalIncome,
                totalExpense,
                balance: totalIncome - totalExpense,
                incomeCount: incomeCountRes.count || 0,
                expenseCount: expenseCountRes.count || 0,
                pendingIncomeCount: pIncRes.count || 0,
                pendingExpenseCount: pExpRes.count || 0,
            },
        });
    } catch (error) {
        next(error);
    }
});

// Lịch sử sửa phiếu thu/chi (chỉ admin)
router.get('/edit-logs', authenticate, authorize('admin'), async (req: AuthenticatedRequest, res, next) => {
    try {
        const { type, limit = 100 } = req.query;
        let query = supabaseAdmin
            .from('transaction_edit_logs')
            .select(`
                *,
                edited_by_user:users!transaction_edit_logs_edited_by_fkey(id, name, avatar)
            `)
            .order('created_at', { ascending: false })
            .limit(Math.min(Number(limit) || 100, 300));

        if (type === 'income' || type === 'expense') {
            query = query.eq('transaction_type', type);
        }

        const { data, error } = await query;
        if (error) {
            console.error('Error fetching transaction edit logs:', error);
            throw new ApiError('Lỗi khi lấy lịch sử sửa phiếu', 500);
        }

        res.json({
            status: 'success',
            data: { logs: data || [] },
        });
    } catch (error) {
        next(error);
    }
});

// Xóa nhiều phiếu (hủy trạng thái; admin có thể hard-delete nếu ?hard=1)
router.post('/bulk-delete', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((id: unknown) => typeof id === 'string' && id) : [];
        const hard = !!req.body?.hard && req.user!.role === 'admin';

        if (ids.length === 0) {
            throw new ApiError('Chọn ít nhất một phiếu để xóa', 400);
        }

        const { data: rows, error: fetchError } = await supabaseAdmin
            .from('transactions')
            .select('id, code, status, type')
            .in('id', ids);

        if (fetchError) {
            throw new ApiError('Lỗi khi lấy danh sách phiếu', 500);
        }

        const found = rows || [];
        if (found.length === 0) {
            throw new ApiError('Không tìm thấy phiếu nào', 404);
        }

        if (hard) {
            const { error } = await supabaseAdmin.from('transactions').delete().in('id', found.map((r) => r.id));
            if (error) throw new ApiError('Lỗi khi xóa phiếu: ' + error.message, 500);
            res.json({
                status: 'success',
                message: `Đã xóa ${found.length} phiếu`,
                data: { deleted: found.length },
            });
            return;
        }

        const cancellable = found.filter((r) => r.status === 'pending' || r.status === 'approved');
        if (cancellable.length === 0) {
            throw new ApiError('Không có phiếu nào có thể xóa/hủy', 400);
        }

        const { error } = await supabaseAdmin
            .from('transactions')
            .update({ status: 'cancelled', updated_at: new Date().toISOString() })
            .in('id', cancellable.map((r) => r.id));

        if (error) throw new ApiError('Lỗi khi hủy phiếu', 500);

        res.json({
            status: 'success',
            message: `Đã hủy ${cancellable.length} phiếu`,
            data: { deleted: cancellable.length, skipped: found.length - cancellable.length },
        });
    } catch (error) {
        next(error);
    }
});

// Get transaction by ID
router.get('/:id', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;

        const { data: transaction, error } = await supabaseAdmin
            .from('transactions')
            .select(`
                *,
                created_by_user:users!transactions_created_by_fkey(id, name, avatar),
                approved_by_user:users!transactions_approved_by_fkey(id, name)
            `)
            .eq('id', id)
            .single();

        if (error || !transaction) {
            throw new ApiError('Không tìm thấy giao dịch', 404);
        }

        // Enrich with order + customer data
        if (transaction.order_id) {
            const { data: order } = await supabaseAdmin
                .from('orders')
                .select('id, order_code, customer:customers(id, name, phone)')
                .eq('id', transaction.order_id)
                .single();
            
            if (order) {
                (transaction as any).order = order;
            }
        }

        res.json({
            status: 'success',
            data: { transaction },
        });
    } catch (error) {
        next(error);
    }
});

// Create transaction
router.post('/', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const {
            type,
            category,
            amount,
            payment_method,
            notes,
            image_url,
            date,
            order_id,
            order_code,
            order_product_id,
            metadata,
        } = req.body;

        if (!type || !category || amount === undefined || amount === null || amount === '') {
            throw new ApiError('Loại, danh mục và số tiền là bắt buộc', 400);
        }

        const numericAmount = Number(amount);
        if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
            throw new ApiError('Số tiền giao dịch phải lớn hơn 0', 400);
        }

        if (!['income', 'expense'].includes(type)) {
            throw new ApiError('Loại giao dịch không hợp lệ', 400);
        }

        let resolvedOrderId = order_id || null;
        let resolvedOrderCode = order_code || null;
        let resolvedProductId = order_product_id || null;
        let productCode: string | null = null;

        if (resolvedProductId) {
            const { data: op, error: opErr } = await supabaseAdmin
                .from('order_products')
                .select('id, product_code, order_id, order:orders(id, order_code)')
                .eq('id', resolvedProductId)
                .single();

            if (opErr && opErr.code !== 'PGRST116') {
                throw new ApiError('Lỗi kiểm tra sản phẩm đơn hàng: ' + opErr.message, 500);
            }
            if (!op) {
                throw new ApiError('Không tìm thấy sản phẩm đơn hàng', 400);
            }
            productCode = op.product_code;
            resolvedProductId = op.id;
            resolvedOrderId = op.order_id;
            const orderRow = Array.isArray(op.order) ? op.order[0] : op.order;
            resolvedOrderCode = orderRow?.order_code || resolvedOrderCode;
        }

        const { metadata: mergedMetadata, idempotencyKey } = normalizeIdempotencyMetadata(
            metadata,
            productCode ? { product_code: productCode } : {}
        );

        const findExistingByIdempotencyKey = async () => {
            let existingQuery = supabaseAdmin
                .from('transactions')
                .select(`
                    *,
                    created_by_user:users!transactions_created_by_fkey(id, name, avatar)
                `)
                .eq('type', type)
                .or('status.is.null,status.neq.cancelled')
                .contains('metadata', { idempotency_key: idempotencyKey })
                .limit(1);
            if (resolvedOrderId) {
                existingQuery = existingQuery.eq('order_id', resolvedOrderId);
            } else {
                existingQuery = existingQuery.is('order_id', null);
            }
            const { data: existingRows, error: existingErr } = await existingQuery;
            if (existingErr) {
                throw new ApiError('Lỗi kiểm tra trùng lặp phiếu giao dịch: ' + existingErr.message, 500);
            }
            return existingRows && existingRows.length > 0 ? existingRows[0] : null;
        };

        const resolveDeduplicatedTransaction = (existing: any) => {
            assertTransactionAmountMatches(existing, numericAmount, type);
            return { transaction: existing, deduplicated: true as const };
        };

        const createOrDeduplicate = async (): Promise<{ transaction: any; deduplicated: boolean; code: string }> => {
            if (idempotencyKey) {
                const existing = await findExistingByIdempotencyKey();
                if (existing) {
                    const dedup = resolveDeduplicatedTransaction(existing);
                    return { ...dedup, code: existing.code };
                }
            }

            let createdTx: any = null;
            let insertErr: any = null;
            let generatedCode = '';

            for (let attempt = 0; attempt < 5; attempt++) {
                generatedCode = await generateTransactionCode(type);

                const insertPayload: Record<string, unknown> = {
                    code: generatedCode,
                    type,
                    category,
                    amount: numericAmount,
                    payment_method: payment_method || 'cash',
                    notes,
                    image_url,
                    date: date || new Date().toISOString().split('T')[0],
                    order_id: resolvedOrderId,
                    order_code: resolvedOrderCode,
                    order_product_id: resolvedProductId,
                    metadata: mergedMetadata,
                    status: req.body.status || 'pending',
                    created_by: req.user!.id,
                    approved_by: req.body.status === 'approved' ? req.user!.id : null,
                    approved_at: req.body.status === 'approved' ? new Date().toISOString() : null,
                };

                const inserted = await supabaseAdmin
                    .from('transactions')
                    .insert(insertPayload)
                    .select(`
                        *,
                        created_by_user:users!transactions_created_by_fkey(id, name, avatar)
                    `)
                    .single();
                createdTx = inserted.data;
                insertErr = inserted.error;

                if (insertErr && String(insertErr.message || '').includes('order_product_id')) {
                    const { order_product_id: _op, ...legacyPayload } = insertPayload;
                    const retry = await supabaseAdmin
                        .from('transactions')
                        .insert(legacyPayload)
                        .select(`
                            *,
                            created_by_user:users!transactions_created_by_fkey(id, name, avatar)
                        `)
                        .single();
                    createdTx = retry.data;
                    insertErr = retry.error;
                }

                if (!insertErr && createdTx) {
                    return { transaction: createdTx, deduplicated: false, code: generatedCode };
                }

                if (!isUniqueConstraintError(insertErr)) break;

                // Nếu trùng do race trên idempotency_key, đọc lại phiếu vừa thắng race và kiểm tra khớp số tiền
                if (idempotencyKey) {
                    const existingAfterRace = await findExistingByIdempotencyKey();
                    if (existingAfterRace) {
                        const dedup = resolveDeduplicatedTransaction(existingAfterRace);
                        return { ...dedup, code: existingAfterRace.code };
                    }
                }
                // Nếu trùng mã code (race generateTransactionCode), lặp lại để sinh mã mới
            }

            console.error('Error creating transaction:', insertErr);
            throw new ApiError('Lỗi khi tạo giao dịch: ' + (insertErr?.message || 'Không thể tạo bản ghi'), 500);
        };

        const result = idempotencyKey
            ? await withTransactionIdempotencyLock(
                  buildIdempotencyLockKey(type, resolvedOrderId, idempotencyKey),
                  createOrDeduplicate
              )
            : await createOrDeduplicate();

        if (result.deduplicated) {
            return res.status(200).json({
                status: 'success',
                data: { transaction: result.transaction, deduplicated: true },
                message: `Phiếu ${type === 'income' ? 'thu' : 'chi'} ${result.transaction.code} đã tồn tại`,
            });
        }

        const transaction = result.transaction;
        const code = result.code;

        const transactionLabel = type === 'income' ? 'phiếu thu' : 'phiếu chi';
        notifyFinanceEvent({
            event: type === 'income' ? 'receipt.created' : 'payment_voucher.created',
            title: type === 'income' ? 'Phiếu thu mới' : 'Phiếu chi mới',
            message: `${req.user!.name} đã tạo ${transactionLabel} ${transaction.code}`,
            actor: req.user!,
            recipientUserIds: [transaction.created_by],
            data: {
                transaction_id: transaction.id,
                receipt_id: type === 'income' ? transaction.id : null,
                payment_voucher_id: type === 'expense' ? transaction.id : null,
                code: transaction.code,
                voucher_code: transaction.code,
                type: transaction.type,
                transaction_type: transaction.type,
                category: transaction.category,
                amount: transaction.amount,
                payment_method: transaction.payment_method,
                status: transaction.status,
                order_id: transaction.order_id,
                order_code: transaction.order_code,
                notes: transaction.notes,
                content: transaction.notes,
                reason: transaction.notes,
                created_by: req.user!.id,
                created_by_name: req.user!.name,
                collector_name: type === 'income' ? req.user!.name : undefined,
                received_by_name: type === 'income' ? req.user!.name : undefined,
            },
        });

        res.status(201).json({
            status: 'success',
            data: { transaction },
            message: `Đã tạo phiếu ${type === 'income' ? 'thu' : 'chi'} ${code}`,
        });
    } catch (error) {
        next(error);
    }
});

// Update transaction status (approve/cancel)
router.patch('/:id/status', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        if (!['approved', 'cancelled', 'pending'].includes(status)) {
            throw new ApiError('Trạng thái không hợp lệ', 400);
        }

        if (status === 'approved' || status === 'cancelled') {
            const role = req.user?.role;
            if (role !== 'admin' && role !== 'manager') {
                throw new ApiError('Chỉ quản lý mới được duyệt/hủy phiếu thu chi', 403);
            }
        }

        const updateData: any = {
            status,
            updated_at: new Date().toISOString(),
        };

        if (status === 'approved') {
            updateData.approved_by = req.user!.id;
            updateData.approved_at = new Date().toISOString();
        }

        const { data: transaction, error } = await supabaseAdmin
            .from('transactions')
            .update(updateData)
            .eq('id', id)
            .select()
            .single();

        if (error) {
            throw new ApiError('Lỗi khi cập nhật trạng thái', 500);
        }

        if ((status === 'approved' || status === 'cancelled') && transaction) {
            const transactionLabel = transaction.type === 'income' ? 'phiếu thu' : 'phiếu chi';
            notifyFinanceEvent({
                event: status === 'approved' ? 'transaction.approved' : 'transaction.cancelled',
                title: status === 'approved' ? 'Phiếu thu/chi đã duyệt' : 'Phiếu thu/chi đã hủy',
                message: `${req.user!.name} đã ${status === 'approved' ? 'duyệt' : 'hủy'} ${transactionLabel} ${transaction.code}`,
                actor: req.user!,
                recipientUserIds: [transaction.created_by, transaction.approved_by],
                data: {
                    transaction_id: transaction.id,
                    code: transaction.code,
                    type: transaction.type,
                    category: transaction.category,
                    amount: transaction.amount,
                    payment_method: transaction.payment_method,
                    status: transaction.status,
                    order_id: transaction.order_id,
                    order_code: transaction.order_code,
                    notes: transaction.notes,
                },
            });
        }

        res.json({
            status: 'success',
            data: { transaction },
            message: status === 'approved' ? 'Đã duyệt phiếu' : status === 'cancelled' ? 'Đã hủy phiếu' : 'Đã cập nhật',
        });
    } catch (error) {
        next(error);
    }
});

// Update transaction
router.put('/:id', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;
        const { category, amount, payment_method, notes, image_url, date } = req.body;

        const { data: existing } = await supabaseAdmin
            .from('transactions')
            .select('id, code, type, status, category, amount, payment_method, notes, image_url, date')
            .eq('id', id)
            .single();

        if (!existing) {
            throw new ApiError('Không tìm thấy giao dịch', 404);
        }

        // Admin được sửa mọi trạng thái; role khác chỉ sửa phiếu chờ duyệt
        if (existing.status !== 'pending' && req.user!.role !== 'admin') {
            throw new ApiError('Chỉ có thể sửa phiếu đang chờ duyệt', 400);
        }

        const updatePayload: Record<string, any> = {
            updated_at: new Date().toISOString(),
        };
        if (category !== undefined) updatePayload.category = category;
        if (amount !== undefined) updatePayload.amount = amount;
        if (payment_method !== undefined) updatePayload.payment_method = payment_method;
        if (notes !== undefined) updatePayload.notes = notes;
        if (image_url !== undefined) updatePayload.image_url = image_url;
        if (date !== undefined) updatePayload.date = date;

        const { data: transaction, error } = await supabaseAdmin
            .from('transactions')
            .update(updatePayload)
            .eq('id', id)
            .select()
            .single();

        if (error) {
            throw new ApiError('Lỗi khi cập nhật giao dịch', 500);
        }

        const changes = buildTransactionChanges(existing, transaction || {});
        if (changes.length > 0) {
            const { error: logError } = await supabaseAdmin.from('transaction_edit_logs').insert({
                transaction_id: id,
                transaction_code: existing.code,
                transaction_type: existing.type,
                edited_by: req.user!.id,
                changes,
            });
            if (logError) {
                console.error('Error writing transaction edit log:', logError);
            }
        }

        res.json({
            status: 'success',
            data: { transaction },
        });
    } catch (error) {
        next(error);
    }
});

// Lịch sử sửa 1 phiếu (admin)
router.get('/:id/edit-logs', authenticate, authorize('admin'), async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabaseAdmin
            .from('transaction_edit_logs')
            .select(`
                *,
                edited_by_user:users!transaction_edit_logs_edited_by_fkey(id, name, avatar)
            `)
            .eq('transaction_id', id)
            .order('created_at', { ascending: false });

        if (error) {
            throw new ApiError('Lỗi khi lấy lịch sử sửa phiếu', 500);
        }

        res.json({
            status: 'success',
            data: { logs: data || [] },
        });
    } catch (error) {
        next(error);
    }
});

// Delete transaction
router.delete('/:id', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;
        const hard = String(req.query.hard || '') === '1' && req.user!.role === 'admin';

        const { data: existing } = await supabaseAdmin
            .from('transactions')
            .select('status')
            .eq('id', id)
            .single();

        if (!existing) {
            throw new ApiError('Không tìm thấy phiếu', 404);
        }

        if (hard) {
            const { error } = await supabaseAdmin.from('transactions').delete().eq('id', id);
            if (error) throw new ApiError('Lỗi khi xóa giao dịch', 500);
            res.json({ status: 'success', message: 'Đã xóa phiếu' });
            return;
        }

        if (existing.status === 'cancelled') {
            throw new ApiError('Phiếu đã bị hủy', 400);
        }

        if (existing.status !== 'pending' && req.user!.role !== 'admin') {
            throw new ApiError('Chỉ có thể xóa phiếu đang chờ duyệt', 400);
        }

        const { error } = await supabaseAdmin
            .from('transactions')
            .update({
                status: 'cancelled',
                updated_at: new Date().toISOString()
            })
            .eq('id', id);

        if (error) {
            throw new ApiError('Lỗi khi hủy giao dịch', 500);
        }

        res.json({
            status: 'success',
            message: 'Đã hủy phiếu',
        });
    } catch (error) {
        next(error);
    }
});

export { router as transactionsRouter };
