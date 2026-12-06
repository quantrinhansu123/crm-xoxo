import { ApiError } from '../middleware/errorHandler.js';

const activeIdempotencyLocks = new Map<string, Promise<void>>();

export function normalizeIdempotencyMetadata(
    metadata: unknown,
    extra: Record<string, unknown> = {}
): { metadata: Record<string, unknown>; idempotencyKey: string } {
    const base: Record<string, unknown> =
        metadata && typeof metadata === 'object' && !Array.isArray(metadata)
            ? { ...(metadata as Record<string, unknown>) }
            : {};

    const rawKey = base.idempotency_key;
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';

    if (idempotencyKey) {
        base.idempotency_key = idempotencyKey;
    } else if ('idempotency_key' in base) {
        delete base.idempotency_key;
    }

    return {
        metadata: { ...base, ...extra },
        idempotencyKey,
    };
}

export function buildIdempotencyLockKey(
    type: string,
    orderId: string | null | undefined,
    idempotencyKey: string
): string {
    return `${type}:${orderId || 'null'}:${idempotencyKey}`;
}

/**
 * In-process per-key mutex to serialize concurrent lookup+insert races
 * on the same server instance (complementing the DB partial unique index).
 */
export async function withTransactionIdempotencyLock<T>(
    lockKey: string,
    fn: () => Promise<T>
): Promise<T> {
    const previous = activeIdempotencyLocks.get(lockKey) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = previous.then(() => current);
    activeIdempotencyLocks.set(lockKey, tail);

    await previous;
    try {
        return await fn();
    } finally {
        release();
        if (activeIdempotencyLocks.get(lockKey) === tail) {
            activeIdempotencyLocks.delete(lockKey);
        }
    }
}

export function isUniqueConstraintError(
    error: { code?: string | null; message?: string | null } | null | undefined
): boolean {
    if (!error) return false;
    const msg = String(error.message || '').toLowerCase();
    return (
        error.code === '23505' ||
        msg.includes('duplicate key') ||
        msg.includes('unique constraint')
    );
}

export function assertTransactionAmountMatches(
    existing: { code?: string | null; amount?: unknown },
    requestedAmount: number,
    type: 'income' | 'expense'
): void {
    const existingAmount = Number(existing?.amount);
    if (!Number.isFinite(existingAmount) || !Number.isFinite(requestedAmount) || Math.abs(existingAmount - requestedAmount) > 0.01) {
        const safeExisting = Number.isFinite(existingAmount) ? existingAmount : 0;
        const safeRequested = Number.isFinite(requestedAmount) ? requestedAmount : 0;
        throw new ApiError(
            `Đã tồn tại phiếu ${type === 'income' ? 'thu' : 'chi'} ${existing?.code || ''} (${safeExisting.toLocaleString('vi-VN')}đ) cho mục này, khác số tiền yêu cầu (${safeRequested.toLocaleString('vi-VN')}đ). Vui lòng sửa hoặc hủy phiếu cũ trong Sổ quỹ.`,
            409
        );
    }
}
