import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    assertTransactionAmountMatches,
    buildIdempotencyLockKey,
    isUniqueConstraintError,
    normalizeIdempotencyMetadata,
    withTransactionIdempotencyLock,
} from '../src/utils/transactionIdempotency.js';
import {
    areWebhookEndpointsEqual,
    normalizeWebhookUrl,
} from '../src/utils/webhookNotifier.js';
import {
    assertRemovedProductsHaveNoFinancialLinks,
    isMissingOrderProductIdColumnError,
    resolveProductSnapshotMatches,
    resolveSaleItemSnapshotMatches,
    resolveServiceSnapshotMatches,
} from '../src/utils/orderFullUpdate.js';
import {
    aggregateEmployeeCommissions,
    assertAllPayrollEmployeesSucceeded,
    calculateEmployeeCommissionsForPeriod,
    calculateTechnicianCommissionByKpiPolicy,
    fetchAllPages,
    fetchStoredCommissionsForPeriod,
    fetchValidOrdersForCommission,
    isAutoRecordedOrderCommission,
    isExplicitManualOrderCommission,
    isMissingCommissionSourceColumnError,
    isMissingRelationError,
    isOrderEligibleForCommission,
    shouldIncludeStoredCommissionRow,
} from '../src/utils/commissionCalculator.js';
import {
    buildEmployeeAdvanceSnapshot,
    commitPayrollBatchChanges,
    commitSingleSalaryRecordWithAdvances,
    computeKpiAssignmentBatchRequestHash,
    createEmployeeKpiAssignmentAtomic,
    createEmployeeKpiAssignmentsBatchAtomic,
    getKpiAssignmentIdempotencyStatus,
    isFinalizedPayrollBatchStatus,
    isFinalizedSalaryRecordStatus,
    isMissingPayrollCommitRpcError,
    NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER,
    NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER,
    normalizeAndValidateKpiAssignmentBatch,
    normalizeTimestampMicros,
    pushKpiToSalaryRecordsAtomic,
    reconcileOrFenceKpiAssignmentOperationAtomic,
    stableJsonEqual,
    sumManualAdjustmentDetails,
    validateAdvanceSnapshotMatchesLive,
    validateSalaryRecordSnapshotMatchesLive,
    withPayrollAdvanceSyncLock,
} from '../src/utils/payrollBatchCommit.js';
import { resolveKpiCommissionFactor } from '../src/utils/kpiPayrollResolver.js';
import {
    isMissingReturnToTechRpcError,
    runCheckedAuditWrites,
    runCompensatingRollback,
    wrapMutationWithRollbackErrors,
} from '../src/utils/returnToTechHelper.js';
import { ApiError } from '../src/middleware/errorHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ============================================================================
// 1. Transactions idempotency & concurrency serialization
// ============================================================================
test('normalizeIdempotencyMetadata trims key and drops blank keys', () => {
    const res1 = normalizeIdempotencyMetadata({ idempotency_key: '  ship:ord1:prod1  ', foo: 'bar' }, { product_code: 'P-1' });
    assert.equal(res1.idempotencyKey, 'ship:ord1:prod1');
    assert.equal(res1.metadata.idempotency_key, 'ship:ord1:prod1');
    assert.equal(res1.metadata.product_code, 'P-1');
    assert.equal(res1.metadata.foo, 'bar');

    const res2 = normalizeIdempotencyMetadata({ idempotency_key: '   ', foo: 1 });
    assert.equal(res2.idempotencyKey, '');
    assert.equal('idempotency_key' in res2.metadata, false);
});

