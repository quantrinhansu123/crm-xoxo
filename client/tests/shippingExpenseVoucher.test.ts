import test from 'node:test';
import assert from 'node:assert/strict';

import { reconcileAfter2ShippingExpenseVoucher } from '../src/pages/OrderDetailPage/shippingExpenseVoucher.ts';

const fmt = (n: number) => `${n.toLocaleString('vi-VN')}đ`;

test('rejects existing voucher marker when live amount differs even if recordedFee was missing/0', async () => {
    let createCalled = false;
    const res = await reconcileAfter2ShippingExpenseVoucher({
        existingTxId: 'tx-123',
        existingTxCode: 'PC000123',
        recordedFee: 0, // missing/legacy fee in sales_step_data
        requestedFee: 45000,
        formatAmount: fmt,
        fetchTransactionById: async () => ({
            transaction: { id: 'tx-123', code: 'PC000123', amount: 30000, status: 'approved' },
        }),
        createTransaction: async () => {
            createCalled = true;
            return { transaction: null };
        },
    });

    assert.equal(createCalled, false);
    assert.equal(res.ok, false);
    if (!res.ok) {
        assert.match(res.errorMessage, /PC000123/);
        assert.match(res.errorMessage, /30[.,]000/);
        assert.match(res.errorMessage, /45[.,]000/);
    }
});

test('rejects existing active voucher when requestedFee is cleared to 0', async () => {
    const res = await reconcileAfter2ShippingExpenseVoucher({
        existingTxId: 'tx-123',
        existingTxCode: 'PC000123',
        recordedFee: 30000,
        requestedFee: 0,
        formatAmount: fmt,
        fetchTransactionById: async () => ({
            transaction: { id: 'tx-123', code: 'PC000123', amount: 30000, status: 'approved' },
        }),
        createTransaction: async () => ({ transaction: null }),
    });

    assert.equal(res.ok, false);
});

test('accepts existing voucher when live amount matches and syncs missing recordedFee', async () => {
    const res = await reconcileAfter2ShippingExpenseVoucher({
        existingTxId: 'tx-123',
        existingTxCode: null,
        recordedFee: 0,
        requestedFee: 30000,
        formatAmount: fmt,
        fetchTransactionById: async () => ({
            transaction: { id: 'tx-123', code: 'PC000123', amount: 30000, status: 'approved' },
        }),
        createTransaction: async () => ({ transaction: null }),
    });

    assert.equal(res.ok, true);
    if (res.ok) {
        assert.equal(res.persistMarker, true);
        assert.equal(res.createdNew, false);
        assert.equal(res.patch.after2_delivery_fee, 30000);
        assert.equal(res.patch.after2_shipping_expense_transaction_id, 'tx-123');
        assert.equal(res.patch.after2_shipping_expense_transaction_code, 'PC000123');
    }
});

test('clears cancelled voucher marker and creates a new voucher for updated amount', async () => {
    let createCalled = false;
    const res = await reconcileAfter2ShippingExpenseVoucher({
        existingTxId: 'tx-old',
        existingTxCode: 'PC000010',
        recordedFee: 30000,
        requestedFee: 50000,
        formatAmount: fmt,
        fetchTransactionById: async () => ({
            transaction: { id: 'tx-old', code: 'PC000010', amount: 30000, status: 'cancelled' },
        }),
        createTransaction: async () => {
            createCalled = true;
            return {
                transaction: { id: 'tx-new', code: 'PC000099', amount: 50000, status: 'approved' },
                deduplicated: false,
            };
        },
    });

    assert.equal(createCalled, true);
    assert.equal(res.ok, true);
    if (res.ok) {
        assert.equal(res.createdNew, true);
        assert.equal(res.persistMarker, true);
        assert.equal(res.patch.after2_shipping_expense_transaction_id, 'tx-new');
        assert.equal(res.patch.after2_delivery_fee, 50000);
    }
});

test('clears cancelled voucher marker when requestedFee is 0 without creating a new voucher', async () => {
    let createCalled = false;
    const res = await reconcileAfter2ShippingExpenseVoucher({
        existingTxId: 'tx-old',
        existingTxCode: 'PC000010',
        recordedFee: 30000,
        requestedFee: 0,
        formatAmount: fmt,
        fetchTransactionById: async () => ({ transaction: null, notFound: true }),
        createTransaction: async () => {
            createCalled = true;
            return { transaction: null };
        },
    });

    assert.equal(createCalled, false);
    assert.equal(res.ok, true);
    if (res.ok) {
        assert.equal(res.persistMarker, true);
        assert.equal(res.patch.after2_shipping_expense_transaction_id, null);
        assert.equal(res.patch.after2_delivery_fee, 0);
    }
});

test('fails closed when fetching existing voucher errors (5xx/network)', async () => {
    await assert.rejects(() =>
        reconcileAfter2ShippingExpenseVoucher({
            existingTxId: 'tx-123',
            recordedFee: 30000,
            requestedFee: 30000,
            formatAmount: fmt,
            fetchTransactionById: async () => {
                throw new Error('503 Service Unavailable');
            },
            createTransaction: async () => ({ transaction: null }),
        })
    );
});

test('legacy non-string marker without recordedFee never silently skips amount validation', async () => {
    // requestedFee === 0 -> fail closed
    const resZero = await reconcileAfter2ShippingExpenseVoucher({
        existingTxId: true,
        recordedFee: 0,
        requestedFee: 0,
        formatAmount: fmt,
        fetchTransactionById: async () => ({ transaction: null }),
        createTransaction: async () => ({ transaction: null }),
    });
    assert.equal(resZero.ok, false);

    // requestedFee > 0 -> delegates to idempotent create which validates returned amount
    let createCalled = false;
    const resMismatch = await reconcileAfter2ShippingExpenseVoucher({
        existingTxId: true,
        recordedFee: 0,
        requestedFee: 40000,
        formatAmount: fmt,
        fetchTransactionById: async () => ({ transaction: null }),
        createTransaction: async () => {
            createCalled = true;
            return {
                transaction: { id: 'tx-existing', code: 'PC000007', amount: 30000, status: 'approved' },
                deduplicated: true,
            };
        },
    });
    assert.equal(createCalled, true);
    assert.equal(resMismatch.ok, false);
});