test('assertTransactionAmountMatches allows exact/float-noise match and rejects mismatch with 409', () => {
    assert.doesNotThrow(() => {
        assertTransactionAmountMatches({ code: 'PC000001', amount: 35000 }, 35000, 'expense');
        assertTransactionAmountMatches({ code: 'PC000001', amount: '35000.004' }, 35000, 'expense');
    });

    assert.throws(
        () => assertTransactionAmountMatches({ code: 'PC000001', amount: 35000 }, 40000, 'expense'),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    assert.throws(
        () => assertTransactionAmountMatches({ code: 'PC000001', amount: 'invalid' }, 35000, 'expense'),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );
});

test('isUniqueConstraintError detects 23505 and duplicate key without false positives', () => {
    assert.equal(isUniqueConstraintError({ code: '23505', message: 'unique violation' }), true);
    assert.equal(isUniqueConstraintError({ code: 'P0001', message: 'duplicate key value violates unique constraint' }), true);
    assert.equal(isUniqueConstraintError({ code: '42P01', message: 'relation does not exist' }), false);
    assert.equal(isUniqueConstraintError(null), false);
});

test('withTransactionIdempotencyLock serializes concurrent same-key lookup/insert races and releases on error', async () => {
    const lockKey = buildIdempotencyLockKey('expense', 'ord-1', 'after2:ord-1:p1');
    const store = new Map<string, { id: string; amount: number }>();
    let insertCount = 0;

    const runCreate = (amount: number) =>
        withTransactionIdempotencyLock(lockKey, async () => {
            const existing = store.get(lockKey);
            if (existing) {
                assertTransactionAmountMatches({ code: 'PC1', amount: existing.amount }, amount, 'expense');
                return { deduplicated: true, id: existing.id };
            }
            await new Promise((r) => setTimeout(r, 25));
            insertCount += 1;
            const created = { id: `tx-${insertCount}`, amount };
            store.set(lockKey, created);
            return { deduplicated: false, id: created.id };
        });

    const [r1, r2, r3] = await Promise.allSettled([runCreate(30000), runCreate(30000), runCreate(45000)]);
    assert.equal(insertCount, 1);
    assert.equal(r1.status, 'fulfilled');
    assert.equal(r2.status, 'fulfilled');
    assert.equal(r3.status, 'rejected');
    if (r1.status === 'fulfilled' && r2.status === 'fulfilled') {
        assert.equal(r1.value.deduplicated, false);
        assert.equal(r2.value.deduplicated, true);
        assert.equal(r2.value.id, r1.value.id);
    }
    if (r3.status === 'rejected') {
        assert.ok(r3.reason instanceof ApiError && r3.reason.statusCode === 409);
    }

    const failKey = buildIdempotencyLockKey('expense', null, 'throw-key');
    await assert.rejects(() =>
        withTransactionIdempotencyLock(failKey, async () => {
            throw new Error('boom');
        })
    );
    const recovered = await withTransactionIdempotencyLock(failKey, async () => 'ok');
    assert.equal(recovered, 'ok');
});

// ============================================================================
// 2. Webhook URL normalization (case-sensitive path/query/hash/userinfo)
// ============================================================================
test('normalizeWebhookUrl lowercases scheme+host only and preserves case-sensitive segments', () => {
    assert.equal(
        normalizeWebhookUrl('  HTTPS://Example.COM:443/webhook/Crm-Master-XOXO///?Token=AbC#SecTion  '),
        'https://example.com/webhook/Crm-Master-XOXO?Token=AbC#SecTion'
    );
    assert.equal(
        normalizeWebhookUrl('https://Example.com/'),
        normalizeWebhookUrl('https://example.com///')
    );
    assert.equal(
        areWebhookEndpointsEqual(
            'HTTPS://Hooks.Example.COM/webhook/CaseToken',
            'https://hooks.example.com/webhook/CaseToken/'
        ),
        true
    );
    assert.equal(
        areWebhookEndpointsEqual(
            'https://hooks.example.com/webhook/CaseToken',
            'https://hooks.example.com/webhook/casetoken'
        ),
        false
    );
    assert.equal(
        areWebhookEndpointsEqual(
            'https://hooks.example.com/webhook/hook?secret=AbC',
            'https://hooks.example.com/webhook/hook?secret=abc'
        ),
        false
    );
    assert.equal(
        areWebhookEndpointsEqual(
            'https://user:PassA@hooks.example.com/hook',
            'https://user:passa@hooks.example.com/hook'
        ),
        false
    );
});

// ============================================================================
// 3. orderFullUpdate product/service matching & full FK protection (incl. cancelled)
// ============================================================================
test('resolveProductSnapshotMatches matches by ID/code first without array-index drift', () => {
    const oldSnaps = [
        { id: 'p-1', product_code: 'ORD-1', name: 'Giày Nike', type: 'giay', images: ['img1.jpg'] },
        { id: 'p-2', product_code: 'ORD-2', name: 'Túi Gucci', type: 'tui', images: ['img2.jpg'] },
    ];
    const incoming = [
        { id: 'p-2', name: 'Túi Gucci (đã sửa)', type: 'tui' },
        { id: 'p-1', name: 'Giày Nike', type: 'giay' },
    ];
    const matches = resolveProductSnapshotMatches(incoming, oldSnaps, 'ord-1');
    assert.equal(matches.get(0)?.id, 'p-2');
    assert.equal(matches.get(1)?.id, 'p-1');
});

test('resolveProductSnapshotMatches runs detailed pass before name+type pass (order-independent)', () => {
    const oldSnaps = [
        { id: 'p-1', name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Trắng', size: '40' },
        { id: 'p-2', name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Đen', size: '41' },
    ];
    const incoming = [
        { name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Đỏ', size: '42' },
        { name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Đen', size: '41' },
    ];
    const matches = resolveProductSnapshotMatches(incoming, oldSnaps, 'ord-1');
    assert.equal(matches.get(1)?.id, 'p-2');
    assert.equal(matches.get(0)?.id, 'p-1');
});

test('resolveProductSnapshotMatches rejects both 1-to-many and many-to-1 ambiguity with 409', () => {
    assert.throws(
        () =>
            resolveProductSnapshotMatches(
                [{ name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Trắng', size: '40' }],
                [
                    { id: 'p-1', name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Trắng', size: '40' },
                    { id: 'p-2', name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Trắng', size: '40' },
                ],
                'ord-1'
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    assert.throws(
        () =>
            resolveProductSnapshotMatches(
                [
                    { name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Trắng', size: '40' },
                    { name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Trắng', size: '40' },
                ],
                [{ id: 'p-1', name: 'Giày Nike', type: 'giay', brand: 'Nike', color: 'Trắng', size: '40' }],
                'ord-1'
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    const noMatch = resolveProductSnapshotMatches(
        [{ name: 'Áo khoác da', type: 'ao' }],
        [{ id: 'p-1', name: 'Giày Nike', type: 'giay', images: ['shoe.jpg'] }],
        'ord-1'
    );
    assert.equal(noMatch.get(0), undefined);
});

test('resolveServiceSnapshotMatches uniquely matches duplicate services via order_product_service_id and rejects ambiguous duplicates with 409', () => {
    const oldSvcs = [
        { id: 'ops-1', item_type: 'service', service_id: 'svc-clean', package_id: null, item_name: 'Vệ sinh giày' },
        { id: 'ops-2', item_type: 'service', service_id: 'svc-clean', package_id: null, item_name: 'Vệ sinh giày' },
    ];

    // With order_product_service_id (reordered) -> exact unambiguous 1-to-1 match
    const exact = resolveServiceSnapshotMatches(
        [
            { id: 'svc-clean', order_product_service_id: 'ops-2', type: 'service', name: 'Vệ sinh giày' },
            { id: 'svc-clean', order_product_service_id: 'ops-1', type: 'service', name: 'Vệ sinh giày' },
        ],
        oldSvcs,
        'Giày Nike'
    );
    assert.equal(exact.get(0)?.id, 'ops-2');
    assert.equal(exact.get(1)?.id, 'ops-1');

    // Without order_product_service_id on duplicate services -> 409 fail-fast
    assert.throws(
        () =>
            resolveServiceSnapshotMatches(
                [
                    { id: 'svc-clean', type: 'service', name: 'Vệ sinh giày' },
                    { id: 'svc-clean', type: 'service', name: 'Vệ sinh giày' },
                ],
                oldSvcs,
                'Giày Nike'
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // 2 incoming duplicate services competing for 1 old service without order_product_service_id -> 409
    assert.throws(
        () =>
            resolveServiceSnapshotMatches(
                [
                    { id: 'svc-clean', type: 'service', name: 'Vệ sinh giày' },
                    { id: 'svc-clean', type: 'service', name: 'Vệ sinh giày' },
                ],
                [oldSvcs[0]],
                'Giày Nike'
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );
});

test('assertRemovedProductsHaveNoFinancialLinks blocks 409 for BOTH active and cancelled transactions/payment_records', async () => {
    const makeMockSupabase = (
        txRes: { data: any[] | null; error: any },
        payRes: { data: any[] | null; error: any }
    ) =>
        ({
            from: (table: string) => ({
                select: () => ({
                    in: () => ({
                        limit: async () => (table === 'transactions' ? txRes : payRes),
                    }),
                }),
            }),
        }) as any;

    // Cancelled transaction still has ON DELETE SET NULL FK -> MUST block 409
    await assert.rejects(
        () =>
            assertRemovedProductsHaveNoFinancialLinks(
                makeMockSupabase(
                    { data: [{ id: 'tx-cancelled', code: 'PT00001', order_product_id: 'p-1', status: 'cancelled' }], error: null },
                    { data: [], error: null }
                ),
                [{ id: 'p-1', name: 'Giày Nike', product_code: 'HD1-1' }]
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409 && /PT00001/.test(err.message)
    );

    // Cancelled payment_record still has ON DELETE SET NULL FK -> MUST block 409
    await assert.rejects(
        () =>
            assertRemovedProductsHaveNoFinancialLinks(
                makeMockSupabase(
                    { data: [], error: null },
                    { data: [{ id: 'pay-cancelled', order_product_id: 'p-1', transaction_status: 'cancelled' }], error: null }
                ),
                [{ id: 'p-1', name: 'Giày Nike', product_code: 'HD1-1' }]
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // Passes cleanly when zero linked rows exist
    await assert.doesNotReject(() =>
        assertRemovedProductsHaveNoFinancialLinks(
            makeMockSupabase({ data: [], error: null }, { data: [], error: null }),
            [{ id: 'p-1', name: 'Giày Nike' }]
        )
    );

    // Real DB error throws 500
    await assert.rejects(
        () =>
            assertRemovedProductsHaveNoFinancialLinks(
                makeMockSupabase({ data: null, error: { code: '57014', message: 'timeout' } }, { data: [], error: null }),
                [{ id: 'p-1', name: 'Giày Nike' }]
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 500
    );

    // Unrelated missing column (42703/PGRST204 NOT mentioning order_product_id) MUST fail closed with 500!
    assert.equal(isMissingOrderProductIdColumnError({ code: '42703', message: 'column payment_records.transaction_status does not exist' }), false);
    assert.equal(isMissingOrderProductIdColumnError({ code: 'PGRST204', message: "Could not find the 'status' column of 'transactions'" }), false);
    assert.equal(isMissingOrderProductIdColumnError({ code: '42703', message: 'column transactions.order_product_id does not exist' }), true);

    await assert.rejects(
        () =>
            assertRemovedProductsHaveNoFinancialLinks(
                makeMockSupabase(
                    { data: [], error: null },
                    { data: null, error: { code: '42703', message: 'column payment_records.other_col does not exist' } }
                ),
                [{ id: 'p-1', name: 'Giày Nike' }]
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 500
    );
});

test('resolveSaleItemSnapshotMatches preserves add-on order_items IDs and rejects ambiguous duplicates with 409', () => {
    const oldItems = [
        { id: 'oi-1', product_id: 'prod-spray', item_code: 'IT1', item_name: 'Xịt nano' },
        { id: 'oi-2', product_id: 'prod-spray', item_code: 'IT2', item_name: 'Xịt nano' },
    ];

    const matched = resolveSaleItemSnapshotMatches(
        [
            { order_item_id: 'oi-2', product_id: 'prod-spray', name: 'Xịt nano' },
            { order_item_id: 'oi-1', product_id: 'prod-spray', name: 'Xịt nano' },
        ],
        oldItems,
        'ord-1'
    );
    assert.equal(matched.get(0)?.id, 'oi-2');
    assert.equal(matched.get(1)?.id, 'oi-1');

    assert.throws(
        () =>
            resolveSaleItemSnapshotMatches(
                [
                    { product_id: 'prod-spray', name: 'Xịt nano' },
                    { product_id: 'prod-spray', name: 'Xịt nano' },
                ],
                oldItems,
                'ord-1'
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );
});

// ============================================================================
// 4. Payroll & salary commissions: cancelled paid exclusion, same-period bonus retention,
//    tech fallback, pagination, and fail-loudly payroll errors
// ============================================================================
test('fetchValidOrdersForCommission excludes cancelled paid orders at both query and filter layers', async () => {
    let neqCalledWith: [string, string] | null = null;
    const mockSupabase = {
        from: () => ({
            select: () => ({
                or: () => ({
                    neq: (col: string, val: string) => {
                        neqCalledWith = [col, val];
                        return {
                            gte: () => ({
                                lte: () => ({
                                    order: () => ({
                                        range: async () => ({
                                            data: [
                                                { id: 'ord-ok', status: 'completed', payment_status: 'paid' },
                                                { id: 'ord-cancelled-paid', status: 'cancelled', payment_status: 'paid' },
                                            ],
                                            error: null,
                                        }),
                                    }),
                                }),
                            }),
                        };
                    },
                }),
            }),
        }),
    } as any;

    const orders = await fetchValidOrdersForCommission(mockSupabase, {
        startDate: '2026-08-01',
        endDate: '2026-08-31',
        validOrderFilter: 'payment_status.eq.paid',
        onlyFullyPaid: true,
    });

    assert.deepEqual(neqCalledWith, ['status', 'cancelled']);
    assert.deepEqual(orders.map((o) => o.id), ['ord-ok']);
});

test('commissionCalculator excludes cancelled paid orders, retains same-period bonus & prior-period stored rows, and applies tech rate fallback', () => {
    const validOrderIdSet = new Set(['ord-1', 'ord-no-line-comm']);
    const extraOrdersById = new Map([
        ['ord-prev-month-done', { id: 'ord-prev-month-done', status: 'completed', payment_status: 'paid' }],
        ['ord-prev-month-unpaid-done', { id: 'ord-prev-month-unpaid-done', status: 'completed', payment_status: 'unpaid' }],
        ['ord-cancelled', { id: 'ord-cancelled', status: 'cancelled', payment_status: 'paid' }],
    ]);

    assert.equal(isAutoRecordedOrderCommission({ notes: 'Hoa hồng KTV cho dịch vụ ABC (Đơn HD1)' }), true);
    assert.equal(isAutoRecordedOrderCommission({ notes: 'Thưởng hỗ trợ đơn HD1' }), false);
    assert.equal(isOrderEligibleForCommission({ status: 'cancelled', payment_status: 'paid' }, false), false);
    assert.equal(isOrderEligibleForCommission({ status: 'completed', payment_status: 'unpaid' }, false), true);
    assert.equal(isOrderEligibleForCommission({ status: 'completed', payment_status: 'unpaid' }, true), false);

    // Same-period bonus commission_type -> RETAINED
    assert.equal(
        shouldIncludeStoredCommissionRow(
            { order_id: 'ord-1', commission_type: 'bonus', amount: 40000 },
            { validOrderIdSet, recalculatedOrderIds: new Set(['ord-1']), extraOrdersById }
        ),
        true
    );
    // Same-period manual service credit for order with NO recalculated commission -> RETAINED
    assert.equal(
        shouldIncludeStoredCommissionRow(
            { order_id: 'ord-no-line-comm', commission_type: 'service', notes: 'Thưởng thêm xử lý gấp', amount: 30000 },
            { validOrderIdSet, recalculatedOrderIds: new Set(['ord-1']), extraOrdersById }
        ),
        true
    );
    // Auto-recorded row for same-period order -> EXCLUDED even if recalculatedOrderIds empty
    assert.equal(
        shouldIncludeStoredCommissionRow(
            { order_id: 'ord-no-line-comm', commission_type: 'service', notes: 'Hoa hồng KTV cho dịch vụ X (Đơn HD2)' },
            { validOrderIdSet, recalculatedOrderIds: new Set(), extraOrdersById }
        ),
        false
    );
    // Independent manual order-linked service/product adjustment -> RETAINED EVEN WHEN employee also has line-item commissions on ord-1!
    assert.equal(isExplicitManualOrderCommission({ notes: 'Thưởng hỗ trợ khách VIP đơn HD1' }), true);
    assert.equal(isExplicitManualOrderCommission({ notes: 'Hoa hồng KTV cho dịch vụ X (Đơn HD1)' }), false);
    assert.equal(
        shouldIncludeStoredCommissionRow(
            { order_id: 'ord-1', commission_type: 'service', notes: 'Thưởng hỗ trợ khách VIP đơn HD1', amount: 35000 },
            { validOrderIdSet, recalculatedOrderIds: new Set(['ord-1']), extraOrdersById }
        ),
        true
    );
    // Legacy blank-notes row on order with recalculated line items -> EXCLUDED to avoid double counting
    assert.equal(
        shouldIncludeStoredCommissionRow(
            { order_id: 'ord-1', commission_type: 'service', notes: '', amount: 90000 },
            { validOrderIdSet, recalculatedOrderIds: new Set(['ord-1']), extraOrdersById }
        ),
        false
    );

    const breakdown = aggregateEmployeeCommissions({
        validOrders: [
            // 10% discount order -> multiplier 0.9
            { id: 'ord-1', status: 'completed', payment_status: 'paid', subtotal: 1000000, discount: 100000, discount_type: 'percent', discount_value: 10, total_amount: 900000 },
            { id: 'ord-no-line-comm', status: 'completed', payment_status: 'paid', subtotal: 500000, discount: 0, total_amount: 500000 },
            // Cancelled paid order sneaked in -> MUST be ignored!
            { id: 'ord-cancelled-sneak', status: 'cancelled', payment_status: 'paid', subtotal: 1000000, discount: 0, total_amount: 1000000 },
        ],
        storedCommissions: [
            // Auto-recorded same-month order commission (must NOT double count)
            { order_id: 'ord-1', commission_type: 'service', amount: 90000, notes: 'Hoa hồng KTV cho dịch vụ A (Đơn HD1)' },
            // Legacy blank-notes row on ord-1 where line items exist (must NOT double count)
            { order_id: 'ord-1', commission_type: 'product', amount: 45000, notes: null },
            // Independent manual order-linked service adjustment on ord-1 (MUST retain even with line items!)
            { order_id: 'ord-1', commission_type: 'service', amount: 35000, notes: 'Điều chỉnh thủ công hỗ trợ khách VIP' },
            // Same-period order-linked bonus record (MUST retain!)
            { order_id: 'ord-1', commission_type: 'bonus', amount: 40000, notes: 'Thưởng hoàn thiện xuất sắc' },
            // Same-period manual order-linked row on order where user had no line-item commission (MUST retain!)
            { order_id: 'ord-no-line-comm', commission_type: 'service', amount: 30000, notes: 'Thưởng hỗ trợ đơn' },
            // Eligible prior-month order completed in this month (MUST retain)
            { order_id: 'ord-prev-month-done', commission_type: 'product', amount: 50000 },
            // Cancelled order (must NOT leak in)
            { order_id: 'ord-cancelled', commission_type: 'service', amount: 75000 },
            // Manual standalone adjustment (MUST count)
            { order_id: null, commission_type: 'service', amount: 25000 },
            // Referral commission (MUST count)
            { order_id: 'ord-1', commission_type: 'referral', amount: 15000 },
        ],
        extraOrdersById,
        onlyFullyPaid: false,
        defaultTechCommissionRate: 8,
        v1SalesItems: [
            { id: 'item-1', order_id: 'ord-1', commission_sale_amount: 50000, item_type: 'product' },
            { id: 'item-2-v1-only', order_id: 'ord-1', commission_sale_amount: 20000, item_type: 'service' },
            // On cancelled paid order -> MUST be ignored!
            { id: 'item-cancelled', order_id: 'ord-cancelled-sneak', commission_sale_amount: 100000, item_type: 'product' },
        ],
        v1TechItems: [
            { id: 'item-3', order_id: 'ord-1', commission_tech_amount: 30000 },
        ],
        v2SaleItems: [
            { order_item_id: 'item-1', order_id: 'ord-1', total_price: 500000, commission: 10 }, // 45000
        ],
        v2SaleServices: [
            { order_id: 'ord-1', unit_price: 400000, commission: 5 }, // 18000
        ],
        v2TechServices: [
            { order_id: 'ord-1', unit_price: 400000, commission: 10 }, // explicit 10% -> 36000
            { order_id: 'ord-1', unit_price: 500000, commission: 0 },  // fallback 8% -> 36000
        ],
    });

    // productCommission = 50000 (prior-month stored eligible) + 45000 (v2 item-1 ONLY) = 95000
    assert.equal(breakdown.productCommission, 95000);
    // serviceCommission = 18000 (v1 item-2) + 27000 (v1 tech) + 18000 (v2 sale svc) + 36000 (v2 tech) + 36000 (v2 tech fallback)
    //                   + 35000 (manual ord-1 adj) + 40000 (same-period bonus) + 30000 (same-period manual) + 25000 (standalone manual) = 265000
    assert.equal(breakdown.serviceCommission, 265000);
    assert.equal(breakdown.referralCommission, 15000);
});

test('assertAllPayrollEmployeesSucceeded throws 500 when any employee calculation fails', () => {
    assert.doesNotThrow(() => assertAllPayrollEmployeesSucceeded(5, []));
    assert.throws(
        () =>
            assertAllPayrollEmployeesSucceeded(5, [
                { userId: 'u-1', error: 'DB timeout' },
                { userId: 'u-2', error: 'Invalid salary record' },
            ]),
        (err: unknown) => err instanceof ApiError && err.statusCode === 500 && /2\/5/.test(err.message) && /u-1/.test(err.message)
    );
});

test('fetchAllPages paginates cleanly beyond pageSize without truncating', async () => {
    const dataset = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
    let calls = 0;
    const rows = await fetchAllPages<{ id: number }>(
        async (from, to) => {
            calls += 1;
            return { data: dataset.slice(from, to + 1), error: null };
        },
        { pageSize: 10, errorPrefix: 'test' }
    );
    assert.equal(calls, 3);
    assert.equal(rows.length, 25);
    assert.equal(rows[24].id, 25);
});

test('calculateEmployeeCommissionsForPeriod throws on real commissions DB error and tolerates 42P01', async () => {
    const makeMockSupabase = (commErr: { code: string; message: string }) =>
        ({
            from: (table: string) => {
                if (table === 'users') {
                    return {
                        select: () => ({
                            eq: () => ({
                                maybeSingle: async () => ({ data: { commission: 10 }, error: null }),
                            }),
                        }),
                    };
                }
                return {
                    select: () => ({
                        eq: () => ({
                            in: () => ({
                                gte: () => ({
                                    lte: () => ({
                                        order: () => ({
                                            range: async () => ({ data: null, error: commErr }),
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    }),
                };
            },
        }) as any;

    await assert.rejects(
        () =>
            calculateEmployeeCommissionsForPeriod(
                makeMockSupabase({ code: '57014', message: 'statement timeout' }),
                { userId: 'u1', startDate: '2026-08-01', endDate: '2026-08-31', validOrders: [] }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 500
    );

    const res = await calculateEmployeeCommissionsForPeriod(
        makeMockSupabase({ code: '42P01', message: 'relation "commissions" does not exist' }),
        { userId: 'u1', startDate: '2026-08-01', endDate: '2026-08-31', validOrders: [] }
    );
    assert.deepEqual(res, { serviceCommission: 0, productCommission: 0, referralCommission: 0 });
});

// ============================================================================
// 5. return-to-tech RPC security, retry-safety, rollback & audit checking
// ============================================================================
test('isMissingReturnToTechRpcError distinguishes missing RPC from internal SQL errors', () => {
    assert.equal(
        isMissingReturnToTechRpcError({ code: 'PGRST202', message: 'Could not find the function public.return_order_product_to_tech' }, 'return_order_product_to_tech'),
        true
    );
    assert.equal(
        isMissingReturnToTechRpcError({ code: '42883', message: 'function public.return_order_item_to_tech(uuid, text, uuid) does not exist' }, 'return_order_item_to_tech'),
        true
    );
    assert.equal(
        isMissingReturnToTechRpcError({ code: '42P01', message: 'relation "order_workflow_step_log" does not exist' }, 'return_order_product_to_tech'),
        false
    );
    assert.equal(
        isMissingReturnToTechRpcError({ code: 'P0002', message: 'ORDER_PRODUCT_NOT_FOUND' }, 'return_order_product_to_tech'),
        false
    );
});

test('runCompensatingRollback and runCheckedAuditWrites capture returned Supabase errors and exceptions', async () => {
    const executed: string[] = [];
    const rbErrors = await runCompensatingRollback('test-rb', [
        {
            label: 'orders(o1)',
            run: async () => {
                executed.push('orders');
                return { error: null };
            },
        },
        {
            label: 'order_products(p1)',
            run: async () => {
                executed.push('products');
                return { error: { message: 'RLS denied' } };
            },
        },
        {
            label: 'order_item_steps(s1)',
            run: async () => {
                executed.push('steps');
                throw new Error('connection reset');
            },
        },
    ]);

    assert.deepEqual(executed, ['orders', 'products', 'steps']);
    assert.equal(rbErrors.length, 2);
    assert.match(rbErrors[0], /order_products\(p1\): RLS denied/);
    assert.match(rbErrors[1], /order_item_steps\(s1\): connection reset/);

    const wrapped = wrapMutationWithRollbackErrors('test-rb', new ApiError('Primary failure', 500), rbErrors);
    assert.ok(wrapped instanceof ApiError);
    assert.match(wrapped.message, /Primary failure/);
    assert.match(wrapped.message, /RLS denied/);

    const auditWarnings = await runCheckedAuditWrites('test-audit', [
        { label: 'log1', run: async () => ({ error: null }) },
        { label: 'log2', run: async () => ({ error: { message: 'FK violation' } }) },
        { label: 'log3', run: async () => { throw new Error('timeout'); } },
    ]);
    assert.equal(auditWarnings.length, 2);
    assert.match(auditWarnings[0], /log2: FK violation/);
    assert.match(auditWarnings[1], /log3: timeout/);
});

test('SQL migration 20260807 enforces positive service_role allowlist, retry-safe idempotency, safe search_path, and scalar step vars', () => {
    const sqlPath = resolve(__dirname, '../../supabase/migrations/20260807_reliability_idempotency_and_return_to_tech_rpc.sql');
    const sql = readFileSync(sqlPath, 'utf8');

    assert.match(sql, /btrim\(metadata->>'idempotency_key'\)/);
    assert.match(sql, /SET search_path = public, pg_temp/);
    assert.match(sql, /v_caller_role IS DISTINCT FROM 'service_role'/);
    assert.match(sql, /FORBIDDEN_CALLER_ROLE/);
    assert.match(sql, /v_product\.current_phase = 'workflow' AND v_product\.after_sale_stage IS NULL/);
    assert.match(sql, /v_item\.current_phase = 'workflow' AND v_item\.after_sale_stage IS NULL/);
    assert.match(sql, /'already_in_workflow',\s*true/);
    assert.match(sql, /s\.status IN \('assigned', 'in_progress'\)/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.return_order_product_to_tech\(uuid, text, uuid\) FROM PUBLIC;/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.return_order_item_to_tech\(uuid, text, uuid\) FROM PUBLIC;/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.return_order_product_to_tech\(uuid, text, uuid\) TO service_role/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.return_order_item_to_tech\(uuid, text, uuid\) TO service_role/);
    assert.doesNotMatch(sql, /\bv_step\s+record\b/i);
    assert.doesNotMatch(sql, /\bv_step\.id\b/i);
    assert.doesNotMatch(sql, /'\[\]'::jsonb/);
});

// ============================================================================
// 6. Payroll atomic commit RPC + fallback invariants (retries, finalized rows, races, period, KPI errors, source)
// ============================================================================
test('fetchStoredCommissionsForPeriod selects source column, falls back ONLY when source is missing, and propagates real errors', async () => {
    assert.equal(isMissingCommissionSourceColumnError({ code: '42703', message: 'column commissions.source does not exist' }), true);
    assert.equal(isMissingCommissionSourceColumnError({ code: '42703', message: 'column commissions.amount does not exist' }), false);

    const selectedCols: string[] = [];
    const mockFallbackDb = {
        from: () => ({
            select: (cols: string) => {
                selectedCols.push(cols);
                return {
                    eq: () => ({
                        in: () => ({
                            gte: () => ({
                                lte: () => ({
                                    order: () => ({
                                        range: async () => {
                                            if (cols.includes('source')) {
                                                return { data: null, error: { code: '42703', message: 'column commissions.source does not exist' } };
                                            }
                                            return {
                                                data: [{ id: 'c-1', order_id: 'ord-1', amount: 30000, commission_type: 'service', notes: 'Thưởng tay' }],
                                                error: null,
                                            };
                                        },
                                    }),
                                }),
                            }),
                        }),
                    }),
                };
            },
        }),
    } as any;

    const rows = await fetchStoredCommissionsForPeriod(mockFallbackDb, {
        userId: 'u-1',
        startDate: '2026-08-01',
        endDate: '2026-08-31',
    });
    assert.equal(selectedCols.length, 2);
    assert.match(selectedCols[0], /source/);
    assert.doesNotMatch(selectedCols[1], /source/);
    assert.equal(rows.length, 1);

    // When source column exists, source='manual' is preserved even when notes is empty!
    const mockWithSource = {
        from: () => ({
            select: () => ({
                eq: () => ({
                    in: () => ({
                        gte: () => ({
                            lte: () => ({
                                order: () => ({
                                    range: async () => ({
                                        data: [{ id: 'c-2', order_id: 'ord-1', amount: 40000, commission_type: 'service', notes: null, source: 'manual' }],
                                        error: null,
                                    }),
                                }),
                            }),
                        }),
                    }),
                }),
            }),
        }),
    } as any;
    const rowsWithSource = await fetchStoredCommissionsForPeriod(mockWithSource, {
        userId: 'u-1',
        startDate: '2026-08-01',
        endDate: '2026-08-31',
    });
    assert.equal(rowsWithSource[0].source, 'manual');
    assert.equal(isExplicitManualOrderCommission(rowsWithSource[0]), true);
});

test('calculateTechnicianCommissionByKpiPolicy throws on DB errors instead of silently returning 0', async () => {
    const mockErrorDb = {
        from: (table: string) => ({
            select: () => ({
                eq: () => ({
                    in: () => ({
                        order: () => ({
                            range: async () =>
                                table === 'order_items'
                                    ? { data: null, error: { code: '57014', message: 'query timeout on order_items' } }
                                    : { data: [], error: null },
                        }),
                    }),
                }),
            }),
        }),
    } as any;

    await assert.rejects(
        () =>
            calculateTechnicianCommissionByKpiPolicy(mockErrorDb, {
                userId: 'tech-1',
                validOrderIds: ['ord-1'],
                kpiFactor: 100,
            }),
        (err: unknown) => err instanceof ApiError && err.statusCode === 500 && /query timeout/.test(err.message)
    );
});

test('buildEmployeeAdvanceSnapshot preserves already-deducted advances on repeated generate and validateAdvanceSnapshotMatchesLive catches races', () => {
    // Retry / repeated generate: adv-1 already deducted, adv-2 newly approved
    const snap = buildEmployeeAdvanceSnapshot([
        { id: 'adv-1', amount: 500000, status: 'deducted' },
        { id: 'adv-2', amount: 300000, status: 'approved' },
    ]);
    assert.equal(snap.expectedTotal, 800000);
    assert.deepEqual(snap.deducted, [{ id: 'adv-1', amount: 500000 }]);
    assert.deepEqual(snap.approved, [{ id: 'adv-2', amount: 300000 }]);

    // Exact match passes before deduction
    assert.doesNotThrow(() =>
        validateAdvanceSnapshotMatchesLive('u-1', snap, [
            { id: 'adv-1', amount: 500000, status: 'deducted' },
            { id: 'adv-2', amount: 300000, status: 'approved' },
        ])
    );

    // Concurrent new approved advance adv-3 appears mid-flight -> 409!
    assert.throws(
        () =>
            validateAdvanceSnapshotMatchesLive('u-1', snap, [
                { id: 'adv-1', amount: 500000, status: 'deducted' },
                { id: 'adv-2', amount: 300000, status: 'approved' },
                { id: 'adv-3', amount: 200000, status: 'approved' },
            ]),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // Concurrent amount edit on adv-2 -> 409!
    assert.throws(
        () =>
            validateAdvanceSnapshotMatchesLive('u-1', snap, [
                { id: 'adv-1', amount: 500000, status: 'deducted' },
                { id: 'adv-2', amount: 350000, status: 'approved' },
            ]),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // After deduction check: both adv-1 and adv-2 must be deducted and zero approved
    assert.doesNotThrow(() =>
        validateAdvanceSnapshotMatchesLive(
            'u-1',
            snap,
            [
                { id: 'adv-1', amount: 500000, status: 'deducted' },
                { id: 'adv-2', amount: 300000, status: 'deducted' },
            ],
            { afterDeduction: true }
        )
    );
});

test('isMissingPayrollCommitRpcError and finalized status helpers enforce fail-closed guards', () => {
    assert.equal(isMissingPayrollCommitRpcError({ code: 'PGRST202', message: 'Could not find the function' }), true);
    assert.equal(isMissingPayrollCommitRpcError({ code: '42883', message: 'function commit_payroll_batch_records does not exist' }), true);
    assert.equal(isMissingPayrollCommitRpcError({ code: 'P0001', message: 'PAYROLL_BATCH_FINALIZED' }), false);
    assert.equal(isMissingPayrollCommitRpcError({ code: '40001', message: 'SALARY_ADVANCE_STATE_CHANGED' }), false);

    assert.equal(isFinalizedPayrollBatchStatus('locked'), true);
    assert.equal(isFinalizedPayrollBatchStatus('approved'), true);
    assert.equal(isFinalizedPayrollBatchStatus('paid'), true);
    assert.equal(isFinalizedPayrollBatchStatus('pending'), false);

    assert.equal(isFinalizedSalaryRecordStatus('paid'), true);
    assert.equal(isFinalizedSalaryRecordStatus('approved'), true);
    assert.equal(isFinalizedSalaryRecordStatus('locked'), true);
    assert.equal(isFinalizedSalaryRecordStatus('draft'), false);
});

test('commitPayrollBatchChanges rejects finalized batch, period mismatch, finalized salary_records, 0-row recalc, and advance races with 409', async () => {
    const emptySnap = buildEmployeeAdvanceSnapshot([]);

    // 1) Finalized existing_record_status rejected before any DB call
    let rpcCalled = false;
    await assert.rejects(
        () =>
            commitPayrollBatchChanges(
                { rpc: async () => { rpcCalled = true; return { data: null, error: null }; } } as any,
                {
                    batchId: 'batch-1',
                    month: 8,
                    year: 2026,
                    mode: 'generate',
                    notes: null,
                    updateNotes: false,
                    actorId: 'admin-1',
                    records: [
                        { user_id: 'u-1', existing_record_id: 'sr-1', existing_record_status: 'paid', advanceSnapshot: emptySnap, salaryData: { net_salary: 100 } },
                    ],
                }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );
    assert.equal(rpcCalled, false);

    // 2) RPC errors map cleanly to 409/404 without falling back
    for (const [code, message, expectedStatus] of [
        ['22023', 'PAYROLL_BATCH_PERIOD_MISMATCH', 409],
        ['P0001', 'PAYROLL_BATCH_FINALIZED', 409],
        ['P0001', 'SALARY_RECORD_FINALIZED', 409],
        ['40001', 'SALARY_ADVANCE_STATE_CHANGED', 409],
        ['P0002', 'SALARY_RECORD_NOT_FOUND', 404],
    ] as const) {
        await assert.rejects(
            () =>
                commitPayrollBatchChanges(
                    { rpc: async () => ({ data: null, error: { code, message } }) } as any,
                    {
                        batchId: 'batch-1',
                        month: 8,
                        year: 2026,
                        mode: 'recalculate',
                        notes: null,
                        updateNotes: false,
                        actorId: 'admin-1',
                        records: [{ user_id: 'u-1', advanceSnapshot: emptySnap, salaryData: { net_salary: 100 } }],
                    }
                ),
            (err: unknown) => err instanceof ApiError && err.statusCode === expectedStatus
        );
    }

    // 3) Fallback: rejects finalized batch or period mismatch before writing anything
    const makeBatchFallbackMock = (batchRow: Record<string, any>) =>
        ({
            rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }),
            from: () => ({
                select: () => ({
                    eq: () => ({
                        single: async () => ({ data: batchRow, error: null }),
                    }),
                }),
            }),
        }) as any;

    await assert.rejects(
        () =>
            commitPayrollBatchChanges(
                makeBatchFallbackMock({ id: 'batch-1', month: 7, year: 2026, status: 'pending' }),
                {
                    batchId: 'batch-1',
                    month: 8,
                    year: 2026,
                    mode: 'recalculate',
                    notes: null,
                    updateNotes: false,
                    actorId: 'admin-1',
                    allowNonAtomicFallback: true,
                    records: [{ user_id: 'u-1', advanceSnapshot: emptySnap, salaryData: { net_salary: 100 } }],
                }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    await assert.rejects(
        () =>
            commitPayrollBatchChanges(
                makeBatchFallbackMock({ id: 'batch-1', month: 8, year: 2026, status: 'approved' }),
                {
                    batchId: 'batch-1',
                    month: 8,
                    year: 2026,
                    mode: 'generate',
                    notes: null,
                    updateNotes: false,
                    actorId: 'admin-1',
                    allowNonAtomicFallback: true,
                    records: [{ user_id: 'u-1', advanceSnapshot: emptySnap, salaryData: { net_salary: 100 } }],
                }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );
});

test('commitPayrollBatchChanges rolls back modified salary_records and guards rollback against overwriting concurrently finalized records', async () => {
    const restoredSalaryRecords: string[] = [];
    const seenOrFilters: string[] = [];
    let updateCallCount = 0;
    let simulateSr1ConcurrentlyFinalizedBeforeRollback = false;
    const advSnapU1 = buildEmployeeAdvanceSnapshot([{ id: 'adv-1', amount: 100000, status: 'approved' }]);
    const advSnapU2 = buildEmployeeAdvanceSnapshot([]);

    const makeMockSupabase = () =>
        ({
            rpc: async () => ({
                data: null,
                error: { code: 'PGRST202', message: 'Could not find the function public.commit_payroll_batch_records' },
            }),
            from: (table: string) => {
                if (table === 'payroll_batches') {
                    return {
                        select: () => ({
                            eq: () => ({
                                single: async () => ({
                                    data: { id: 'batch-1', month: 8, year: 2026, status: 'pending', notes: null, total_salary: 100, total_paid: 0, total_remaining: 100, employee_count: 2, updated_at: '2026-08-01' },
                                    error: null,
                                }),
                                maybeSingle: async () => ({ data: { status: 'pending' }, error: null }),
                            }),
                        }),
                        update: () => ({
                            eq: () => ({
                                or: (filter: string) => {
                                    seenOrFilters.push(filter);
                                    return { select: async () => ({ data: [{ id: 'batch-1' }], error: null }) };
                                },
                            }),
                        }),
                    };
                }
                if (table === 'salary_records') {
                    return {
                        select: () => ({
                            in: () => ({
                                eq: () => ({
                                    order: () => ({
                                        range: async () => ({
                                            data: [
                                                { id: 'sr-1', user_id: 'u-1', status: 'draft', net_salary: 100 },
                                                { id: 'sr-2', user_id: 'u-2', status: 'draft', net_salary: 200 },
                                            ],
                                            error: null,
                                        }),
                                    }),
                                }),
                            }),
                        }),
                        update: (_payload: any) => ({
                            eq: (col: string, val: string) => {
                                if (col === 'id') {
                                    return {
                                        or: (filter: string) => {
                                            seenOrFilters.push(filter);
                                            return {
                                                select: async () => {
                                                    if (simulateSr1ConcurrentlyFinalizedBeforeRollback) {
                                                        // Concurrently finalized to paid/approved/locked -> .or(...) matches 0 rows, MUST NOT overwrite!
                                                        return { data: [], error: null };
                                                    }
                                                    restoredSalaryRecords.push(val);
                                                    return { data: [{ id: val }], error: null };
                                                },
                                            };
                                        },
                                    };
                                }
                                return {
                                    eq: () => ({
                                        or: (filter: string) => {
                                            seenOrFilters.push(filter);
                                            return {
                                                select: async () => {
                                                    updateCallCount += 1;
                                                    if (updateCallCount === 1) {
                                                        return { data: [{ id: 'sr-1' }], error: null };
                                                    }
                                                    // 2nd employee concurrently finalized/deleted -> 0 rows affected!
                                                    return { data: [], error: null };
                                                },
                                            };
                                        },
                                    }),
                                };
                            },
                        }),
                    };
                }
                if (table === 'salary_advances') {
                    return {
                        select: () => ({
                            in: () => ({
                                eq: () => ({
                                    eq: () => ({
                                        in: () => ({
                                            order: () => ({
                                                range: async () => ({
                                                    data: [{ id: 'adv-1', user_id: 'u-1', amount: 100000, status: 'approved' }],
                                                    error: null,
                                                }),
                                            }),
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    };
                }
                throw new Error('unexpected table ' + table);
            },
        }) as any;

    // Case A: clean rollback restores sr-1 using NULL-safe non-finalized .or(...) filter
    await assert.rejects(
        () =>
            commitPayrollBatchChanges(makeMockSupabase(), {
                batchId: 'batch-1',
                month: 8,
                year: 2026,
                mode: 'recalculate',
                notes: null,
                updateNotes: false,
                actorId: 'admin-1',
                allowNonAtomicFallback: true,
                records: [
                    { user_id: 'u-1', existing_record_id: 'sr-1', existing_record_status: 'draft', advanceSnapshot: advSnapU1, salaryData: { net_salary: 150 } },
                    { user_id: 'u-2', existing_record_id: 'sr-2', existing_record_status: 'draft', advanceSnapshot: advSnapU2, salaryData: { net_salary: 250 } },
                ],
            }),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );
    assert.deepEqual(restoredSalaryRecords, ['sr-1']);
    assert.ok(seenOrFilters.every((f) => f === NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER));

    // Case B: sr-1 was concurrently finalized before rollback -> rollback refuses to overwrite and surfaces rollback error (409)
    updateCallCount = 0;
    restoredSalaryRecords.length = 0;
    simulateSr1ConcurrentlyFinalizedBeforeRollback = true;
    await assert.rejects(
        () =>
            commitPayrollBatchChanges(makeMockSupabase(), {
                batchId: 'batch-1',
                month: 8,
                year: 2026,
                mode: 'recalculate',
                notes: null,
                updateNotes: false,
                actorId: 'admin-1',
                allowNonAtomicFallback: true,
                records: [
                    { user_id: 'u-1', existing_record_id: 'sr-1', existing_record_status: 'draft', advanceSnapshot: advSnapU1, salaryData: { net_salary: 150 } },
                    { user_id: 'u-2', existing_record_id: 'sr-2', existing_record_status: 'draft', advanceSnapshot: advSnapU2, salaryData: { net_salary: 250 } },
                ],
            }),
        (err: unknown) =>
            err instanceof ApiError &&
            err.statusCode === 409 &&
            err.message.includes('Refused to overwrite concurrently finalized')
    );
    assert.deepEqual(restoredSalaryRecords, []);
});

test('commitPayrollBatchChanges fallback handles NULL status consistently with RPC and paginates snapshots, advances, and totals', async () => {
    // 3 employees with pageSize=2 forces multi-page reads across salary_records snapshot, salary_advances, and batch totals!
    const dbSalaryRecords: Array<Record<string, any>> = [
        { id: 'sr-1', user_id: 'u-1', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: null, net_salary: 100 },
        { id: 'sr-2', user_id: 'u-2', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: 'draft', net_salary: 200 },
        { id: 'sr-3', user_id: 'u-3', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: null, net_salary: 300 },
    ];
    const dbAdvances: Array<Record<string, any>> = [
        { id: 'adv-1', user_id: 'u-1', month: 8, year: 2026, amount: 50, status: 'approved' },
        { id: 'adv-2', user_id: 'u-2', month: 8, year: 2026, amount: 75, status: 'approved' },
        { id: 'adv-3', user_id: 'u-3', month: 8, year: 2026, amount: 25, status: 'deducted' },
    ];
    let lastBatchUpdatePayload: Record<string, any> | null = null;
    const seenFilters: string[] = [];
    let snapshotRangeCalls = 0;
    let totalsRangeCalls = 0;
    let advRangeCalls = 0;

    const mockSupabase = {
        rpc: async () => ({
            data: null,
            error: { code: 'PGRST202', message: 'Could not find the function public.commit_payroll_batch_records' },
        }),
        from: (table: string) => {
            if (table === 'payroll_batches') {
                return {
                    select: () => ({
                        eq: () => ({
                            single: async () => ({
                                data: { id: 'batch-1', month: 8, year: 2026, status: null, notes: null, total_salary: 0, total_paid: 0, total_remaining: 0, employee_count: 0, updated_at: '2026-08-01' },
                                error: null,
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        eq: () => ({
                            or: (filter: string) => {
                                seenFilters.push(`batch:${filter}`);
                                lastBatchUpdatePayload = payload;
                                return { select: async () => ({ data: [{ id: 'batch-1' }], error: null }) };
                            },
                        }),
                    }),
                };
            }
            if (table === 'salary_records') {
                return {
                    select: (cols: string) => {
                        if (cols === '*') {
                            return {
                                in: () => ({
                                    eq: () => ({
                                        eq: () => ({
                                            order: () => ({
                                                range: async (from: number, to: number) => {
                                                    snapshotRangeCalls += 1;
                                                    return { data: dbSalaryRecords.slice(from, to + 1), error: null };
                                                },
                                            }),
                                        }),
                                    }),
                                }),
                            };
                        }
                        return {
                            eq: () => ({
                                order: () => ({
                                    range: async (from: number, to: number) => {
                                        totalsRangeCalls += 1;
                                        return { data: dbSalaryRecords.slice(from, to + 1), error: null };
                                    },
                                }),
                            }),
                        };
                    },
                    update: (payload: Record<string, any>) => ({
                        eq: (_col: string, idVal: string) => ({
                            or: (filter: string) => {
                                seenFilters.push(`sr:${filter}`);
                                return {
                                    select: async () => {
                                        const row = dbSalaryRecords.find((r) => r.id === idVal);
                                        if (!row) return { data: [], error: null };
                                        // Emulate PostgREST `status.is.null,status.not.in.(paid,approved,locked)`
                                        const matchesOr = row.status === null || !['paid', 'approved', 'locked'].includes(row.status);
                                        if (!matchesOr) return { data: [], error: null };
                                        Object.assign(row, payload);
                                        return { data: [{ id: row.id }], error: null };
                                    },
                                };
                            },
                        }),
                    }),
                };
            }
            if (table === 'salary_advances') {
                return {
                    select: () => ({
                        in: () => ({
                            eq: () => ({
                                eq: () => ({
                                    in: () => ({
                                        order: () => ({
                                            range: async (from: number, to: number) => {
                                                advRangeCalls += 1;
                                                return { data: dbAdvances.slice(from, to + 1), error: null };
                                            },
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        in: (_col: string, ids: string[]) => ({
                            eq: (_stCol: string, stVal: string) => ({
                                select: async () => {
                                    const updated: any[] = [];
                                    for (const adv of dbAdvances) {
                                        if (ids.includes(adv.id) && adv.status === stVal) {
                                            Object.assign(adv, payload);
                                            updated.push({ id: adv.id, amount: adv.amount });
                                        }
                                    }
                                    return { data: updated, error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            throw new Error('unexpected table ' + table);
        },
    } as any;

    const result = await commitPayrollBatchChanges(mockSupabase, {
        batchId: 'batch-1',
        month: 8,
        year: 2026,
        mode: 'generate',
        notes: null,
        updateNotes: false,
        actorId: 'admin-1',
        pageSize: 2,
        allowNonAtomicFallback: true,
        records: [
            {
                user_id: 'u-1',
                existing_record_id: 'sr-1',
                existing_record_status: null,
                advanceSnapshot: buildEmployeeAdvanceSnapshot([{ id: 'adv-1', amount: 50, status: 'approved' }]),
                salaryData: { net_salary: 1000, status: 'draft' },
            },
            {
                user_id: 'u-2',
                existing_record_id: 'sr-2',
                existing_record_status: 'draft',
                advanceSnapshot: buildEmployeeAdvanceSnapshot([{ id: 'adv-2', amount: 75, status: 'approved' }]),
                salaryData: { net_salary: 2000, status: 'draft' },
            },
            {
                user_id: 'u-3',
                existing_record_id: 'sr-3',
                existing_record_status: null,
                advanceSnapshot: buildEmployeeAdvanceSnapshot([{ id: 'adv-3', amount: 25, status: 'deducted' }]),
                salaryData: { net_salary: 3000, status: 'draft' },
            },
        ],
    });

    assert.equal(result.usedRpc, false);
    assert.equal(snapshotRangeCalls, 2); // 3 rows with pageSize=2 -> 2 pages
    assert.equal(totalsRangeCalls, 2);   // 3 rows with pageSize=2 -> 2 pages
    assert.equal(advRangeCalls, 4);      // 2 pages before deduction + 2 pages after deduction
    assert.ok(seenFilters.includes(`sr:${NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER}`));
    assert.ok(seenFilters.includes(`batch:${NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER}`));
    assert.equal((lastBatchUpdatePayload as any)?.total_salary, 6000);
    assert.equal((lastBatchUpdatePayload as any)?.employee_count, 3);
    assert.equal(dbAdvances.every((a) => a.status === 'deducted'), true);
});

test('sumManualAdjustmentDetails and withPayrollAdvanceSyncLock preserve manual details and serialize concurrent operations', async () => {
    assert.equal(sumManualAdjustmentDetails(null), 0);
    assert.equal(
        sumManualAdjustmentDetails({
            byDay: [{ amount: 50000, count: 3 }, { amount: 20000 }],
            other: [{ amount: 150000, count: 2 }, { amount: 100000, count: 0 }],
        }),
        50000 * 3 + 20000 * 1 + 150000 * 2 + 100000 * 0
    );

    assert.equal(isMissingRelationError({ code: '42P01', message: 'relation "salary_advances" does not exist' }), true);
    assert.equal(isMissingRelationError({ code: '42703', message: 'column salary_advances.foo does not exist' }), false);

    const events: string[] = [];
    const p1 = withPayrollAdvanceSyncLock(async () => {
        events.push('commit-start');
        await new Promise((r) => setTimeout(r, 25));
        events.push('commit-end');
    });
    const p2 = withPayrollAdvanceSyncLock(async () => {
        events.push('approve-start');
        throw new Error('simulated failure');
    }).catch(() => {
        events.push('approve-caught');
    });
    const p3 = withPayrollAdvanceSyncLock(async () => {
        events.push('next-start');
        events.push('next-end');
    });
    await Promise.all([p1, p2, p3]);
    assert.ok(events.includes('approve-caught'));
    const lockOrder = events.filter((e) => e !== 'approve-caught');
    assert.deepEqual(lockOrder, ['commit-start', 'commit-end', 'approve-start', 'next-start', 'next-end']);
});

test('commitPayrollBatchChanges fallback rollback rolls back salary_records FIRST and refuses to re-approve advances for concurrently finalized records', async () => {
    // Scenario: u-1 (adv-1) and u-2 (adv-2) both update salary_records and mark advances deducted.
    // Then batch update fails (0 rows -> 409) while sr-1 was concurrently finalized to 'paid' (sr-2 stays 'draft').
    // Rollback MUST:
    //   1) attempt salary_records restore BEFORE touching salary_advances
    //   2) refuse to overwrite sr-1 AND refuse to re-approve adv-1 (stays 'deducted', preventing duplicate deduction!)
    //   3) cleanly restore sr-2 AND revert adv-2 back to 'approved'
    const opOrder: string[] = [];
    const dbRecords: Array<Record<string, any>> = [
        { id: 'sr-1', user_id: 'u-1', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: 'draft', net_salary: 100 },
        { id: 'sr-2', user_id: 'u-2', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: 'draft', net_salary: 200 },
    ];
    const dbAdvances: Array<Record<string, any>> = [
        { id: 'adv-1', user_id: 'u-1', month: 8, year: 2026, amount: 50, status: 'approved' },
        { id: 'adv-2', user_id: 'u-2', month: 8, year: 2026, amount: 60, status: 'approved' },
    ];
    let advancesDeductedOnce = false;

    const mockSupabase = {
        rpc: async () => ({
            data: null,
            error: { code: 'PGRST202', message: 'Could not find the function public.commit_payroll_batch_records' },
        }),
        from: (table: string) => {
            if (table === 'payroll_batches') {
                return {
                    select: () => ({
                        eq: () => ({
                            single: async () => ({
                                data: { id: 'batch-1', month: 8, year: 2026, status: 'pending', notes: null, total_salary: 300, total_paid: 0, total_remaining: 300, employee_count: 2, updated_at: '2026-08-01' },
                                error: null,
                            }),
                            maybeSingle: async () => ({ data: { status: 'pending' }, error: null }),
                        }),
                    }),
                    update: () => ({
                        eq: () => ({
                            or: () => ({
                                select: async () => {
                                    // Simulate concurrent finalization of BOTH sr-1 and batch-1 right before batch update!
                                    dbRecords[0].status = 'paid';
                                    return { data: [], error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            if (table === 'salary_records') {
                return {
                    select: (cols: string) => {
                        if (cols === '*') {
                            return {
                                in: () => ({
                                    eq: () => ({
                                        order: () => ({
                                            range: async () => ({
                                                data: dbRecords.map((r) => ({ ...r })),
                                                error: null,
                                            }),
                                        }),
                                    }),
                                }),
                            };
                        }
                        if (cols === 'user_id, status') {
                            return {
                                in: (_c: string, uids: string[]) => ({
                                    eq: () => ({
                                        order: () => ({
                                            range: async () => ({
                                                data: dbRecords
                                                    .filter((r) => uids.includes(r.user_id))
                                                    .map((r) => ({ user_id: r.user_id, status: r.status })),
                                                error: null,
                                            }),
                                        }),
                                    }),
                                }),
                            };
                        }
                        return {
                            eq: () => ({
                                order: () => ({
                                    range: async () => ({ data: dbRecords.map((r) => ({ ...r })), error: null }),
                                }),
                            }),
                        };
                    },
                    update: (payload: Record<string, any>) => ({
                        eq: (col: string, val: string) => {
                            if (col === 'id') {
                                return {
                                    or: () => ({
                                        select: async () => {
                                            opOrder.push(`rollback-sr:${val}`);
                                            const row = dbRecords.find((r) => r.id === val);
                                            if (!row || ['paid', 'approved', 'locked'].includes(row.status)) {
                                                return { data: [], error: null };
                                            }
                                            Object.assign(row, payload);
                                            return { data: [{ id: row.id }], error: null };
                                        },
                                    }),
                                };
                            }
                            return {
                                eq: () => ({
                                    or: () => ({
                                        select: async () => {
                                            const row = dbRecords.find((r) => r.user_id === val);
                                            if (!row || ['paid', 'approved', 'locked'].includes(row.status)) {
                                                return { data: [], error: null };
                                            }
                                            Object.assign(row, payload);
                                            return { data: [{ id: row.id }], error: null };
                                        },
                                    }),
                                }),
                            };
                        },
                    }),
                };
            }
            if (table === 'salary_advances') {
                return {
                    select: () => ({
                        in: () => ({
                            eq: () => ({
                                eq: () => ({
                                    in: () => ({
                                        order: () => ({
                                            range: async () => ({
                                                data: dbAdvances.map((a) => ({ ...a })),
                                                error: null,
                                            }),
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        in: (_c: string, ids: string[]) => ({
                            eq: (_stCol: string, expectedStatus: string) => ({
                                select: async () => {
                                    if (payload.status === 'approved') {
                                        opOrder.push(`rollback-adv:${ids.join(',')}`);
                                    } else {
                                        advancesDeductedOnce = true;
                                    }
                                    const matched: any[] = [];
                                    for (const adv of dbAdvances) {
                                        if (ids.includes(adv.id) && adv.status === expectedStatus) {
                                            Object.assign(adv, payload);
                                            matched.push({ id: adv.id, amount: adv.amount });
                                        }
                                    }
                                    return { data: matched, error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            throw new Error('unexpected table ' + table);
        },
    } as any;

    await assert.rejects(
        () =>
            commitPayrollBatchChanges(mockSupabase, {
                batchId: 'batch-1',
                month: 8,
                year: 2026,
                mode: 'recalculate',
                notes: null,
                updateNotes: false,
                actorId: 'admin-1',
                allowNonAtomicFallback: true,
                records: [
                    {
                        user_id: 'u-1',
                        existing_record_id: 'sr-1',
                        existing_record_status: 'draft',
                        advanceSnapshot: buildEmployeeAdvanceSnapshot([{ id: 'adv-1', amount: 50, status: 'approved' }]),
                        salaryData: { net_salary: 150 },
                    },
                    {
                        user_id: 'u-2',
                        existing_record_id: 'sr-2',
                        existing_record_status: 'draft',
                        advanceSnapshot: buildEmployeeAdvanceSnapshot([{ id: 'adv-2', amount: 60, status: 'approved' }]),
                        salaryData: { net_salary: 260 },
                    },
                ],
            }),
        (err: unknown) =>
            err instanceof ApiError &&
            err.statusCode === 409 &&
            err.message.includes('Refused to overwrite concurrently finalized') &&
            err.message.includes('Refused to re-approve 1 deducted advance(s)')
    );

    assert.equal(advancesDeductedOnce, true);
    // salary_records rollback MUST happen BEFORE salary_advances rollback!
    const advRollbackIdx = opOrder.findIndex((x) => x.startsWith('rollback-adv:'));
    assert.ok(advRollbackIdx > 0);
    assert.ok(opOrder.slice(0, advRollbackIdx).every((x) => x.startsWith('rollback-sr:')));
    // sr-1 stayed finalized ('paid') AND adv-1 stayed 'deducted' (NO duplicate deduction possible!)
    assert.equal(dbRecords[0].status, 'paid');
    assert.equal(dbAdvances[0].status, 'deducted');
    // sr-2 cleanly restored to 200 AND adv-2 cleanly reverted to 'approved'
    assert.equal(dbRecords[1].net_salary, 200);
    assert.equal(dbAdvances[1].status, 'approved');
});

test('commitSingleSalaryRecordWithAdvances enforces trigger error fail-closed, mutex serialization, and finalized-safe rollback', async () => {
    const snap = buildEmployeeAdvanceSnapshot([{ id: 'adv-1', amount: 100000, status: 'approved' }]);

    // 1) Missing/disabled sync trigger error (55000) fails closed with 500 without falling back to JS
    let fromCalled = false;
    await assert.rejects(
        () =>
            commitSingleSalaryRecordWithAdvances(
                {
                    rpc: async () => ({ data: null, error: { code: '55000', message: 'SALARY_ADVANCE_SYNC_TRIGGER_MISSING' } }),
                    from: () => {
                        fromCalled = true;
                        throw new Error('must not fall back when sync trigger is missing');
                    },
                } as any,
                {
                    userId: 'u-1',
                    month: 8,
                    year: 2026,
                    actorId: 'admin-1',
                    existingRecordId: 'sr-1',
                    existingRecordStatus: 'draft',
                    salaryData: { net_salary: 500000, status: 'draft' },
                    advanceSnapshot: snap,
                }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 500 && err.message.includes('trg_salary_advances_payroll_sync')
    );
    assert.equal(fromCalled, false);

    // 2) Fallback: if post-deduction race triggers rollback while sr-1 was concurrently finalized to 'paid',
    // rollback MUST NOT overwrite sr-1 AND MUST NOT re-approve adv-1!
    const dbRec: Record<string, any> = { id: 'sr-1', user_id: 'u-1', month: 8, year: 2026, status: 'draft', net_salary: 400000 };
    const dbAdvs: Array<Record<string, any>> = [{ id: 'adv-1', user_id: 'u-1', month: 8, year: 2026, amount: 100000, status: 'approved' }];
    let advReadCount = 0;

    const mockFallback = {
        rpc: async () => ({
            data: null,
            error: { code: 'PGRST202', message: 'Could not find the function public.commit_single_salary_record_with_advances' },
        }),
        from: (table: string) => {
            if (table === 'payroll_batches') {
                return {
                    select: () => ({
                        eq: () => ({
                            eq: () => ({
                                maybeSingle: async () => ({ data: { id: 'batch-1', status: 'pending' }, error: null }),
                            }),
                            maybeSingle: async () => ({ data: { status: 'pending' }, error: null }),
                        }),
                    }),
                };
            }
            if (table === 'salary_records') {
                return {
                    select: () => ({
                        eq: () => ({
                            eq: () => ({
                                eq: () => ({
                                    maybeSingle: async () => ({ data: { ...dbRec }, error: null }),
                                }),
                            }),
                            maybeSingle: async () => ({ data: { status: dbRec.status }, error: null }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        eq: () => ({
                            or: () => ({
                                select: async () => {
                                    if (['paid', 'approved', 'locked'].includes(dbRec.status)) {
                                        return { data: [], error: null };
                                    }
                                    Object.assign(dbRec, payload);
                                    return { data: [{ id: dbRec.id }], error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            if (table === 'salary_advances') {
                return {
                    select: () => ({
                        eq: () => ({
                            eq: () => ({
                                eq: () => ({
                                    in: () => ({
                                        order: () => ({
                                            range: async () => {
                                                advReadCount += 1;
                                                if (advReadCount === 2) {
                                                    // Post-deduction read: concurrent external approved advance + sr-1 finalized!
                                                    dbRec.status = 'paid';
                                                    return {
                                                        data: [
                                                            ...dbAdvs,
                                                            { id: 'adv-ext', user_id: 'u-1', month: 8, year: 2026, amount: 50000, status: 'approved' },
                                                        ],
                                                        error: null,
                                                    };
                                                }
                                                return { data: dbAdvs.map((a) => ({ ...a })), error: null };
                                            },
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        in: (_c: string, ids: string[]) => ({
                            eq: (_s: string, st: string) => ({
                                select: async () => {
                                    const out: any[] = [];
                                    for (const a of dbAdvs) {
                                        if (ids.includes(a.id) && a.status === st) {
                                            Object.assign(a, payload);
                                            out.push({ id: a.id });
                                        }
                                    }
                                    return { data: out, error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            throw new Error('unexpected table ' + table);
        },
    } as any;

    await assert.rejects(
        () =>
            commitSingleSalaryRecordWithAdvances(mockFallback, {
                userId: 'u-1',
                month: 8,
                year: 2026,
                actorId: 'admin-1',
                existingRecordId: 'sr-1',
                existingRecordStatus: 'draft',
                salaryData: { net_salary: 500000, status: 'draft' },
                advanceSnapshot: snap,
                allowNonAtomicFallback: true,
            }),
        (err: unknown) =>
            err instanceof ApiError &&
            err.statusCode === 409 &&
            err.message.includes('Refused to re-approve 1 deducted advance(s)')
    );
    assert.equal(dbRec.status, 'paid');
    assert.equal(dbAdvs[0].status, 'deducted');
});

test('validateSalaryRecordSnapshotMatchesLive and RPC commits enforce optimistic conflict checks and mutex serialization', async () => {
    assert.equal(stableJsonEqual({ b: 1, a: 2 }, { a: 2, b: 1 }), true);
    assert.equal(stableJsonEqual({ a: 1 }, { a: 2 }), false);

    // Concurrent updated_at change -> 409
    assert.throws(
        () =>
            validateSalaryRecordSnapshotMatchesLive(
                'u-1',
                { expectedUpdatedAt: '2026-08-01T10:00:00.000Z' },
                { updated_at: '2026-08-01T10:05:00.000Z' }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // Concurrent manual bonus_details edit -> 409
    assert.throws(
        () =>
            validateSalaryRecordSnapshotMatchesLive(
                'u-1',
                { expectedBonusDetails: { other: [{ amount: 50000, count: 1 }] } },
                { bonus_details: { other: [{ amount: 90000, count: 1 }] } }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // Unexpected concurrent insert when Phase 1 saw no record -> 409
    assert.throws(
        () =>
            validateSalaryRecordSnapshotMatchesLive(
                'u-1',
                { expectNewRecord: true },
                { id: 'sr-new', status: 'draft' }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // RPC SALARY_RECORD_CONCURRENTLY_MODIFIED maps cleanly to 409 without fallback
    const emptySnap = buildEmployeeAdvanceSnapshot([]);
    await assert.rejects(
        () =>
            commitPayrollBatchChanges(
                { rpc: async () => ({ data: null, error: { code: '40001', message: 'SALARY_RECORD_CONCURRENTLY_MODIFIED' } }) } as any,
                {
                    batchId: 'batch-1',
                    month: 8,
                    year: 2026,
                    mode: 'recalculate',
                    notes: null,
                    updateNotes: false,
                    actorId: 'admin-1',
                    records: [{ user_id: 'u-1', advanceSnapshot: emptySnap, salaryData: { net_salary: 100 } }],
                }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // RPC commits participate in withPayrollAdvanceSyncLock (do not bypass shared mutex)
    const seq: string[] = [];
    const holder = withPayrollAdvanceSyncLock(async () => {
        seq.push('manual-edit-start');
        await new Promise((r) => setTimeout(r, 25));
        seq.push('manual-edit-end');
    });
    const rpcCall = commitSingleSalaryRecordWithAdvances(
        {
            rpc: async () => {
                seq.push('rpc-commit-executed');
                return { data: { salary_record_id: 'sr-1' }, error: null };
            },
        } as any,
        {
            userId: 'u-1',
            month: 8,
            year: 2026,
            actorId: 'admin-1',
            salaryData: { net_salary: 100 },
            advanceSnapshot: emptySnap,
        }
    );
    await Promise.all([holder, rpcCall]);
    assert.deepEqual(seq, ['manual-edit-start', 'manual-edit-end', 'rpc-commit-executed']);
});

test('commitPayrollBatchChanges fallback rollback refuses to mutate salary_records or re-approve advances when parent payroll_batch was finalized by another process', async () => {
    let liveBatchStatus = 'pending';
    let srRollbackAttempted = false;
    let advRollbackAttempted = false;
    const dbRec = { id: 'sr-1', user_id: 'u-1', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: 'draft', net_salary: 100 };
    const dbAdv = { id: 'adv-1', user_id: 'u-1', month: 8, year: 2026, amount: 50, status: 'approved' };

    const mockSupabase = {
        rpc: async () => ({
            data: null,
            error: { code: 'PGRST202', message: 'Could not find the function public.commit_payroll_batch_records' },
        }),
        from: (table: string) => {
            if (table === 'payroll_batches') {
                return {
                    select: () => ({
                        eq: () => ({
                            single: async () => ({
                                data: { id: 'batch-1', month: 8, year: 2026, status: liveBatchStatus, notes: null, total_salary: 100, total_paid: 0, total_remaining: 100, employee_count: 1, updated_at: '2026-08-01' },
                                error: null,
                            }),
                            maybeSingle: async () => ({ data: { status: liveBatchStatus }, error: null }),
                        }),
                    }),
                    update: () => ({
                        eq: () => ({
                            or: () => ({
                                select: async () => {
                                    // Another process finalized parent payroll_batch to 'locked' while sr-1 is still 'draft'!
                                    liveBatchStatus = 'locked';
                                    return { data: [], error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            if (table === 'salary_records') {
                return {
                    select: (cols: string) => {
                        if (cols === '*') {
                            return {
                                in: () => ({
                                    eq: () => ({
                                        order: () => ({
                                            range: async () => ({ data: [{ ...dbRec }], error: null }),
                                        }),
                                    }),
                                }),
                            };
                        }
                        return {
                            eq: () => ({
                                order: () => ({
                                    range: async () => ({ data: [{ ...dbRec }], error: null }),
                                }),
                            }),
                        };
                    },
                    update: (payload: Record<string, any>) => ({
                        eq: (col: string) => {
                            if (col === 'id') {
                                return {
                                    or: () => ({
                                        select: async () => {
                                            srRollbackAttempted = true;
                                            return { data: [{ id: dbRec.id }], error: null };
                                        },
                                    }),
                                };
                            }
                            return {
                                eq: () => ({
                                    or: () => ({
                                        select: async () => {
                                            Object.assign(dbRec, payload);
                                            return { data: [{ id: dbRec.id }], error: null };
                                        },
                                    }),
                                }),
                            };
                        },
                    }),
                };
            }
            if (table === 'salary_advances') {
                return {
                    select: () => ({
                        in: () => ({
                            eq: () => ({
                                eq: () => ({
                                    in: () => ({
                                        order: () => ({
                                            range: async () => ({ data: [{ ...dbAdv }], error: null }),
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        in: () => ({
                            eq: () => ({
                                select: async () => {
                                    if (payload.status === 'approved') {
                                        advRollbackAttempted = true;
                                    } else {
                                        Object.assign(dbAdv, payload);
                                    }
                                    return { data: [{ id: dbAdv.id, amount: dbAdv.amount }], error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            throw new Error('unexpected table ' + table);
        },
    } as any;

    await assert.rejects(
        () =>
            commitPayrollBatchChanges(mockSupabase, {
                batchId: 'batch-1',
                month: 8,
                year: 2026,
                mode: 'recalculate',
                notes: null,
                updateNotes: false,
                actorId: 'admin-1',
                allowNonAtomicFallback: true,
                records: [
                    {
                        user_id: 'u-1',
                        existing_record_id: 'sr-1',
                        existing_record_status: 'draft',
                        advanceSnapshot: buildEmployeeAdvanceSnapshot([{ id: 'adv-1', amount: 50, status: 'approved' }]),
                        salaryData: { net_salary: 150 },
                    },
                ],
            }),
        (err: unknown) =>
            err instanceof ApiError &&
            err.statusCode === 409 &&
            err.message.includes('parent payroll_batch(batch-1) was concurrently finalized ("locked")')
    );

    // Neither salary_records nor salary_advances may be rolled back under a finalized parent batch!
    assert.equal(srRollbackAttempted, false);
    assert.equal(advRollbackAttempted, false);
    assert.equal(dbAdv.status, 'deducted');
});

test('commitSingleSalaryRecordWithAdvances fallback recalculates and updates parent payroll_batch totals across pages', async () => {
    const dbRecs: Array<Record<string, any>> = [
        { id: 'sr-1', user_id: 'u-1', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: 'draft', net_salary: 400000, updated_at: '2026-08-01T00:00:00Z' },
        { id: 'sr-2', user_id: 'u-2', payroll_batch_id: 'batch-1', month: 8, year: 2026, status: 'paid', net_salary: 300000, updated_at: '2026-08-01T00:00:00Z' },
    ];
    const dbAdv = { id: 'adv-1', user_id: 'u-1', month: 8, year: 2026, amount: 100000, status: 'approved' };
    let updatedBatchTotals: Record<string, any> | null = null;
    let totalsPagesRead = 0;

    const mockSupabase = {
        rpc: async () => ({
            data: null,
            error: { code: 'PGRST202', message: 'Could not find the function public.commit_single_salary_record_with_advances' },
        }),
        from: (table: string) => {
            if (table === 'payroll_batches') {
                return {
                    select: () => ({
                        eq: () => ({
                            eq: () => ({
                                maybeSingle: async () => ({
                                    data: { id: 'batch-1', month: 8, year: 2026, status: 'pending', total_salary: 700000, total_paid: 300000, total_remaining: 400000, employee_count: 2, updated_at: '2026-08-01T00:00:00Z' },
                                    error: null,
                                }),
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        eq: () => ({
                            or: () => ({
                                select: async () => {
                                    updatedBatchTotals = payload;
                                    return { data: [{ id: 'batch-1' }], error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            if (table === 'salary_records') {
                return {
                    select: (cols: string) => {
                        if (cols === '*') {
                            return {
                                eq: () => ({
                                    eq: () => ({
                                        eq: () => ({
                                            maybeSingle: async () => ({ data: { ...dbRecs[0] }, error: null }),
                                        }),
                                    }),
                                }),
                            };
                        }
                        return {
                            eq: () => ({
                                order: () => ({
                                    range: async (from: number, to: number) => {
                                        totalsPagesRead += 1;
                                        return { data: dbRecs.slice(from, to + 1), error: null };
                                    },
                                }),
                            }),
                        };
                    },
                    update: (payload: Record<string, any>) => ({
                        eq: () => ({
                            or: () => ({
                                eq: (_uCol: string, expectedUpdatedAt: string) => ({
                                    select: async () => {
                                        if (dbRecs[0].updated_at !== expectedUpdatedAt) return { data: [], error: null };
                                        Object.assign(dbRecs[0], payload);
                                        return { data: [{ id: 'sr-1' }], error: null };
                                    },
                                }),
                            }),
                        }),
                    }),
                };
            }
            if (table === 'salary_advances') {
                return {
                    select: () => ({
                        eq: () => ({
                            eq: () => ({
                                eq: () => ({
                                    in: () => ({
                                        order: () => ({
                                            range: async (from: number, to: number) => ({
                                                data: [{ ...dbAdv }].slice(from, to + 1),
                                                error: null,
                                            }),
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        in: () => ({
                            eq: () => ({
                                select: async () => {
                                    Object.assign(dbAdv, payload);
                                    return { data: [{ id: dbAdv.id }], error: null };
                                },
                            }),
                        }),
                    }),
                };
            }
            throw new Error('unexpected table ' + table);
        },
    } as any;

    const res = await commitSingleSalaryRecordWithAdvances(mockSupabase, {
        userId: 'u-1',
        month: 8,
        year: 2026,
        actorId: 'admin-1',
        existingRecordId: 'sr-1',
        existingRecordStatus: 'draft',
        existingRecordUpdatedAt: '2026-08-01T00:00:00Z',
        salaryData: { net_salary: 500000, status: 'draft' },
        advanceSnapshot: buildEmployeeAdvanceSnapshot([{ id: 'adv-1', amount: 100000, status: 'approved' }]),
        pageSize: 1,
        allowNonAtomicFallback: true,
    });

    assert.equal(res.usedRpc, false);
    assert.equal(res.salaryRecordId, 'sr-1');
    assert.equal(totalsPagesRead, 3); // 2 rows with pageSize=1 -> pages [0..0], [1..1], [2..2] empty
    assert.equal((updatedBatchTotals as any)?.total_salary, 800000);
    assert.equal((updatedBatchTotals as any)?.total_paid, 300000);
    assert.equal((updatedBatchTotals as any)?.total_remaining, 500000);
    assert.equal((updatedBatchTotals as any)?.employee_count, 2);
});

test('normalizeTimestampMicros preserves microsecond precision and validateSalaryRecordSnapshotMatchesLive rejects deleted or replaced expected records', () => {
    // Same millisecond, 1 microsecond apart -> MUST NOT compare equal!
    const t1 = normalizeTimestampMicros('2026-08-01T10:00:00.123456Z');
    const t2 = normalizeTimestampMicros('2026-08-01T10:00:00.123457Z');
    assert.notEqual(t1, t2);

    // Equivalent instant across different timezone offsets and space separator -> MUST compare equal!
    const tUtc = normalizeTimestampMicros('2026-08-01 10:00:00.123456+00:00');
    const tVn = normalizeTimestampMicros('2026-08-01T17:00:00.123456+07:00');
    assert.equal(tUtc, t1);
    assert.equal(tVn, t1);

    // 1-microsecond difference in updated_at -> throws 409 Conflict
    assert.throws(
        () =>
            validateSalaryRecordSnapshotMatchesLive(
                'u-1',
                { expectedRecordId: 'sr-1', expectedUpdatedAt: '2026-08-01T10:00:00.123456Z' },
                { id: 'sr-1', updated_at: '2026-08-01T10:00:00.123457Z' }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409
    );

    // Concurrently deleted expected record -> throws 409 Conflict instead of silently inserting
    assert.throws(
        () =>
            validateSalaryRecordSnapshotMatchesLive(
                'u-1',
                { expectNewRecord: false, expectedRecordId: 'sr-1' },
                null
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409 && err.message.includes('bị xóa đồng thời')
    );

    // Concurrently replaced record identity (sr-1 deleted, sr-2 inserted) -> throws 409 Conflict
    assert.throws(
        () =>
            validateSalaryRecordSnapshotMatchesLive(
                'u-1',
                { expectNewRecord: false, expectedRecordId: 'sr-1' },
                { id: 'sr-2', updated_at: '2026-08-01T10:00:00.123456Z' }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 409 && err.message.includes('mã phiếu lương đã thay đổi')
    );
});

test('commitPayrollBatchChanges, commitSingleSalaryRecordWithAdvances, and pushKpiToSalaryRecordsAtomic fail closed with 503 by default when migration 20260808 RPCs are unavailable', async () => {
    const emptySnap = buildEmployeeAdvanceSnapshot([]);
    let fromCalled = false;
    const makeMissingRpcDb = () =>
        ({
            rpc: async () => ({
                data: null,
                error: { code: 'PGRST202', message: 'Could not find the function' },
            }),
            from: () => {
                fromCalled = true;
                throw new Error('must fail closed before issuing non-atomic PostgREST writes');
            },
        }) as any;

    await assert.rejects(
        () =>
            commitPayrollBatchChanges(makeMissingRpcDb(), {
                batchId: null,
                month: 8,
                year: 2026,
                mode: 'generate',
                notes: null,
                updateNotes: false,
                actorId: 'admin-1',
                records: [{ user_id: 'u-1', advanceSnapshot: emptySnap, salaryData: { net_salary: 100 } }],
            }),
        (err: unknown) => err instanceof ApiError && err.statusCode === 503
    );

    await assert.rejects(
        () =>
            commitSingleSalaryRecordWithAdvances(makeMissingRpcDb(), {
                userId: 'u-1',
                month: 8,
                year: 2026,
                actorId: 'admin-1',
                salaryData: { net_salary: 100 },
                advanceSnapshot: emptySnap,
            }),
        (err: unknown) => err instanceof ApiError && err.statusCode === 503
    );

    await assert.rejects(
        () =>
            pushKpiToSalaryRecordsAtomic(makeMissingRpcDb(), {
                month: 8,
                year: 2026,
                updates: [
                    {
                        kpi_monthly_id: 'km-1',
                        user_id: 'u-1',
                        policy_id: 'pol-1',
                        assignment_type: 'primary',
                        total_score: 95,
                        rank: 'A',
                        kpi_bonus_amount: 500000,
                        kpi_penalty_amount: 0,
                        kpi_commission_factor: 0,
                    },
                ],
            }),
        (err: unknown) => err instanceof ApiError && err.statusCode === 503
    );
    assert.equal(fromCalled, false);

    // Atomic generate with batchId=null creates batch inside the RPC transaction and returns the new batchId
    let seenBatchIdArg: unknown = 'not-called';
    const createdViaRpc = await commitPayrollBatchChanges(
        {
            rpc: async (_fn: string, args: any) => {
                seenBatchIdArg = args.p_batch_id;
                return { data: { batch: { id: 'batch-new-1', month: 8, year: 2026, status: 'pending' } }, error: null };
            },
        } as any,
        {
            batchId: null,
            month: 8,
            year: 2026,
            mode: 'generate',
            notes: null,
            updateNotes: false,
            actorId: 'admin-1',
            records: [{ user_id: 'u-1', advanceSnapshot: emptySnap, salaryData: { net_salary: 100 } }],
        }
    );
    assert.equal(seenBatchIdArg, null);
    assert.equal(createdViaRpc.usedRpc, true);
    assert.equal(createdViaRpc.batchId, 'batch-new-1');

    // pushKpiToSalaryRecordsAtomic maps finalized & KPI source/assignment conflicts to 409 and returns updatedCount on success
    for (const [code, message] of [
        ['P0001', 'SALARY_RECORD_FINALIZED'],
        ['40001', 'KPI_SOURCE_NOT_LOCKED'],
        ['40001', 'KPI_SOURCE_CONCURRENTLY_MODIFIED'],
        ['40001', 'KPI_ASSIGNMENT_CONCURRENTLY_MODIFIED'],
    ] as const) {
        await assert.rejects(
            () =>
                pushKpiToSalaryRecordsAtomic(
                    { rpc: async () => ({ data: null, error: { code, message } }) } as any,
                    {
                        month: 8,
                        year: 2026,
                        updates: [
                            {
                                kpi_monthly_id: 'km-1',
                                user_id: 'u-1',
                                policy_id: 'pol-1',
                                expected_kpi_updated_at: '2026-08-01T10:00:00.123456Z',
                                assignment_id: 'asgn-1',
                                expected_assignment_updated_at: '2026-08-01T09:00:00.000000Z',
                                assignment_type: 'primary',
                                total_score: 95,
                                rank: 'A',
                                kpi_bonus_amount: 500000,
                                kpi_penalty_amount: 0,
                                kpi_commission_factor: 0,
                            },
                        ],
                    }
                ),
            (err: unknown) => err instanceof ApiError && err.statusCode === 409
        );
    }

    // pushKpiToSalaryRecordsAtomic fails closed with 500 if KPI assignment sync trigger is missing/disabled/replica-only
    await assert.rejects(
        () =>
            pushKpiToSalaryRecordsAtomic(
                { rpc: async () => ({ data: null, error: { code: '55000', message: 'KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING' } }) } as any,
                {
                    month: 8,
                    year: 2026,
                    updates: [
                        {
                            kpi_monthly_id: 'km-1',
                            user_id: 'u-1',
                            policy_id: 'pol-1',
                            assignment_type: 'primary',
                            total_score: 95,
                            rank: 'A',
                            kpi_bonus_amount: 500000,
                            kpi_penalty_amount: 0,
                            kpi_commission_factor: 0,
                        },
                    ],
                }
            ),
        (err: unknown) => err instanceof ApiError && err.statusCode === 500 && err.message.includes('trg_kpi_assignments_payroll_sync')
    );

    const kpiOk = await pushKpiToSalaryRecordsAtomic(
        { rpc: async () => ({ data: { updated_count: 3 }, error: null }) } as any,
        {
            month: 8,
            year: 2026,
            updates: [
                {
                    kpi_monthly_id: 'km-2',
                    user_id: 'u-1',
                    policy_id: 'pol-2',
                    expected_kpi_updated_at: '2026-08-01T10:00:00.123456Z',
                    assignment_id: 'asgn-2',
                    expected_assignment_updated_at: '2026-08-01T09:00:00.000000Z',
                    assignment_type: 'secondary',
                    policy_code: 'SEC',
                    total_score: 88,
                    rank: 'B',
                    kpi_bonus_amount: 100000,
                    kpi_penalty_amount: 0,
                    kpi_commission_factor: 0,
                },
            ],
        }
    );
    assert.equal(kpiOk.updatedCount, 3);
});

test('opt-in fallback rollback enforces updated_at CAS and refuses to overwrite a concurrent draft edit', async () => {
    const dbRec1: Record<string, any> = {
        id: 'sr-1',
        user_id: 'u-1',
        payroll_batch_id: 'batch-1',
        month: 8,
        year: 2026,
        status: 'draft',
        net_salary: 100,
        updated_at: '2026-08-01T10:00:00.000001Z',
    };
    const dbRec2: Record<string, any> = {
        id: 'sr-2',
        user_id: 'u-2',
        payroll_batch_id: 'batch-1',
        month: 8,
        year: 2026,
        status: 'draft',
        net_salary: 200,
        updated_at: '2026-08-01T10:00:00.000001Z',
    };

    const mockDb = {
        rpc: async () => ({
            data: null,
            error: { code: 'PGRST202', message: 'Could not find the function public.commit_payroll_batch_records' },
        }),
        from: (table: string) => {
            if (table === 'payroll_batches') {
                return {
                    select: () => ({
                        eq: () => ({
                            single: async () => ({
                                data: { id: 'batch-1', month: 8, year: 2026, status: 'pending', notes: null, total_salary: 300, total_paid: 0, total_remaining: 300, employee_count: 2, updated_at: '2026-08-01T10:00:00Z' },
                                error: null,
                            }),
                            maybeSingle: async () => ({ data: { status: 'pending' }, error: null }),
                        }),
                    }),
                };
            }
            if (table === 'salary_records') {
                return {
                    select: () => ({
                        in: () => ({
                            eq: () => ({
                                order: () => ({
                                    range: async () => ({ data: [{ ...dbRec1 }, { ...dbRec2 }], error: null }),
                                }),
                            }),
                        }),
                    }),
                    update: (payload: Record<string, any>) => ({
                        eq: (col: string, val: string) => {
                            if (col === 'id') {
                                // Rollback restore for sr-1: MUST enforce .eq('updated_at', writtenTs)
                                return {
                                    or: () => ({
                                        eq: (_uCol: string, expectedWrittenTs: string) => ({
                                            select: async () => {
                                                if (dbRec1.updated_at !== expectedWrittenTs) {
                                                    // Concurrent draft edit changed updated_at -> MUST NOT overwrite!
                                                    return { data: [], error: null };
                                                }
                                                Object.assign(dbRec1, payload);
                                                return { data: [{ id: dbRec1.id }], error: null };
                                            },
                                        }),
                                    }),
                                };
                            }
                            return {
                                eq: () => ({
                                    or: () => ({
                                        eq: (_uCol: string, expectedTs: string) => ({
                                            select: async () => {
                                                if (val === 'u-1') {
                                                    if (dbRec1.updated_at !== expectedTs) return { data: [], error: null };
                                                    Object.assign(dbRec1, payload);
                                                    // Simulate ANOTHER process making a concurrent draft edit to sr-1 right after our write!
                                                    const ourWrittenTs = dbRec1.updated_at;
                                                    dbRec1.net_salary = 999999;
                                                    dbRec1.updated_at = '2026-08-01T10:00:01.654321Z';
                                                    return { data: [{ id: dbRec1.id, updated_at: ourWrittenTs }], error: null };
                                                }
                                                // u-2 fails (0 rows) -> triggers rollback of sr-1
                                                return { data: [], error: null };
                                            },
                                        }),
                                    }),
                                }),
                            };
                        },
                    }),
                };
            }
            if (table === 'salary_advances') {
                return {
                    select: () => ({
                        in: () => ({
                            eq: () => ({
                                eq: () => ({
                                    in: () => ({
                                        order: () => ({
                                            range: async () => ({ data: [], error: null }),
                                        }),
                                    }),
                                }),
                            }),
                        }),
                    }),
                };
            }
            throw new Error('unexpected table ' + table);
        },
    } as any;

    await assert.rejects(
        () =>
            commitPayrollBatchChanges(mockDb, {
                batchId: 'batch-1',
                month: 8,
                year: 2026,
                mode: 'recalculate',
                notes: null,
                updateNotes: false,
                actorId: 'admin-1',
                allowNonAtomicFallback: true,
                records: [
                    { user_id: 'u-1', existing_record_id: 'sr-1', existing_record_status: 'draft', existing_record_updated_at: '2026-08-01T10:00:00.000001Z', advanceSnapshot: buildEmployeeAdvanceSnapshot([]), salaryData: { net_salary: 150 } },
                    { user_id: 'u-2', existing_record_id: 'sr-2', existing_record_status: 'draft', existing_record_updated_at: '2026-08-01T10:00:00.000001Z', advanceSnapshot: buildEmployeeAdvanceSnapshot([]), salaryData: { net_salary: 250 } },
                ],
            }),
        (err: unknown) =>
            err instanceof ApiError &&
            err.statusCode === 409 &&
            err.message.includes('concurrently edited')
    );

    // Concurrent draft edit (999999) MUST be preserved intact — NOT overwritten by stale rollback!
    assert.equal(dbRec1.net_salary, 999999);
});

test('payroll-batches.ts and salary.ts snapshot salary_records version BEFORE reading KPI to prevent stale KPI overwrite', () => {
    const pbSrc = readFileSync(resolve(__dirname, '../src/routes/payroll-batches.ts'), 'utf8');
    const salarySrc = readFileSync(resolve(__dirname, '../src/routes/salary.ts'), 'utf8');

    // In POST /generate: salary_records snapshot must precede resolveEmployeeKpiForPayroll
    const genStart = pbSrc.indexOf("router.post('/generate'");
    const genSnap = pbSrc.indexOf(".select('id, status, updated_at, bonus_details, deduction_details')", genStart);
    const genKpi = pbSrc.indexOf('resolveEmployeeKpiForPayroll(', genStart);
    assert.ok(genSnap > genStart && genKpi > genSnap, 'POST /generate must snapshot salary_records before reading KPI');

    // In POST /:id/recalculate: salary_records snapshot must precede resolveEmployeeKpiForPayroll
    const recStart = pbSrc.indexOf("router.post('/:id/recalculate'");
    const recSnap = pbSrc.indexOf(".select('id, status, updated_at, bonus_details, deduction_details')", recStart);
    const recKpi = pbSrc.indexOf('resolveEmployeeKpiForPayroll(', recStart);
    assert.ok(recSnap > recStart && recKpi > recSnap, 'POST /:id/recalculate must snapshot salary_records before reading KPI');

    // In POST /salary/calculate: salary_records snapshot must precede resolveEmployeeKpiForPayroll
    const calcStart = salarySrc.indexOf("router.post('/calculate'");
    const calcSnap = salarySrc.indexOf(".select('id, status, updated_at, payroll_batch_id, bonus_details, deduction_details')", calcStart);
    const calcKpi = salarySrc.indexOf('resolveEmployeeKpiForPayroll(', calcStart);
    assert.ok(calcSnap > calcStart && calcKpi > calcSnap, 'POST /salary/calculate must snapshot salary_records before reading KPI');
});

test('resolveKpiCommissionFactor preserves valid 0 factor, single KPI push fails closed on assignment lookup error, and generate avoids pre-RPC batch creation', () => {
    assert.equal(resolveKpiCommissionFactor(0), 0);
    assert.equal(resolveKpiCommissionFactor('0'), 0);
    assert.equal(resolveKpiCommissionFactor(85), 85);
    assert.equal(resolveKpiCommissionFactor(null), 100);
    assert.equal(resolveKpiCommissionFactor(undefined), 100);
    assert.equal(resolveKpiCommissionFactor(''), 100);
    assert.equal(resolveKpiCommissionFactor(Number.NaN), 100);

    const kpiRouteSrc = readFileSync(resolve(__dirname, '../src/routes/kpi-monthly.ts'), 'utf8');
    const resolverSrc = readFileSync(resolve(__dirname, '../src/utils/kpiPayrollResolver.ts'), 'utf8');
    const pbSrc = readFileSync(resolve(__dirname, '../src/routes/payroll-batches.ts'), 'utf8');

    // Never coerce valid 0 commission factor to 100 via `|| 100`
    assert.doesNotMatch(kpiRouteSrc, /kpi_commission_factor\)\s*\|\|\s*100/);
    assert.doesNotMatch(resolverSrc, /kpi_commission_factor\)\s*\|\|\s*100/);

    // Single KPI push must check assignmentErr and fail closed
    assert.match(kpiRouteSrc, /const \{ data: assignment, error: assignmentErr \}/);
    assert.match(kpiRouteSrc, /if \(assignmentErr\)/);

    // POST /generate must NEVER call getOrCreatePayrollBatch anywhere in the handler (neither empty-user path nor before RPC!)
    const genStart = pbSrc.indexOf("router.post('/generate'");
    const genEnd = pbSrc.indexOf("router.patch('/:id/status'", genStart);
    const genHandlerSrc = pbSrc.slice(genStart, genEnd);
    assert.doesNotMatch(genHandlerSrc, /getOrCreatePayrollBatch\(/);

    // kpi-settings.ts must expose read-only idempotency status check, skip mutable kpi_policies lookup
    // before replay in POST /employee-assignments, pass removals + idempotencyKey into the single atomic RPC,
    // and make DELETE /employee-assignments/:id idempotent on already-deactivated assignments
    const kpiSettingsSrc = readFileSync(resolve(__dirname, '../src/routes/kpi-settings.ts'), 'utf8');
    assert.match(kpiSettingsSrc, /withPayrollAdvanceSyncLock/);
    assert.match(kpiSettingsSrc, /router\.get\('\/employee-assignments\/idempotency\/:key'/);
    assert.match(kpiSettingsSrc, /getKpiAssignmentIdempotencyStatus\(supabaseAdmin,/);
    assert.match(kpiSettingsSrc, /router\.post\('\/employee-assignments\/idempotency\/:key\/fence'/);
    assert.match(kpiSettingsSrc, /reconcileOrFenceKpiAssignmentOperationAtomic\(supabaseAdmin,/);
    const postAssignStart = kpiSettingsSrc.indexOf("router.post('/employee-assignments'");
    const postAssignEnd = kpiSettingsSrc.indexOf("router.delete('/employee-assignments/:id'", postAssignStart);
    assert.ok(postAssignStart >= 0 && postAssignEnd > postAssignStart);
    const postAssignHandlerSrc = kpiSettingsSrc.slice(postAssignStart, postAssignEnd);
    assert.match(postAssignHandlerSrc, /req\.header\('Idempotency-Key'\)/);
    assert.match(postAssignHandlerSrc, /createEmployeeKpiAssignmentsBatchAtomic\(supabaseAdmin,/);
    assert.match(postAssignHandlerSrc, /removals:\s*rawRemovals/);
    assert.match(postAssignHandlerSrc, /idempotencyKey,/);
    assert.match(postAssignHandlerSrc, /removed_ids:\s*removedIds/);
    assert.match(postAssignHandlerSrc, /replayed,/);
    assert.doesNotMatch(postAssignHandlerSrc, /\.from\('kpi_policies'\)/, 'POST /employee-assignments must NOT query mutable kpi_policies before RPC replay');
    assert.doesNotMatch(postAssignHandlerSrc, /createEmployeeKpiAssignmentAtomic\(/);
    assert.doesNotMatch(postAssignHandlerSrc, /\.from\('employee_kpi_assignments'\)/);
    assert.doesNotMatch(postAssignHandlerSrc, /\.from\('users'\)/);

    const deleteAssignStart = postAssignEnd;
    const deleteAssignEnd = kpiSettingsSrc.indexOf("router.get('/leaderboard'", deleteAssignStart);
    assert.ok(deleteAssignEnd > deleteAssignStart);
    const deleteAssignSrc = kpiSettingsSrc.slice(deleteAssignStart, deleteAssignEnd);
    assert.match(deleteAssignSrc, /alreadyDeactivated:\s*true/);
    assert.match(deleteAssignSrc, /already_deactivated:\s*result\.alreadyDeactivated/);
    assert.match(deleteAssignSrc, /\.eq\('kpi_policy_id',\s*assignment\.policy_id\)/);
    assert.match(deleteAssignSrc, /if \(userSyncErr\)/);
});

test('createEmployeeKpiAssignmentAtomic fails closed with 503 when RPC is missing without touching DB tables', async () => {
    let fromCalls = 0;
    const mockSupabase: any = {
        async rpc(fn: string) {
            assert.equal(fn, 'create_employee_kpi_assignment_atomic');
            return {
                data: null,
                error: {
                    code: 'PGRST202',
                    message: 'Could not find the function public.create_employee_kpi_assignment_atomic in the schema cache',
                },
            };
        },
        from() {
            fromCalls++;
            throw new Error('Must not fall back to non-atomic PostgREST writes');
        },
    };

    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentAtomic(mockSupabase, {
                employeeId: 'emp-1',
                policyId: 'pol-new',
                assignmentType: 'primary',
                compensationBucket: 'sale_personal',
                effectiveFrom: '2026-08-10',
                assignedBy: 'mgr-1',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 503 && /create_employee_kpi_assignment_atomic/.test(err.message)
    );
    assert.equal(fromCalls, 0);
});

test('createEmployeeKpiAssignmentAtomic maps RPC errors accurately and preserves existing primary assignment on replacement failure', async () => {
    // Simulated transactional DB state: employee has active primary pol-old and active secondary pol-sec
    const liveAssignments = [
        { id: 'asgn-primary', employee_id: 'emp-1', policy_id: 'pol-old', assignment_type: 'primary', is_active: true },
        { id: 'asgn-secondary', employee_id: 'emp-1', policy_id: 'pol-sec', assignment_type: 'secondary', is_active: true },
    ];
    let liveUserPrimaryPolicyId = 'pol-old';
    let fromCalls = 0;

    // 1. Simulate atomic RPC rolling back deactivation when replacement insert hits 23505 (pol-sec already active)
    const txRollbackSupabase: any = {
        async rpc(fn: string, args: Record<string, any>) {
            assert.equal(fn, 'create_employee_kpi_assignment_atomic');
            // Clone state to emulate PostgreSQL transaction rollback on insert unique conflict
            const txAssignments = liveAssignments.map((r) => ({ ...r }));
            if (args.p_assignment_type === 'primary') {
                for (const row of txAssignments) {
                    if (row.employee_id === args.p_employee_id && row.assignment_type === 'primary' && row.is_active) {
                        row.is_active = false;
                    }
                }
            }
            const conflict = txAssignments.some(
                (r) => r.employee_id === args.p_employee_id && r.policy_id === args.p_policy_id && r.is_active === true
            );
            if (conflict) {
                // Transaction rolls back — liveAssignments and liveUserPrimaryPolicyId untouched
                return {
                    data: null,
                    error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_employee_policy_active"' },
                };
            }
            return { data: { assignment: { id: 'asgn-new', ...args } }, error: null };
        },
        from() {
            fromCalls++;
            throw new Error('Unexpected direct table call');
        },
    };

    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentAtomic(txRollbackSupabase, {
                employeeId: 'emp-1',
                policyId: 'pol-sec',
                assignmentType: 'primary',
                compensationBucket: 'sale_personal',
                effectiveFrom: '2026-08-10',
                assignedBy: 'mgr-1',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 409
    );
    assert.equal(fromCalls, 0);
    // Existing primary assignment and users.kpi_policy_id remain completely intact
    assert.equal(liveAssignments.find((r) => r.id === 'asgn-primary')?.is_active, true);
    assert.equal(liveUserPrimaryPolicyId, 'pol-old');

    // 2. Verify specific error code mappings (404 policy/employee NOT misclassified as payroll batch, 500 trigger missing, 400 invalid type/bucket/uuid, 403 forbidden)
    const cases: Array<{ err: { code?: string; message: string }; expectedStatus: number; expectedPattern: RegExp }> = [
        { err: { code: '55000', message: 'KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING' }, expectedStatus: 500, expectedPattern: /trg_kpi_assignments_payroll_sync/ },
        { err: { code: 'P0002', message: 'KPI_POLICY_NOT_FOUND' }, expectedStatus: 404, expectedPattern: /Chính sách KPI/ },
        { err: { code: 'P0002', message: 'KPI_EMPLOYEE_NOT_FOUND' }, expectedStatus: 404, expectedPattern: /nhân viên/ },
        { err: { code: '22023', message: 'INVALID_KPI_ASSIGNMENT_TYPE' }, expectedStatus: 400, expectedPattern: /assignment_type/ },
        { err: { code: '22023', message: 'INVALID_KPI_COMPENSATION_BUCKET' }, expectedStatus: 400, expectedPattern: /compensation_bucket/ },
        { err: { code: '22P02', message: 'invalid input syntax for type uuid' }, expectedStatus: 400, expectedPattern: /UUID/ },
        { err: { code: '42501', message: 'FORBIDDEN_CALLER_ROLE' }, expectedStatus: 403, expectedPattern: /quyền/ },
    ];

    for (const c of cases) {
        const mockErrSb: any = {
            async rpc() {
                return { data: null, error: c.err };
            },
        };
        await assert.rejects(
            () =>
                createEmployeeKpiAssignmentAtomic(mockErrSb, {
                    employeeId: 'emp-1',
                    policyId: 'pol-1',
                    assignmentType: 'primary',
                    compensationBucket: 'sale_personal',
                }),
            (err: any) => err instanceof ApiError && err.statusCode === c.expectedStatus && c.expectedPattern.test(err.message),
            `Expected status ${c.expectedStatus} for ${c.err.message}`
        );
    }
});

test('createEmployeeKpiAssignmentAtomic returns created assignment and serializes via withPayrollAdvanceSyncLock', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
    });

    const mockSupabase: any = {
        async rpc(fn: string, args: Record<string, any>) {
            events.push(`rpc:${fn}:start`);
            if (fn === 'create_employee_kpi_assignment_atomic') {
                assert.equal(args.p_employee_id, 'emp-1');
                assert.equal(args.p_policy_id, 'pol-2');
                assert.equal(args.p_assignment_type, 'primary');
                assert.equal(args.p_compensation_bucket, 'sale_personal');
                assert.equal(args.p_effective_from, '2026-08-15');
                assert.equal(args.p_assigned_by, 'mgr-9');
                await firstGate;
                events.push(`rpc:${fn}:end`);
                return {
                    data: {
                        assignment: {
                            id: 'asgn-99',
                            employee_id: args.p_employee_id,
                            policy_id: args.p_policy_id,
                            assignment_type: args.p_assignment_type,
                            compensation_bucket: args.p_compensation_bucket,
                            is_active: true,
                        },
                    },
                    error: null,
                };
            }
            events.push(`rpc:${fn}:end`);
            return { data: { updated_count: 1 }, error: null };
        },
    };

    const pAssign = createEmployeeKpiAssignmentAtomic(mockSupabase, {
        employeeId: 'emp-1',
        policyId: 'pol-2',
        assignmentType: 'primary',
        compensationBucket: 'sale_personal',
        effectiveFrom: '2026-08-15',
        assignedBy: 'mgr-9',
    });

    const pPush = pushKpiToSalaryRecordsAtomic(mockSupabase, {
        month: 8,
        year: 2026,
        updates: [
            {
                kpi_monthly_id: 'km-1',
                user_id: 'emp-1',
                policy_id: 'pol-2',
                assignment_type: 'primary',
                total_score: 90,
                kpi_bonus_amount: 500000,
                kpi_penalty_amount: 0,
                kpi_commission_factor: 100,
            },
        ],
    });

    await new Promise((r) => setTimeout(r, 15));
    // Push must wait while createEmployeeKpiAssignmentAtomic holds withPayrollAdvanceSyncLock
    assert.deepEqual(events, ['rpc:create_employee_kpi_assignment_atomic:start']);
    releaseFirst();

    const [assignRes, pushRes] = await Promise.all([pAssign, pPush]);
    assert.equal(assignRes.assignment.id, 'asgn-99');
    assert.equal(pushRes.updatedCount, 1);
    assert.deepEqual(events, [
        'rpc:create_employee_kpi_assignment_atomic:start',
        'rpc:create_employee_kpi_assignment_atomic:end',
        'rpc:push_kpi_to_salary_records_atomic:start',
        'rpc:push_kpi_to_salary_records_atomic:end',
    ]);
});

test('createEmployeeKpiAssignmentsBatchAtomic fails closed with 503 when RPC is missing and rejects empty payload with 400', async () => {
    let rpcCalls = 0;
    let fromCalls = 0;
    const mockSupabase: any = {
        async rpc(fn: string) {
            rpcCalls++;
            assert.equal(fn, 'create_employee_kpi_assignments_batch_atomic');
            return {
                data: null,
                error: {
                    code: 'PGRST202',
                    message: 'Could not find the function public.create_employee_kpi_assignments_batch_atomic in the schema cache',
                },
            };
        },
        from() {
            fromCalls++;
            throw new Error('Must not fall back to non-atomic PostgREST writes');
        },
    };

    await assert.rejects(
        () => createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, { assignments: [] }),
        (err: any) => err instanceof ApiError && err.statusCode === 400
    );
    assert.equal(rpcCalls, 0);

    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
                assignments: [
                    { employee_id: 'emp-1', policy_id: 'pol-1', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                    { employee_id: 'emp-2', policy_id: 'pol-2', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                ],
                assignedBy: 'mgr-1',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 503 && /create_employee_kpi_assignments_batch_atomic/.test(err.message)
    );
    assert.equal(rpcCalls, 1);
    assert.equal(fromCalls, 0);
});

test('createEmployeeKpiAssignmentsBatchAtomic rolls back ALL earlier items on later failure and supports repeated historical reassignment/deactivation under active-only partial unique index semantics', async () => {
    // Emulate PostgreSQL table enforcing partial unique indexes:
    //   1) idx_uq_employee_policy_active: UNIQUE (employee_id, policy_id) WHERE is_active = true
    //   2) idx_one_primary_per_employee: UNIQUE (employee_id) WHERE assignment_type = 'primary' AND is_active = true
    // Multiple historical inactive rows (is_active = false) for the same (employee_id, policy_id) are ALLOWED.
    type Row = {
        id: string;
        employee_id: string;
        policy_id: string;
        assignment_type: 'primary' | 'secondary';
        compensation_bucket: string;
        is_active: boolean;
    };
    let seq = 10;
    let liveRows: Row[] = [
        { id: 'r1', employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'primary', compensation_bucket: 'sale_personal', is_active: true },
        { id: 'r2', employee_id: 'emp-2', policy_id: 'pol-X', assignment_type: 'primary', compensation_bucket: 'sale_personal', is_active: true },
        { id: 'r3', employee_id: 'emp-2', policy_id: 'pol-Y', assignment_type: 'secondary', compensation_bucket: 'marketing', is_active: true },
    ];
    let liveUsers: Record<string, string | null> = { 'emp-1': 'pol-A', 'emp-2': 'pol-X' };
    let rpcCalls = 0;

    const mockTxSupabase: any = {
        async rpc(fn: string, args: Record<string, any>) {
            rpcCalls++;
            assert.equal(fn, 'create_employee_kpi_assignments_batch_atomic');
            const txRows = liveRows.map((r) => ({ ...r }));
            const txUsers = { ...liveUsers };
            const created: Row[] = [];

            for (const item of args.p_assignments as Array<Record<string, any>>) {
                if (!Object.prototype.hasOwnProperty.call(txUsers, item.employee_id)) {
                    return { data: null, error: { code: 'P0002', message: 'KPI_EMPLOYEE_NOT_FOUND' } };
                }
                if (item.assignment_type === 'primary') {
                    for (const row of txRows) {
                        if (row.employee_id === item.employee_id && row.assignment_type === 'primary' && row.is_active) {
                            row.is_active = false;
                        }
                    }
                }
                // Enforce active-only partial unique index idx_uq_employee_policy_active (WHERE is_active = true)
                const activeDup = txRows.some(
                    (r) => r.employee_id === item.employee_id && r.policy_id === item.policy_id && r.is_active === true
                );
                if (activeDup) {
                    // Roll back entire batch transaction: liveRows & liveUsers remain untouched
                    return {
                        data: null,
                        error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_uq_employee_policy_active"' },
                    };
                }
                const inserted: Row = {
                    id: `r${++seq}`,
                    employee_id: item.employee_id,
                    policy_id: item.policy_id,
                    assignment_type: item.assignment_type,
                    compensation_bucket: item.compensation_bucket,
                    is_active: true,
                };
                txRows.push(inserted);
                if (item.assignment_type === 'primary') {
                    txUsers[item.employee_id] = item.policy_id;
                }
                created.push(inserted);
            }

            // Commit transaction
            liveRows = txRows;
            liveUsers = txUsers;
            return { data: { results: created }, error: null };
        },
    };

    // 1. Bulk batch where item #1 (emp-1 -> pol-B) would succeed, but item #2 (emp-2 -> pol-Y primary) conflicts with active secondary pol-Y
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockTxSupabase, {
                assignments: [
                    { employee_id: 'emp-1', policy_id: 'pol-B', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                    { employee_id: 'emp-2', policy_id: 'pol-Y', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                ],
                assignedBy: 'mgr-1',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 409
    );
    assert.equal(rpcCalls, 1);
    // CRITICAL: emp-1 MUST NOT have been silently committed before emp-2 failed!
    assert.equal(liveUsers['emp-1'], 'pol-A');
    assert.equal(liveRows.find((r) => r.employee_id === 'emp-1' && r.is_active)?.policy_id, 'pol-A');
    assert.equal(liveUsers['emp-2'], 'pol-X');

    // 2. Repeated history lifecycle on emp-1: A -> B -> A -> C (creates TWO inactive (emp-1, pol-A) rows without 23505)
    const step1 = await createEmployeeKpiAssignmentsBatchAtomic(mockTxSupabase, {
        assignments: [{ employee_id: 'emp-1', policy_id: 'pol-B', assignment_type: 'primary', compensation_bucket: 'sale_personal' }],
    });
    assert.equal(step1.results.length, 1);
    assert.equal(liveUsers['emp-1'], 'pol-B');

    const step2 = await createEmployeeKpiAssignmentsBatchAtomic(mockTxSupabase, {
        assignments: [{ employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'primary', compensation_bucket: 'sale_personal' }],
    });
    assert.equal(step2.results.length, 1);
    assert.equal(liveUsers['emp-1'], 'pol-A');

    // Previously failed with 23505 under old UNIQUE (employee_id, policy_id, is_active) constraint!
    const step3 = await createEmployeeKpiAssignmentsBatchAtomic(mockTxSupabase, {
        assignments: [{ employee_id: 'emp-1', policy_id: 'pol-C', assignment_type: 'primary', compensation_bucket: 'sale_personal' }],
    });
    assert.equal(step3.results.length, 1);
    assert.equal(liveUsers['emp-1'], 'pol-C');

    const inactivePolARows = liveRows.filter(
        (r) => r.employee_id === 'emp-1' && r.policy_id === 'pol-A' && r.is_active === false
    );
    assert.equal(inactivePolARows.length, 2, 'History must retain multiple inactive rows for previously reassigned policy A');
    const activeEmp1Rows = liveRows.filter((r) => r.employee_id === 'emp-1' && r.is_active === true);
    assert.equal(activeEmp1Rows.length, 1);
    assert.equal(activeEmp1Rows[0].policy_id, 'pol-C');

    // 3. Duplicate active (emp-1, pol-C) as secondary is STILL rejected with 409
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockTxSupabase, {
                assignments: [{ employee_id: 'emp-1', policy_id: 'pol-C', assignment_type: 'secondary', compensation_bucket: 'marketing' }],
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 409
    );

    // 4. Verify INVALID_KPI_ASSIGNMENTS_PAYLOAD and 22007 date syntax error map to 400
    for (const errObj of [
        { code: '22023', message: 'INVALID_KPI_ASSIGNMENTS_PAYLOAD' },
        { code: '22007', message: 'invalid input syntax for type date' },
    ]) {
        const mockErrSb: any = { async rpc() { return { data: null, error: errObj }; } };
        await assert.rejects(
            () =>
                createEmployeeKpiAssignmentsBatchAtomic(mockErrSb, {
                    assignments: [{ employee_id: 'emp-1', policy_id: 'pol-1', assignment_type: 'primary', compensation_bucket: 'general' }],
                }),
            (err: any) => err instanceof ApiError && err.statusCode === 400
        );
    }
});

test('SQL migration 20260808 supports atomic batch creation in generate, fixes uq_employee_policy_active history constraint, provides atomic bulk & single KPI assignment RPCs, enforces origin-enabled triggers, validates locked kpi_monthly & assignments under DB locks, preserves factor 0, and enforces all guards', () => {
    const sqlPath = resolve(__dirname, '../../supabase/migrations/20260808_payroll_batch_atomic_commit_rpc.sql');
    const sql = readFileSync(sqlPath, 'utf8');

    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.payroll_batches/);
    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.salary_records/);
    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.salary_advances/);
    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.kpi_monthly/);
    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.employee_kpi_assignments/);
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.lock_salary_advances_for_payroll_sync\(\)/);
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.lock_kpi_assignments_for_payroll_sync\(\)/);
    assert.match(sql, /trg_salary_advances_payroll_sync BEFORE INSERT OR UPDATE OR DELETE ON public\.salary_advances FOR EACH STATEMENT/);
    assert.match(sql, /trg_kpi_assignments_payroll_sync BEFORE INSERT OR UPDATE OR DELETE ON public\.employee_kpi_assignments FOR EACH STATEMENT/);
    // History constraint fix: create active-only partial unique index BEFORE dropping old uq_employee_policy_active
    const createPartialIdxNeedle =
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_uq_employee_policy_active ON public.employee_kpi_assignments (employee_id, policy_id) WHERE is_active = true';
    const dropOldConstraintNeedle =
        'ALTER TABLE public.employee_kpi_assignments DROP CONSTRAINT IF EXISTS uq_employee_policy_active';
    const createIdxPos = sql.indexOf(createPartialIdxNeedle);
    const dropConstraintPos = sql.indexOf(dropOldConstraintNeedle);
    assert.ok(createIdxPos > 0, 'Migration 20260808 must create active-only partial unique index idx_uq_employee_policy_active');
    assert.ok(dropConstraintPos > createIdxPos, 'Migration 20260808 must create idx_uq_employee_policy_active BEFORE dropping uq_employee_policy_active');
    assert.match(sql, /DROP INDEX IF EXISTS public\.uq_employee_policy_active/);
    assert.match(sql, /PERFORM pg_advisory_xact_lock\(88202608, 0\)/);
    // Atomic batch creation inside generate RPC when p_batch_id IS NULL
    assert.match(sql, /ELSIF p_mode = 'generate' THEN/);
    assert.match(sql, /INSERT INTO public\.payroll_batches/);
    // All 4 primary RPCs must verify pg_catalog.pg_trigger with exact function OID and tgenabled IN ('O', 'A')
    const salaryAdvTriggerChecks = sql.match(/RAISE EXCEPTION 'SALARY_ADVANCE_SYNC_TRIGGER_MISSING'/g) || [];
    assert.equal(salaryAdvTriggerChecks.length, 2);
    const kpiAssignTriggerChecks = sql.match(/RAISE EXCEPTION 'KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING'/g) || [];
    assert.equal(kpiAssignTriggerChecks.length, 4);
    const originEnabledMatches = sql.match(/t\.tgenabled IN \('O', 'A'\)/g) || [];
    assert.equal(originEnabledMatches.length, 4);
    assert.doesNotMatch(sql, /t\.tgenabled <> 'D'/);
    assert.match(sql, /t\.tgfoid = 'public\.lock_salary_advances_for_payroll_sync\(\)'::regprocedure/);
    assert.match(sql, /t\.tgfoid = 'public\.lock_kpi_assignments_for_payroll_sync\(\)'::regprocedure/);
    // Optimistic identity, delete-conflict, version & manual-detail conflict checks under FOR UPDATE
    assert.match(sql, /SALARY_RECORD_CONCURRENTLY_MODIFIED/);
    assert.match(sql, /v_expected_rec_id IS NOT NULL AND v_existing_rec_id IS DISTINCT FROM v_expected_rec_id/);
    const deleteRejectMatches = sql.match(/IF v_expected_rec_id IS NOT NULL\s+OR \((?:v_rec|p_record) \? 'expect_new_record'/g) || [];
    assert.equal(deleteRejectMatches.length, 2);
    assert.match(sql, /expected_updated_at/);
    assert.match(sql, /expected_bonus_details/);
    assert.match(sql, /expected_deduction_details/);
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.commit_single_salary_record_with_advances\(/);
    // Atomic bulk/single KPI push RPC: locks & validates kpi_monthly (status='locked', version, values) + ALL employee_kpi_assignments rows
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.push_kpi_to_salary_records_atomic\(/);
    assert.match(sql, /FROM public\.kpi_monthly km[\s\S]*FOR UPDATE/);
    assert.match(sql, /KPI_SOURCE_NOT_LOCKED/);
    assert.match(sql, /KPI_SOURCE_CONCURRENTLY_MODIFIED/);
    assert.match(
        sql,
        /PERFORM 1\s+FROM public\.employee_kpi_assignments a\s+WHERE a\.employee_id = v_user_id\s+AND a\.policy_id = v_policy_id\s+ORDER BY a\.id\s+FOR UPDATE;/
    );
    assert.match(sql, /KPI_ASSIGNMENT_CONCURRENTLY_MODIFIED/);
    assert.match(sql, /v_effective_commission_factor := COALESCE\(v_km_commission_factor, 100\)/);
    // Atomic bulk & single employee KPI assignment replacement RPCs
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(/);
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.create_employee_kpi_assignment_atomic\(/);
    assert.match(sql, /INVALID_KPI_ASSIGNMENTS_PAYLOAD/);
    assert.match(sql, /INVALID_KPI_ASSIGNMENT_TYPE/);
    assert.match(sql, /INVALID_KPI_COMPENSATION_BUCKET/);
    assert.match(sql, /KPI_POLICY_NOT_FOUND/);
    assert.match(sql, /KPI_EMPLOYEE_NOT_FOUND/);
    assert.match(sql, /FROM public\.kpi_policies kp[\s\S]*ORDER BY kp\.id\s+FOR SHARE;/);
    assert.match(sql, /FROM public\.users u[\s\S]*ORDER BY u\.id\s+FOR UPDATE;/);
    assert.match(sql, /FROM public\.employee_kpi_assignments a[\s\S]*ORDER BY a\.id\s+FOR UPDATE;/);
    assert.match(sql, /INSERT INTO public\.employee_kpi_assignments/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.lock_kpi_assignments_for_payroll_sync/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.push_kpi_to_salary_records_atomic/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.push_kpi_to_salary_records_atomic.*TO service_role/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid\) FROM PUBLIC/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid\) FROM anon/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid\) FROM authenticated/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid\) TO service_role/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignment_atomic.*FROM PUBLIC/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignment_atomic.*FROM anon/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignment_atomic.*FROM authenticated/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.create_employee_kpi_assignment_atomic.*TO service_role/);
    const serviceRoleGuards = sql.match(/v_caller_role IS DISTINCT FROM 'service_role'/g) || [];
    assert.equal(serviceRoleGuards.length, 4);
    // FOR UPDATE lock on salary_advances must cover ALL statuses (including pending), not only approved/deducted
    assert.match(
        sql,
        /PERFORM 1\s+FROM public\.salary_advances sa\s+WHERE sa\.user_id = v_user_id\s+AND sa\.month = p_month\s+AND sa\.year = p_year\s+ORDER BY sa\.id\s+FOR UPDATE;/
    );
    assert.match(sql, /SET search_path = public, pg_temp/);
    assert.match(sql, /FORBIDDEN_CALLER_ROLE/);
    assert.match(sql, /PAYROLL_BATCH_PERIOD_MISMATCH/);
    assert.match(sql, /PAYROLL_BATCH_FINALIZED/);
    assert.match(sql, /SALARY_RECORD_FINALIZED/);
    assert.match(sql, /SALARY_RECORD_NOT_FOUND/);
    assert.match(sql, /SALARY_RECORD_UPDATE_FAILED/);
    assert.match(sql, /SALARY_ADVANCE_STATE_CHANGED/);
    assert.match(sql, /GET DIAGNOSTICS v_row_count = ROW_COUNT/);
    assert.match(sql, /WHERE id = ANY\(v_expected_approved_ids\)/);
    assert.match(sql, /WHEN v_rec \? 'bonus_details'/);
    assert.match(sql, /WHEN v_rec \? 'deduction_details'/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.commit_payroll_batch_records/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.commit_single_salary_record_with_advances/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.commit_payroll_batch_records.*TO service_role/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.commit_single_salary_record_with_advances.*TO service_role/);
});

test('createEmployeeKpiAssignmentsBatchAtomic rejects duplicate primaries, duplicate employee-policy pairs, and invalid idempotency keys BEFORE calling RPC', async () => {
    let rpcCalls = 0;
    const mockSupabase: any = {
        async rpc() {
            rpcCalls++;
            throw new Error('RPC must not be called when batch pre-validation fails');
        },
    };

    // 1. Duplicate primary for same employee in one request
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
                assignments: [
                    { employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                    { employee_id: 'emp-1', policy_id: 'pol-B', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                ],
                idempotencyKey: 'key-dup-primary',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 400 && /primary/.test(err.message)
    );

    // 2. Duplicate (employee_id, policy_id) pair in one request (primary + secondary)
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
                assignments: [
                    { employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                    { employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'secondary', compensation_bucket: 'marketing' },
                ],
                idempotencyKey: 'key-dup-pair',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 400
    );

    // 3. Blank or overly long idempotencyKey
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
                assignments: [{ employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'primary', compensation_bucket: 'sale_personal' }],
                idempotencyKey: '   ',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 400
    );
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
                assignments: [{ employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'primary', compensation_bucket: 'sale_personal' }],
                idempotencyKey: 'x'.repeat(256),
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 400
    );

    assert.equal(rpcCalls, 0);

    // 4. Valid batch: same employee with 1 primary + 1 distinct secondary passes normalization with null effective_from
    const normalized = normalizeAndValidateKpiAssignmentBatch([
        { employee_id: ' emp-1 ', policy_id: ' pol-A ', assignment_type: 'primary', compensation_bucket: ' sale_personal ' },
        { employee_id: 'emp-1', policy_id: 'pol-B', assignment_type: 'secondary', compensation_bucket: 'marketing' },
    ]);
    assert.equal(normalized[0].employee_id, 'emp-1');
    assert.equal(normalized[0].effective_from, null);

    // Hash is deterministic and detects payload/actor differences
    const h1 = computeKpiAssignmentBatchRequestHash({ assignments: normalized, assignedBy: 'mgr-1' });
    const h2 = computeKpiAssignmentBatchRequestHash({ assignments: normalized, assignedBy: 'mgr-1' });
    const hDiffPolicy = computeKpiAssignmentBatchRequestHash({
        assignments: [normalized[0], { ...normalized[1], policy_id: 'pol-C' }],
        assignedBy: 'mgr-1',
    });
    const hDiffActor = computeKpiAssignmentBatchRequestHash({ assignments: normalized, assignedBy: 'mgr-2' });
    assert.equal(h1, h2);
    assert.notEqual(h1, hDiffPolicy);
    assert.notEqual(h1, hDiffActor);
});

test('createEmployeeKpiAssignmentsBatchAtomic enforces durable request idempotency, payload conflict 409, stable retries (primary + secondary + concurrent), and no poisoning on rollback', async () => {
    type Row = {
        id: string;
        employee_id: string;
        policy_id: string;
        assignment_type: 'primary' | 'secondary';
        compensation_bucket: string;
        is_active: boolean;
    };
    let seq = 100;
    let mutationRuns = 0;
    let liveRows: Row[] = [
        { id: 'r1', employee_id: 'emp-1', policy_id: 'pol-old', assignment_type: 'primary', compensation_bucket: 'sale_personal', is_active: true },
    ];
    let liveUsers: Record<string, string | null> = { 'emp-1': 'pol-old' };
    const idempotencyStore = new Map<string, { request_hash: string; response_payload: { results: Row[] } }>();

    const mockIdempotentSupabase: any = {
        async rpc(fn: string, args: Record<string, any>) {
            assert.equal(fn, 'create_employee_kpi_assignments_batch_atomic');
            const key = args.p_idempotency_key as string | null;
            const hash = args.p_request_hash as string | null;

            // Simulate async DB latency so concurrent callers overlap before lock serialization
            await new Promise((r) => setTimeout(r, 10));

            if (key) {
                const existing = idempotencyStore.get(key);
                if (existing) {
                    if (existing.request_hash !== hash) {
                        return { data: null, error: { code: 'P0001', message: 'KPI_ASSIGNMENT_IDEMPOTENCY_CONFLICT' } };
                    }
                    return { data: { ...existing.response_payload, replayed: true }, error: null };
                }
            }

            const txRows = liveRows.map((r) => ({ ...r }));
            const txUsers = { ...liveUsers };
            const created: Row[] = [];

            for (const item of args.p_assignments as Array<Record<string, any>>) {
                if (!Object.prototype.hasOwnProperty.call(txUsers, item.employee_id)) {
                    return { data: null, error: { code: 'P0002', message: 'KPI_EMPLOYEE_NOT_FOUND' } };
                }
                if (item.assignment_type === 'primary') {
                    for (const row of txRows) {
                        if (row.employee_id === item.employee_id && row.assignment_type === 'primary' && row.is_active) {
                            row.is_active = false;
                        }
                    }
                }
                const dupActive = txRows.some(
                    (r) => r.employee_id === item.employee_id && r.policy_id === item.policy_id && r.is_active
                );
                if (dupActive) {
                    return {
                        data: null,
                        error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_uq_employee_policy_active"' },
                    };
                }
                const inserted: Row = {
                    id: `r${++seq}`,
                    employee_id: item.employee_id,
                    policy_id: item.policy_id,
                    assignment_type: item.assignment_type,
                    compensation_bucket: item.compensation_bucket,
                    is_active: true,
                };
                txRows.push(inserted);
                if (item.assignment_type === 'primary') {
                    txUsers[item.employee_id] = item.policy_id;
                }
                created.push(inserted);
            }

            mutationRuns++;
            liveRows = txRows;
            liveUsers = txUsers;
            if (key && hash) {
                idempotencyStore.set(key, { request_hash: hash, response_payload: { results: created } });
            }
            return { data: { results: created, replayed: false }, error: null };
        },
    };

    // 1. Concurrent identical primary + secondary requests with the same idempotencyKey:
    //    only ONE executes mutations; the second replays cleanly with zero extra history & zero 23505 on secondary!
    const batchPayload = [
        { employee_id: 'emp-1', policy_id: 'pol-new', assignment_type: 'primary' as const, compensation_bucket: 'sale_personal' },
        { employee_id: 'emp-1', policy_id: 'pol-sec', assignment_type: 'secondary' as const, compensation_bucket: 'marketing' },
    ];
    const [concurrent1, concurrent2] = await Promise.all([
        createEmployeeKpiAssignmentsBatchAtomic(mockIdempotentSupabase, {
            assignments: batchPayload,
            assignedBy: 'mgr-1',
            idempotencyKey: 'req-concurrent-1',
        }),
        createEmployeeKpiAssignmentsBatchAtomic(mockIdempotentSupabase, {
            assignments: batchPayload,
            assignedBy: 'mgr-1',
            idempotencyKey: 'req-concurrent-1',
        }),
    ]);

    assert.equal(mutationRuns, 1, 'Concurrent identical idempotent requests must mutate DB exactly once');
    assert.equal(concurrent1.replayed, false);
    assert.equal(concurrent2.replayed, true);
    assert.deepEqual(concurrent2.results, concurrent1.results);
    assert.equal(liveRows.filter((r) => !r.is_active).length, 1, 'Retry must NOT create extra deactivated history rows');

    // 2. Subsequent retry after lost response replays exact same response without secondary 23505 conflict
    const retryAfterDrop = await createEmployeeKpiAssignmentsBatchAtomic(mockIdempotentSupabase, {
        assignments: batchPayload,
        assignedBy: 'mgr-1',
        idempotencyKey: 'req-concurrent-1',
    });
    assert.equal(retryAfterDrop.replayed, true);
    assert.deepEqual(retryAfterDrop.results, concurrent1.results);
    assert.equal(mutationRuns, 1);

    // 3. Reusing the same idempotencyKey with a DIFFERENT payload fails closed with 409 Conflict
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockIdempotentSupabase, {
                assignments: [
                    { employee_id: 'emp-1', policy_id: 'pol-other', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                ],
                assignedBy: 'mgr-1',
                idempotencyKey: 'req-concurrent-1',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 409 && /Idempotency-Key/i.test(err.message)
    );
    assert.equal(mutationRuns, 1);

    // 4. Failed transaction (missing employee -> 404) does NOT poison the idempotency key
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockIdempotentSupabase, {
                assignments: [
                    { employee_id: 'emp-missing', policy_id: 'pol-new', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
                ],
                assignedBy: 'mgr-1',
                idempotencyKey: 'req-retry-after-fix',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 404
    );
    assert.equal(idempotencyStore.has('req-retry-after-fix'), false);
    // Once fixed/valid, same key succeeds
    liveUsers['emp-missing'] = null;
    const afterFix = await createEmployeeKpiAssignmentsBatchAtomic(mockIdempotentSupabase, {
        assignments: [
            { employee_id: 'emp-missing', policy_id: 'pol-new', assignment_type: 'primary', compensation_bucket: 'sale_personal' },
        ],
        assignedBy: 'mgr-1',
        idempotencyKey: 'req-retry-after-fix',
    });
    assert.equal(afterFix.replayed, false);
    assert.equal(afterFix.results.length, 1);

    // 5. Verify new RPC error code mappings (500 table missing, 400 duplicate primary/policy/key, 503 old 2-arg RPC missing 4-arg)
    const errMappings: Array<{ err: { code?: string; message: string }; status: number; pattern: RegExp }> = [
        { err: { code: '55000', message: 'KPI_ASSIGNMENT_IDEMPOTENCY_TABLE_MISSING' }, status: 500, pattern: /20260809/ },
        { err: { code: 'P0001', message: 'KPI_ASSIGNMENT_IDEMPOTENCY_CONFLICT' }, status: 409, pattern: /Idempotency-Key/ },
        { err: { code: '22023', message: 'INVALID_KPI_ASSIGNMENT_IDEMPOTENCY_KEY' }, status: 400, pattern: /Idempotency-Key/ },
        { err: { code: '22023', message: 'DUPLICATE_PRIMARY_IN_KPI_ASSIGNMENT_BATCH' }, status: 400, pattern: /primary/ },
        { err: { code: '22023', message: 'DUPLICATE_POLICY_IN_KPI_ASSIGNMENT_BATCH' }, status: 400, pattern: /chính sách KPI/ },
        {
            err: {
                code: 'PGRST202',
                message: 'Could not find the function public.create_employee_kpi_assignments_batch_atomic(p_assigned_by, p_assignments, p_idempotency_key, p_request_hash)',
            },
            status: 503,
            pattern: /20260809/,
        },
    ];
    for (const c of errMappings) {
        const mockErrSb: any = { async rpc() { return { data: null, error: c.err }; } };
        await assert.rejects(
            () =>
                createEmployeeKpiAssignmentsBatchAtomic(mockErrSb, {
                    assignments: [{ employee_id: 'emp-1', policy_id: 'pol-1', assignment_type: 'primary', compensation_bucket: 'general' }],
                    idempotencyKey: 'k-test',
                }),
            (err: any) => err instanceof ApiError && err.statusCode === c.status && c.pattern.test(err.message),
            `Expected ${c.status} for ${c.err.message}`
        );
    }
});

test('Forward-only upgrade migration 20260809 safely upgrades existing 20260808 deployments with durable idempotency, client-intent hashing before mutable lookups, atomic removals, history index fix, duplicate-primary guard, and overload cleanup', () => {
    const sqlPath = resolve(__dirname, '../../supabase/migrations/20260809_kpi_assignment_batch_idempotency_and_history.sql');
    const sql = readFileSync(sqlPath, 'utf8');

    // Re-verifies required tables & trigger idempotently even if an older 20260808 already ran
    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.employee_kpi_assignments/);
    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.kpi_policies/);
    assert.match(sql, /REQUIRED_TABLE_MISSING: public\.users/);
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.lock_kpi_assignments_for_payroll_sync\(\)/);
    assert.match(sql, /trg_kpi_assignments_payroll_sync BEFORE INSERT OR UPDATE OR DELETE ON public\.employee_kpi_assignments FOR EACH STATEMENT/);

    // History constraint fix: creates active-only partial unique index BEFORE dropping uq_employee_policy_active
    const createIdxPos = sql.indexOf(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_uq_employee_policy_active ON public.employee_kpi_assignments (employee_id, policy_id) WHERE is_active = true'
    );
    const dropConstraintPos = sql.indexOf(
        'ALTER TABLE public.employee_kpi_assignments DROP CONSTRAINT IF EXISTS uq_employee_policy_active'
    );
    assert.ok(createIdxPos > 0);
    assert.ok(dropConstraintPos > createIdxPos);
    assert.match(sql, /DROP INDEX IF EXISTS public\.uq_employee_policy_active/);

    // Durable idempotency table with RLS + service_role-only grants
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.kpi_assignment_idempotency_requests/);
    assert.match(sql, /ALTER TABLE public\.kpi_assignment_idempotency_requests ENABLE ROW LEVEL SECURITY/);
    assert.match(sql, /REVOKE ALL ON TABLE public\.kpi_assignment_idempotency_requests FROM PUBLIC/);
    assert.match(sql, /REVOKE ALL ON TABLE public\.kpi_assignment_idempotency_requests FROM anon/);
    assert.match(sql, /REVOKE ALL ON TABLE public\.kpi_assignment_idempotency_requests FROM authenticated/);
    assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.kpi_assignment_idempotency_requests TO service_role/);

    // Drops earlier 2-arg and 4-arg overloads cleanly before defining 5-arg RPC (prevents PostgREST PGRST203)
    const drop2ArgPos = sql.indexOf('DROP FUNCTION IF EXISTS public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid);');
    const drop4ArgPos = sql.indexOf('DROP FUNCTION IF EXISTS public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid, text, text);');
    const create5ArgPos = sql.indexOf('CREATE OR REPLACE FUNCTION public.create_employee_kpi_assignments_batch_atomic(');
    assert.ok(drop2ArgPos > 0);
    assert.ok(drop4ArgPos > drop2ArgPos);
    assert.ok(create5ArgPos > drop4ArgPos);

    // Guards inside 5-arg RPC
    assert.match(sql, /v_caller_role IS DISTINCT FROM 'service_role'/);
    assert.match(sql, /FORBIDDEN_CALLER_ROLE/);
    assert.match(sql, /DUPLICATE_PRIMARY_IN_KPI_ASSIGNMENT_BATCH/);
    assert.match(sql, /DUPLICATE_POLICY_IN_KPI_ASSIGNMENT_BATCH/);
    assert.match(sql, /INVALID_KPI_ASSIGNMENT_IDEMPOTENCY_KEY/);
    assert.match(sql, /KPI_ASSIGNMENT_IDEMPOTENCY_TABLE_MISSING/);
    assert.match(sql, /KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING/);
    assert.match(sql, /KPI_ASSIGNMENT_NOT_FOUND/);
    assert.match(sql, /t\.tgenabled IN \('O', 'A'\)/);
    assert.match(sql, /KPI_ASSIGNMENT_IDEMPOTENCY_CONFLICT/);

    // Strict ordering inside RPC:
    //   advisory_lock -> idempotency lookup/replay -> kpi_policies lookup -> users lock -> employee_kpi_assignments lock
    const advisoryLockPos = sql.indexOf('PERFORM pg_advisory_xact_lock(88202608, 0);', create5ArgPos);
    const idempSelectPos = sql.indexOf('FROM public.kpi_assignment_idempotency_requests r', create5ArgPos);
    const policySelectPos = sql.indexOf('FROM public.kpi_policies kp', create5ArgPos);
    const usersLockPos = sql.indexOf('FROM public.users u', create5ArgPos);
    const assignLockPos = sql.indexOf('WHERE a.id = ANY(v_seen_removal_ids)', create5ArgPos);
    assert.ok(advisoryLockPos > create5ArgPos);
    assert.ok(idempSelectPos > advisoryLockPos, 'Advisory lock must precede idempotency lookup');
    assert.ok(policySelectPos > idempSelectPos, 'Idempotency replay must precede mutable kpi_policies lookup');
    assert.ok(usersLockPos > policySelectPos, 'kpi_policies FOR SHARE must precede users FOR UPDATE');
    assert.ok(assignLockPos > usersLockPos, 'users FOR UPDATE must precede employee_kpi_assignments FOR UPDATE');

    // In-RPC compensation_bucket derivation on non-replayed writes + idempotent removals
    assert.match(sql, /WHEN v_policy_code LIKE '%TEAMLEAD_SALE%' THEN 'teamlead_sale'/);
    assert.match(sql, /IF v_rem_active THEN/);
    assert.match(sql, /INSERT INTO public\.kpi_assignment_idempotency_requests/);
    assert.match(sql, /jsonb_build_object\('replayed', true\)/);
    assert.match(sql, /jsonb_build_object\('results', v_results, 'removed_ids', v_removed_ids, 'replayed', false\)/);

    // Function permissions restricted strictly to service_role
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid, text, text, jsonb\) FROM PUBLIC/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid, text, text, jsonb\) FROM anon/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid, text, text, jsonb\) FROM authenticated/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid, text, text, jsonb\) TO service_role/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_employee_kpi_assignment_atomic\(uuid, uuid, text, text, date, uuid\) FROM PUBLIC/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.create_employee_kpi_assignment_atomic\(uuid, uuid, text, text, date, uuid\) TO service_role/);
});

test('createEmployeeKpiAssignmentsBatchAtomic hashes stable client intent (replays cleanly even after kpi_policies.code rename/deactivation), supports atomic removals + assignments, and getKpiAssignmentIdempotencyStatus enforces RBAC/fail-closed checks', async () => {
    // Mutable policy table: code is renamed and deactivated AFTER initial commit!
    const livePolicies: Record<string, { code: string; is_active: boolean }> = {
        'pol-1': { code: 'KPI_SALE_FULLTIME', is_active: true },
    };
    let policyLookups = 0;
    const idempTable = new Map<string, { request_hash: string; assigned_by: string | null; response_payload: any }>();

    const mockSupabase: any = {
        async rpc(fn: string, args: Record<string, any>) {
            assert.equal(fn, 'create_employee_kpi_assignments_batch_atomic');
            const key = args.p_idempotency_key as string | null;
            const hash = args.p_request_hash as string | null;

            // 1. Replay check happens BEFORE reading mutable kpi_policies
            if (key && idempTable.has(key)) {
                const stored = idempTable.get(key)!;
                if (stored.request_hash !== hash) {
                    return { data: null, error: { code: 'P0001', message: 'KPI_ASSIGNMENT_IDEMPOTENCY_CONFLICT' } };
                }
                return { data: { ...stored.response_payload, replayed: true }, error: null };
            }

            // 2. Non-replayed write reads kpi_policies and derives compensation_bucket inside RPC
            const created: any[] = [];
            for (const item of args.p_assignments as any[]) {
                policyLookups++;
                const pol = livePolicies[item.policy_id];
                if (!pol || !pol.is_active) {
                    return { data: null, error: { code: 'P0002', message: 'KPI_POLICY_NOT_FOUND' } };
                }
                const derivedBucket = item.compensation_bucket || (pol.code.includes('TEAMLEAD_SALE') ? 'teamlead_sale' : 'sale_personal');
                created.push({
                    id: 'asgn-created-1',
                    employee_id: item.employee_id,
                    policy_id: item.policy_id,
                    assignment_type: item.assignment_type,
                    compensation_bucket: derivedBucket,
                    is_active: true,
                });
            }
            const removedIds = Array.isArray(args.p_removals) ? [...args.p_removals] : [];
            const payload = { results: created, removed_ids: removedIds };
            if (key && hash) {
                idempTable.set(key, { request_hash: hash, assigned_by: args.p_assigned_by || null, response_payload: payload });
            }
            return { data: { ...payload, replayed: false }, error: null };
        },
        from(table: string) {
            assert.equal(table, 'kpi_assignment_idempotency_requests');
            let eqKey = '';
            return {
                select() { return this; },
                eq(_col: string, val: string) { eqKey = val; return this; },
                async maybeSingle() {
                    if (eqKey === 'missing-table-key') {
                        return { data: null, error: { code: '42P01', message: 'relation "kpi_assignment_idempotency_requests" does not exist' } };
                    }
                    const row = idempTable.get(eqKey);
                    if (!row) return { data: null, error: null };
                    return {
                        data: {
                            idempotency_key: eqKey,
                            request_hash: row.request_hash,
                            assigned_by: row.assigned_by,
                            response_payload: row.response_payload,
                            created_at: '2026-08-10T00:00:00Z',
                        },
                        error: null,
                    };
                },
            };
        },
    };

    // Initial atomic commit: assignments (omitting compensation_bucket) + removals (deduplicated)
    const first = await createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
        assignments: [{ employee_id: 'emp-1', policy_id: 'pol-1', assignment_type: 'primary' }],
        removals: ['asgn-rem-1', 'asgn-rem-1'],
        assignedBy: 'mgr-1',
        idempotencyKey: 'key-mutable-policy',
    });
    assert.equal(first.replayed, false);
    assert.equal(first.results[0].compensation_bucket, 'sale_personal');
    assert.deepEqual(first.removedIds, ['asgn-rem-1']);
    assert.equal(policyLookups, 1);

    // Mutate policy code AND deactivate policy between original commit and lost-response retry!
    livePolicies['pol-1'].code = 'KPI_TEAMLEAD_SALE';
    livePolicies['pol-1'].is_active = false;

    // Retry with exact same client intent MUST replay cleanly without false 409/404 and without touching kpi_policies
    const replayed = await createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
        assignments: [{ employee_id: 'emp-1', policy_id: 'pol-1', assignment_type: 'primary' }],
        removals: ['asgn-rem-1'],
        assignedBy: 'mgr-1',
        idempotencyKey: 'key-mutable-policy',
    });
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.results, first.results);
    assert.deepEqual(replayed.removedIds, ['asgn-rem-1']);
    assert.equal(policyLookups, 1, 'Replay must NOT touch mutable kpi_policies');

    // Removals-only atomic batch is accepted; invalid explicit compensation_bucket is rejected with 400 pre-RPC
    const removalsOnly = await createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
        assignments: [],
        removals: ['asgn-rem-2'],
        assignedBy: 'mgr-1',
        idempotencyKey: 'key-rem-only',
    });
    assert.deepEqual(removalsOnly.results, []);
    assert.deepEqual(removalsOnly.removedIds, ['asgn-rem-2']);

    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockSupabase, {
                assignments: [{ employee_id: 'emp-1', policy_id: 'pol-1', assignment_type: 'secondary', compensation_bucket: 'secondary' }],
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 400
    );

    // getKpiAssignmentIdempotencyStatus checks
    const foundStatus = await getKpiAssignmentIdempotencyStatus(mockSupabase, {
        idempotencyKey: 'key-mutable-policy',
        actorId: 'mgr-1',
    });
    assert.equal(foundStatus.found, true);
    assert.equal(foundStatus.responsePayload?.results?.length, 1);

    const notFoundStatus = await getKpiAssignmentIdempotencyStatus(mockSupabase, {
        idempotencyKey: 'never-sent',
        actorId: 'mgr-1',
    });
    assert.equal(notFoundStatus.found, false);

    await assert.rejects(
        () => getKpiAssignmentIdempotencyStatus(mockSupabase, { idempotencyKey: 'key-mutable-policy', actorId: 'mgr-other' }),
        (err: any) => err instanceof ApiError && err.statusCode === 403
    );

    await assert.rejects(
        () => getKpiAssignmentIdempotencyStatus(mockSupabase, { idempotencyKey: 'missing-table-key', actorId: 'mgr-1' }),
        (err: any) => err instanceof ApiError && err.statusCode === 503
    );

    // KPI_ASSIGNMENT_NOT_FOUND maps to 404
    const mockMissingRemSb: any = {
        async rpc() {
            return { data: null, error: { code: 'P0002', message: 'KPI_ASSIGNMENT_NOT_FOUND' } };
        },
    };
    await assert.rejects(
        () => createEmployeeKpiAssignmentsBatchAtomic(mockMissingRemSb, { removals: ['missing-asgn'] }),
        (err: any) => err instanceof ApiError && err.statusCode === 404
    );
});

test('reconcileOrFenceKpiAssignmentOperationAtomic linearizes in-flight commits vs fencing, rejects delayed fenced originals with 409, and fails closed with 503 when migration 20260810 is missing', async () => {
    // 1. Fails closed with 503 when 20260810 fencing RPC or status column is missing
    const mockMissing20260810: any = {
        async rpc(fn: string) {
            assert.equal(fn, 'reconcile_or_fence_kpi_assignment_operation_atomic');
            return {
                data: null,
                error: { code: 'PGRST202', message: 'Could not find the function public.reconcile_or_fence_kpi_assignment_operation_atomic' },
            };
        },
        from() {
            return {
                select() { return this; },
                eq() { return this; },
                async maybeSingle() {
                    return { data: null, error: { code: '42703', message: 'column kpi_assignment_idempotency_requests.status does not exist' } };
                },
            };
        },
    };
    await assert.rejects(
        () => reconcileOrFenceKpiAssignmentOperationAtomic(mockMissing20260810, { idempotencyKey: 'k-1', actorId: 'mgr-1' }),
        (err: any) => err instanceof ApiError && err.statusCode === 503 && /20260810/.test(err.message)
    );
    await assert.rejects(
        () => getKpiAssignmentIdempotencyStatus(mockMissing20260810, { idempotencyKey: 'k-1', actorId: 'mgr-1' }),
        (err: any) => err instanceof ApiError && err.statusCode === 503 && /20260810/.test(err.message)
    );

    // 2. Shared transactional mock emulating advisory lock serialization between batch commit and fence RPC
    const idempTable = new Map<string, { status: 'committed' | 'fenced'; request_hash: string; assigned_by: string | null; response_payload: any }>();
    let livePrimaryPolicy = 'pol-old';
    let mutationCount = 0;

    const mockLinearizableSb: any = {
        async rpc(fn: string, args: Record<string, any>) {
            if (fn === 'reconcile_or_fence_kpi_assignment_operation_atomic') {
                const key = args.p_idempotency_key as string;
                const actor = (args.p_actor_id as string | null) || null;
                const existing = idempTable.get(key);
                if (existing) {
                    if (existing.assigned_by && actor && existing.assigned_by !== actor) {
                        return { data: null, error: { code: '42501', message: 'FORBIDDEN_IDEMPOTENCY_OWNER' } };
                    }
                    if (existing.status === 'committed') {
                        return {
                            data: {
                                outcome: 'committed',
                                idempotency_key: key,
                                request_hash: existing.request_hash,
                                response_payload: existing.response_payload,
                            },
                            error: null,
                        };
                    }
                    return { data: { outcome: 'fenced', idempotency_key: key }, error: null };
                }
                idempTable.set(key, {
                    status: 'fenced',
                    request_hash: '__FENCED__',
                    assigned_by: actor,
                    response_payload: {},
                });
                return { data: { outcome: 'fenced', idempotency_key: key }, error: null };
            }

            if (fn === 'create_employee_kpi_assignments_batch_atomic') {
                const key = args.p_idempotency_key as string | null;
                const hash = args.p_request_hash as string | null;
                const actor = (args.p_assigned_by as string | null) || null;
                if (key && idempTable.has(key)) {
                    const existing = idempTable.get(key)!;
                    if (existing.status === 'fenced') {
                        return { data: null, error: { code: 'P0001', message: 'KPI_ASSIGNMENT_OPERATION_FENCED' } };
                    }
                    if (existing.request_hash !== hash) {
                        return { data: null, error: { code: 'P0001', message: 'KPI_ASSIGNMENT_IDEMPOTENCY_CONFLICT' } };
                    }
                    return { data: { ...existing.response_payload, replayed: true }, error: null };
                }
                const firstAssign = args.p_assignments[0];
                livePrimaryPolicy = firstAssign.policy_id;
                mutationCount++;
                const payload = {
                    results: [{ id: `asgn-${mutationCount}`, employee_id: firstAssign.employee_id, policy_id: firstAssign.policy_id, assignment_type: 'primary' }],
                    removed_ids: [],
                };
                if (key && hash) {
                    idempTable.set(key, { status: 'committed', request_hash: hash, assigned_by: actor, response_payload: payload });
                }
                return { data: { ...payload, replayed: false }, error: null };
            }
            throw new Error(`Unexpected rpc: ${fn}`);
        },
    };

    // Interleaving A: Fence wins BEFORE delayed original op1 arrives -> op2 commits PolC -> delayed op1 is REJECTED with 409 FENCED!
    const fenceA = await reconcileOrFenceKpiAssignmentOperationAtomic(mockLinearizableSb, {
        idempotencyKey: 'key-delayed-op1',
        actorId: 'mgr-1',
    });
    assert.equal(fenceA.outcome, 'fenced');

    const op2 = await createEmployeeKpiAssignmentsBatchAtomic(mockLinearizableSb, {
        assignments: [{ employee_id: 'emp-1', policy_id: 'pol-C', assignment_type: 'primary' }],
        assignedBy: 'mgr-1',
        idempotencyKey: 'key-edited-op2',
    });
    assert.equal(op2.replayed, false);
    assert.equal(livePrimaryPolicy, 'pol-C');
    assert.equal(mutationCount, 1);

    // Delayed original op1 arrives late -> MUST fail with 409 KPI_ASSIGNMENT_OPERATION_FENCED and NEVER overwrite PolC!
    await assert.rejects(
        () =>
            createEmployeeKpiAssignmentsBatchAtomic(mockLinearizableSb, {
                assignments: [{ employee_id: 'emp-1', policy_id: 'pol-A-stale', assignment_type: 'primary' }],
                assignedBy: 'mgr-1',
                idempotencyKey: 'key-delayed-op1',
            }),
        (err: any) => err instanceof ApiError && err.statusCode === 409 && /fenced/i.test(err.message)
    );
    assert.equal(livePrimaryPolicy, 'pol-C', 'Delayed fenced original must never overwrite newer committed edit');
    assert.equal(mutationCount, 1);

    // Interleaving B: Original commits BEFORE fence -> fence returns outcome='committed' with exact payload!
    const committedOp = await createEmployeeKpiAssignmentsBatchAtomic(mockLinearizableSb, {
        assignments: [{ employee_id: 'emp-1', policy_id: 'pol-D', assignment_type: 'primary' }],
        assignedBy: 'mgr-1',
        idempotencyKey: 'key-committed-first',
    });
    const fenceB = await reconcileOrFenceKpiAssignmentOperationAtomic(mockLinearizableSb, {
        idempotencyKey: 'key-committed-first',
        actorId: 'mgr-1',
    });
    assert.equal(fenceB.outcome, 'committed');
    assert.deepEqual(fenceB.responsePayload?.results, committedOp.results);

    // Different actor cannot fence or read another user's operation (403 FORBIDDEN_IDEMPOTENCY_OWNER)
    await assert.rejects(
        () => reconcileOrFenceKpiAssignmentOperationAtomic(mockLinearizableSb, { idempotencyKey: 'key-committed-first', actorId: 'mgr-other' }),
        (err: any) => err instanceof ApiError && err.statusCode === 403
    );
});

test('Forward-only upgrade migration 20260810 safely upgrades databases that already applied 20260809 with durable fencing, status check constraint, advisory-lock linearization, and service_role-only security', () => {
    const sqlPath = resolve(__dirname, '../../supabase/migrations/20260810_kpi_assignment_operation_fencing.sql');
    const sql = readFileSync(sqlPath, 'utf8');

    // Adds status column & CHECK constraint idempotently for existing 20260809 databases
    assert.match(sql, /ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'committed'/);
    assert.match(sql, /chk_kpi_assignment_idempotency_status/);
    assert.match(sql, /CHECK \(status IN \('committed', 'fenced'\)\)/);

    // Preserves RLS & service_role-only table security
    assert.match(sql, /ALTER TABLE public\.kpi_assignment_idempotency_requests ENABLE ROW LEVEL SECURITY/);
    assert.match(sql, /REVOKE ALL ON TABLE public\.kpi_assignment_idempotency_requests FROM PUBLIC/);
    assert.match(sql, /REVOKE ALL ON TABLE public\.kpi_assignment_idempotency_requests FROM anon/);
    assert.match(sql, /REVOKE ALL ON TABLE public\.kpi_assignment_idempotency_requests FROM authenticated/);
    assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.kpi_assignment_idempotency_requests TO service_role/);

    // Fencing RPC enforces positive service_role allowlist, advisory lock BEFORE lookup, owner check, and fenced tombstone insert
    const fenceFnPos = sql.indexOf('CREATE OR REPLACE FUNCTION public.reconcile_or_fence_kpi_assignment_operation_atomic(');
    assert.ok(fenceFnPos > 0);
    const fenceLockPos = sql.indexOf('PERFORM pg_advisory_xact_lock(88202608, 0);', fenceFnPos);
    const fenceSelectPos = sql.indexOf('FROM public.kpi_assignment_idempotency_requests r', fenceFnPos);
    assert.ok(fenceLockPos > fenceFnPos);
    assert.ok(fenceSelectPos > fenceLockPos);
    assert.match(sql, /FORBIDDEN_IDEMPOTENCY_OWNER/);
    assert.match(sql, /'fenced'/);

    // Batch RPC drops legacy 2-arg & 4-arg overloads, rejects fenced keys with KPI_ASSIGNMENT_OPERATION_FENCED, and writes status='committed'
    assert.match(sql, /DROP FUNCTION IF EXISTS public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid\);/);
    assert.match(sql, /DROP FUNCTION IF EXISTS public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid, text, text\);/);
    assert.match(sql, /IF v_existing_status = 'fenced' THEN[\s\S]*RAISE EXCEPTION 'KPI_ASSIGNMENT_OPERATION_FENCED'/);
    assert.match(sql, /'committed'/);

    // Strict service_role-only EXECUTE grants on all RPCs
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.reconcile_or_fence_kpi_assignment_operation_atomic\(text, uuid\) FROM PUBLIC/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.reconcile_or_fence_kpi_assignment_operation_atomic\(text, uuid\) FROM anon/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.reconcile_or_fence_kpi_assignment_operation_atomic\(text, uuid\) FROM authenticated/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.reconcile_or_fence_kpi_assignment_operation_atomic\(text, uuid\) TO service_role/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.create_employee_kpi_assignments_batch_atomic\(jsonb, uuid, text, text, jsonb\) TO service_role/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.create_employee_kpi_assignment_atomic\(uuid, uuid, text, text, date, uuid\) TO service_role/);
    const serviceRoleGuards = sql.match(/v_caller_role IS DISTINCT FROM 'service_role'/g) || [];
    assert.equal(serviceRoleGuards.length, 2);
});
