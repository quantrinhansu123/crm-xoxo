import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError } from '../middleware/errorHandler.js';
import {
    fetchAllPages,
    isMissingRelationError,
    queryInChunksPaginated,
} from './commissionCalculator.js';
import {
    runCompensatingRollback,
    wrapMutationWithRollbackErrors,
    type NamedSupabaseStep,
} from './returnToTechHelper.js';

export const FINALIZED_PAYROLL_BATCH_STATUSES = new Set(['locked', 'approved', 'paid']);
export const FINALIZED_SALARY_RECORD_STATUSES = new Set(['paid', 'approved', 'locked']);

/**
 * PostgREST `.or(...)` filter matching SQL RPC's `COALESCE(lower(status), '') NOT IN (...)`.
 * Unlike `.not('status', 'in', '(...)')` (which evaluates to UNKNOWN and excludes NULL rows in SQL),
 * explicitly including `status.is.null` keeps NULL-status rows eligible consistently with the RPC.
 */
export const NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER = 'status.is.null,status.not.in.(paid,approved,locked)';
export const NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER = 'status.is.null,status.not.in.(locked,approved,paid)';

const DEFAULT_IN_CHUNK_SIZE = 200;

let payrollAdvanceSyncTail: Promise<void> = Promise.resolve();

/**
 * In-process async FIFO mutex coordinating salary_advances, salary_records, payroll_batches,
 * and KPI-to-payroll mutations within the same Node process.
 * Note: True cross-process / direct-DB serialization requires migration 20260808
 * (`trg_salary_advances_payroll_sync` + `pg_advisory_xact_lock(88202608, 0)` + `FOR UPDATE` snapshot checks).
 */
export async function withPayrollAdvanceSyncLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = payrollAdvanceSyncTail;
    payrollAdvanceSyncTail = new Promise<void>((resolve) => {
        release = resolve;
    });
    await prev;
    try {
        return await fn();
    } finally {
        release();
    }
}

export function isFinalizedPayrollBatchStatus(status: unknown): boolean {
    return FINALIZED_PAYROLL_BATCH_STATUSES.has(String(status || '').trim().toLowerCase());
}

export function isFinalizedSalaryRecordStatus(status: unknown): boolean {
    return FINALIZED_SALARY_RECORD_STATUSES.has(String(status || '').trim().toLowerCase());
}

function canonicalizeJson(value: unknown): unknown {
    if (value === undefined || value === null) return null;
    if (Array.isArray(value)) return value.map(canonicalizeJson);
    if (typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            const v = (value as Record<string, unknown>)[key];
            if (v !== undefined) {
                out[key] = canonicalizeJson(v);
            }
        }
        return out;
    }
    return value;
}

export function stableJsonEqual(a: unknown, b: unknown): boolean {
    return JSON.stringify(canonicalizeJson(a)) === JSON.stringify(canonicalizeJson(b));
}

const ISO_OR_PG_TIMESTAMP_RE =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:(Z|z)|([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?)?$/;

/**
 * Canonicalize an ISO-8601 / PostgreSQL `timestamptz` string into exact UTC BigInt nanoseconds
 * (preserving full PostgreSQL 6-digit microsecond precision — and up to 9-digit nanoseconds — without
 * `Date.parse`'s millisecond truncation).
 *
 * Examples:
 *   - `'2026-08-01T10:00:00.123456Z'` === `'2026-08-01T17:00:00.123456+07:00'`
 *   - `'2026-08-01T10:00:00.123456Z'` !== `'2026-08-01T10:00:00.123457Z'`
 */
export function normalizeTimestampMicros(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    const raw = String(value).trim();
    if (!raw) return null;

    const m = ISO_OR_PG_TIMESTAMP_RE.exec(raw);
    if (!m) {
        return raw;
    }

    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    const fracRaw = m[7] || '';
    const tzZulu = m[8];
    const tzSign = m[9];
    const tzHour = m[10] ? Number(m[10]) : 0;
    const tzMin = m[11] ? Number(m[11]) : 0;
    const tzSec = m[12] ? Number(m[12]) : 0;

    // Require explicit timezone to normalize across offsets; if no timezone, preserve exact fractional canonical form
    if (!tzZulu && !tzSign) {
        const fracNorm = fracRaw.replace(/0+$/, '');
        return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${fracNorm ? '.' + fracNorm : ''}`;
    }

    const utcWholeMs = Date.UTC(year, month - 1, day, hour, minute, second);
    if (!Number.isFinite(utcWholeMs)) return raw;

    let offsetSec = 0;
    if (tzSign) {
        const sign = tzSign === '-' ? -1 : 1;
        offsetSec = sign * (tzHour * 3600 + tzMin * 60 + tzSec);
    }

    const epochSecBig = BigInt(Math.trunc(utcWholeMs / 1000)) - BigInt(offsetSec);
    // Pad or keep exact fractional digits (up to 9 digits -> nanoseconds; >9 digits appended verbatim)
    const frac9 = fracRaw.slice(0, 9).padEnd(9, '0');
    const fracExtra = fracRaw.length > 9 ? fracRaw.slice(9).replace(/0+$/, '') : '';
    const totalNanos = epochSecBig * 1_000_000_000n + BigInt(frac9);
    return fracExtra ? `${totalNanos.toString()}.${fracExtra}` : totalNanos.toString();
}

export function validateSalaryRecordSnapshotMatchesLive(
    userId: string,
    expected: {
        expectNewRecord?: boolean;
        expectedRecordId?: string | null;
        expectedUpdatedAt?: string | null;
        expectedBonusDetails?: unknown;
        expectedDeductionDetails?: unknown;
    },
    liveRow: Record<string, any> | null | undefined
): void {
    const fail = (reason: string): never => {
        throw new ApiError(
            `Phiếu lương của nhân viên (${userId}) đã bị thay đổi đồng thời trong lúc tính lương (${reason}). Vui lòng tính lại để không ghi đè chỉnh sửa thủ công hoặc bản ghi đã xóa.`,
            409
        );
    };

    if (expected.expectNewRecord && liveRow) {
        fail('phiếu lương vừa được tạo đồng thời');
    }
    if (!liveRow) {
        if (expected.expectedRecordId || expected.expectNewRecord === false) {
            fail('phiếu lương đã bị xóa đồng thời');
        }
        return;
    }

    if (expected.expectedRecordId && liveRow.id !== expected.expectedRecordId) {
        fail(`mã phiếu lương đã thay đổi đồng thời (${expected.expectedRecordId} -> ${liveRow.id})`);
    }

    if (expected.expectedUpdatedAt !== undefined) {
        const expTs = normalizeTimestampMicros(expected.expectedUpdatedAt);
        const liveTs = normalizeTimestampMicros(liveRow.updated_at);
        if (expTs !== liveTs) {
            fail('phiên bản updated_at đã thay đổi');
        }
    }
    if (expected.expectedBonusDetails !== undefined) {
        if (!stableJsonEqual(liveRow.bonus_details ?? null, expected.expectedBonusDetails ?? null)) {
            fail('chi tiết thưởng thủ công (bonus_details) đã thay đổi');
        }
    }
    if (expected.expectedDeductionDetails !== undefined) {
        if (!stableJsonEqual(liveRow.deduction_details ?? null, expected.expectedDeductionDetails ?? null)) {
            fail('chi tiết khấu trừ thủ công (deduction_details) đã thay đổi');
        }
    }
}

export interface ManualAdjustmentItem {
    amount?: number | string | null;
    count?: number | string | null;
    [key: string]: any;
}

export interface ManualAdjustmentDetails {
    byDay?: ManualAdjustmentItem[] | null;
    other?: ManualAdjustmentItem[] | null;
    [key: string]: any;
}

/**
 * Compute total manual bonus or deduction amount from persisted `bonus_details` / `deduction_details`.
 * Shared by `POST /generate`, `POST /:id/recalculate`, and `POST /salary/calculate` so repeated runs
 * never drop manual adjustments from `bonus`, `deduction`, `gross_salary`, or `net_salary`.
 */
export function sumManualAdjustmentDetails(details: ManualAdjustmentDetails | null | undefined): number {
    if (!details || typeof details !== 'object') return 0;
    const sumList = (items: unknown): number => {
        if (!Array.isArray(items)) return 0;
        return items.reduce((sum, item: any) => {
            const amount = Number(item?.amount) || 0;
            const rawCount = item?.count;
            const count = rawCount === undefined || rawCount === null || rawCount === '' ? 1 : Number(rawCount);
            const safeCount = Number.isFinite(count) ? count : 1;
            return sum + amount * safeCount;
        }, 0);
    };
    return sumList(details.byDay) + sumList(details.other);
}

export interface AdvanceSnapshotItem {
    id: string;
    amount: number;
}

export interface EmployeeAdvanceSnapshot {
    approved: AdvanceSnapshotItem[];
    deducted: AdvanceSnapshotItem[];
    expectedTotal: number;
}

export interface LiveSalaryAdvanceRow {
    id: string;
    user_id: string;
    amount: number | string | null;
    status: string | null;
}

export interface PreparedPayrollRecord {
    user_id: string;
    existing_record_id?: string | null;
    existing_record_status?: string | null;
    existing_record_updated_at?: string | null;
    expected_bonus_details?: any;
    expected_deduction_details?: any;
    expect_new_record?: boolean;
    salaryData: Record<string, any>;
    advanceSnapshot: EmployeeAdvanceSnapshot;
}

export interface CommitPayrollBatchParams {
    /**
     * Existing batch UUID, or `null` in `generate` mode so `commit_payroll_batch_records` creates
     * the batch atomically inside the same DB transaction (never leaving an orphaned empty batch on failure).
     */
    batchId: string | null;
    month: number;
    year: number;
    mode: 'generate' | 'recalculate';
    notes: string | null;
    updateNotes: boolean;
    actorId: string;
    records: PreparedPayrollRecord[];
    pageSize?: number;
    /**
     * Explicit opt-in for degraded non-atomic PostgREST fallback when migration 20260808 is not deployed.
     * Defaults to `process.env.ALLOW_NON_ATOMIC_PAYROLL_FALLBACK === 'true'` (`false` by default — fail closed!).
     */
    allowNonAtomicFallback?: boolean;
}

export interface CommitSingleSalaryParams {
    userId: string;
    month: number;
    year: number;
    actorId: string;
    existingRecordId?: string | null;
    existingRecordStatus?: string | null;
    existingRecordUpdatedAt?: string | null;
    expectedBonusDetails?: any;
    expectedDeductionDetails?: any;
    expectNewRecord?: boolean;
    salaryData: Record<string, any>;
    advanceSnapshot: EmployeeAdvanceSnapshot;
    pageSize?: number;
    /**
     * Explicit opt-in for degraded non-atomic PostgREST fallback when migration 20260808 is not deployed.
     * Defaults to `process.env.ALLOW_NON_ATOMIC_PAYROLL_FALLBACK === 'true'` (`false` by default — fail closed!).
     */
    allowNonAtomicFallback?: boolean;
}

export interface KpiSalaryPushUpdate {
    kpi_monthly_id: string;
    user_id: string;
    policy_id: string;
    expected_kpi_updated_at?: string | null;
    assignment_id?: string | null;
    expected_assignment_updated_at?: string | null;
    assignment_type: 'primary' | 'secondary';
    policy_code?: string | null;
    total_score: number;
    rank?: string | null;
    kpi_bonus_amount: number;
    kpi_penalty_amount: number;
    kpi_commission_factor: number;
}

export interface CreateEmployeeKpiAssignmentParams {
    employeeId: string;
    policyId: string;
    assignmentType: 'primary' | 'secondary';
    compensationBucket: string;
    effectiveFrom?: string | null;
    assignedBy?: string | null;
}

export const VALID_KPI_COMPENSATION_BUCKETS = new Set([
    'teamlead_sale',
    'teamlead_tech',
    'manager_store',
    'marketing',
    'sale_personal',
    'technician_personal',
    'general',
]);

export interface BatchCreateEmployeeKpiAssignmentItem {
    employee_id: string;
    policy_id: string;
    assignment_type: 'primary' | 'secondary';
    compensation_bucket?: string | null;
    effective_from?: string | null;
}

export interface KpiAssignmentIdempotencyStatus {
    found: boolean;
    status?: 'committed' | 'fenced';
    idempotencyKey?: string;
    requestHash?: string;
    responsePayload?: {
        results?: Array<Record<string, any>>;
        removed_ids?: string[];
    };
    createdAt?: string;
}

export interface KpiAssignmentFenceResult {
    outcome: 'committed' | 'fenced';
    idempotencyKey: string;
    requestHash?: string;
    responsePayload?: {
        results?: Array<Record<string, any>>;
        removed_ids?: string[];
    };
    createdAt?: string;
}

export function isNonAtomicFallbackAllowed(explicitFlag?: boolean): boolean {
    if (explicitFlag !== undefined) return Boolean(explicitFlag);
    return process.env.ALLOW_NON_ATOMIC_PAYROLL_FALLBACK === 'true';
}

export function isMissingPayrollCommitRpcError(
    rpcErr: { code?: string | null; message?: string | null } | null | undefined,
    functionName = 'commit_payroll_batch_records'
): boolean {
    if (!rpcErr) return false;
    const msg = String(rpcErr.message || '');
    if (rpcErr.code === 'PGRST202' || rpcErr.code === '42883') return true;
    if (msg.includes('Could not find the function')) return true;
    return new RegExp(`function\\s+[^\\n]*${functionName}[^\\n]*does not exist`, 'i').test(msg);
}

function mapPayrollRpcError(rpcErr: { code?: string | null; message?: string | null }): ApiError {
    const msg = String(rpcErr.message || '');
    if (rpcErr.code === '42501' || msg.includes('FORBIDDEN_CALLER_ROLE') || msg.includes('FORBIDDEN_IDEMPOTENCY_OWNER')) {
        if (msg.includes('FORBIDDEN_IDEMPOTENCY_OWNER')) {
            return new ApiError('Không có quyền đối soát hoặc hủy khóa Idempotency-Key của người dùng khác', 403);
        }
        return new ApiError('Không có quyền thực thi hàm giao dịch đồng bộ bảng lương/KPI', 403);
    }
    if (msg.includes('KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING')) {
        return new ApiError(
            'Thiếu hoặc đã tắt trigger đồng bộ phân bổ KPI (trg_kpi_assignments_payroll_sync) cho ghi origin trên bảng employee_kpi_assignments. Không thể đảm bảo an toàn đồng thời — vui lòng chạy lại migration 20260808/20260809.',
            500
        );
    }
    if (msg.includes('KPI_ASSIGNMENT_IDEMPOTENCY_TABLE_MISSING')) {
        return new ApiError(
            'Thiếu bảng lưu khóa idempotency phân bổ KPI (kpi_assignment_idempotency_requests). Vui lòng áp dụng migration 20260809.',
            500
        );
    }
    if (rpcErr.code === '55000' || msg.includes('SALARY_ADVANCE_SYNC_TRIGGER_MISSING')) {
        return new ApiError(
            'Thiếu hoặc đã tắt trigger đồng bộ ứng lương (trg_salary_advances_payroll_sync) cho ghi origin trên bảng salary_advances. Không thể đảm bảo an toàn đồng thời — vui lòng chạy lại migration 20260808.',
            500
        );
    }
    if (msg.includes('INVALID_KPI_ASSIGNMENT_IDEMPOTENCY_KEY')) {
        return new ApiError('Idempotency-Key không hợp lệ (tối đa 255 ký tự)', 400);
    }
    if (msg.includes('DUPLICATE_PRIMARY_IN_KPI_ASSIGNMENT_BATCH')) {
        return new ApiError(
            'Không được gán nhiều chính sách KPI chính (primary) cho cùng một nhân viên trong cùng một yêu cầu',
            400
        );
    }
    if (msg.includes('DUPLICATE_POLICY_IN_KPI_ASSIGNMENT_BATCH')) {
        return new ApiError(
            'Không được lặp lại cùng một cặp nhân viên - chính sách KPI trong cùng một yêu cầu',
            400
        );
    }
    if (msg.includes('INVALID_KPI_ASSIGNMENTS_PAYLOAD')) {
        return new ApiError('Danh sách gán KPI không hợp lệ hoặc thiếu trường bắt buộc', 400);
    }
    if (msg.includes('INVALID_KPI_ASSIGNMENT_TYPE')) {
        return new ApiError('assignment_type phải là primary hoặc secondary', 400);
    }
    if (msg.includes('INVALID_KPI_COMPENSATION_BUCKET')) {
        return new ApiError('compensation_bucket không hợp lệ', 400);
    }
    if (rpcErr.code === '22P02' || rpcErr.code === '22007') {
        return new ApiError('Định dạng mã định danh (UUID/ngày/tham số) không hợp lệ: ' + msg, 400);
    }
    if (msg.includes('KPI_ASSIGNMENT_OPERATION_FENCED')) {
        return new ApiError(
            'Yêu cầu gán KPI trước đó đã bị đóng băng/thay thế bởi thao tác mới hơn (fenced) và không thể ghi lại.',
            409
        );
    }
    if (msg.includes('KPI_ASSIGNMENT_IDEMPOTENCY_CONFLICT')) {
        return new ApiError(
            'Khóa Idempotency-Key đã được sử dụng trước đó với dữ liệu gán KPI khác (xung đột payload). Vui lòng kiểm tra lại hoặc dùng khóa mới cho yêu cầu khác.',
            409
        );
    }
    if (msg.includes('KPI_POLICY_NOT_FOUND')) {
        return new ApiError('Chính sách KPI không tồn tại hoặc không active', 404);
    }
    if (msg.includes('KPI_EMPLOYEE_NOT_FOUND')) {
        return new ApiError('Không tìm thấy nhân viên để gán chính sách KPI', 404);
    }
    if (msg.includes('KPI_ASSIGNMENT_NOT_FOUND')) {
        return new ApiError('Không tìm thấy phân bổ KPI cần gỡ', 404);
    }
    if (msg.includes('SALARY_RECORD_NOT_FOUND')) {
        return new ApiError('Không tìm thấy bản ghi lương cần cập nhật trong bảng lương', 404);
    }
    if (rpcErr.code === 'P0002' || msg.includes('PAYROLL_BATCH_NOT_FOUND')) {
        return new ApiError('Không tìm thấy bảng lương', 404);
    }
    if (rpcErr.code === '23505') {
        return new ApiError(
            'Xung đột phân bổ KPI (nhân viên đã có chính sách KPI trùng hoặc vi phạm ràng buộc duy nhất). Phân bổ KPI chính hiện tại được giữ nguyên.',
            409
        );
    }
    if (msg.includes('PAYROLL_BATCH_PERIOD_MISMATCH')) {
        return new ApiError('Tháng/năm cập nhật không khớp với kỳ của bảng lương', 409);
    }
    if (msg.includes('PAYROLL_BATCH_FINALIZED') || msg.includes('PAYROLL_BATCH_LOCKED')) {
        return new ApiError('Bảng lương đã khóa/duyệt/thanh toán, không thể cập nhật', 409);
    }
    if (msg.includes('SALARY_RECORD_FINALIZED')) {
        return new ApiError('Có phiếu lương đã duyệt/thanh toán/khóa, không thể ghi đè hoặc đặt lại về nháp', 409);
    }
    if (msg.includes('KPI_SOURCE_NOT_LOCKED')) {
        return new ApiError('KPI tháng nguồn không còn ở trạng thái đã khóa (locked). Vui lòng kiểm tra và khóa lại trước khi đẩy sang bảng lương.', 409);
    }
    if (msg.includes('KPI_SOURCE_CONCURRENTLY_MODIFIED')) {
        return new ApiError('Dữ liệu KPI tháng nguồn đã bị chỉnh sửa hoặc thay đổi đồng thời trong lúc đẩy sang bảng lương. Vui lòng tải lại và thử lại.', 409);
    }
    if (msg.includes('KPI_ASSIGNMENT_CONCURRENTLY_MODIFIED')) {
        return new ApiError('Phân bổ chính sách KPI (primary/secondary hoặc trạng thái kích hoạt) đã thay đổi đồng thời. Vui lòng tải lại và thử lại.', 409);
    }
    if (msg.includes('SALARY_RECORD_CONCURRENTLY_MODIFIED')) {
        return new ApiError('Có phiếu lương đã bị chỉnh sửa hoặc xóa đồng thời (thưởng/khấu trừ thủ công, mã phiếu hoặc phiên bản đã thay đổi). Vui lòng tính lại.', 409);
    }
    if (rpcErr.code === '40001' || msg.includes('SALARY_ADVANCE_STATE_CHANGED')) {
        return new ApiError('Dữ liệu ứng lương đã thay đổi đồng thời trong lúc lưu bảng lương. Vui lòng tính lại.', 409);
    }
    if (msg.includes('SALARY_RECORD_UPDATE_FAILED')) {
        return new ApiError('Không thể cập nhật bản ghi lương (bản ghi bị xóa hoặc thay đổi trạng thái đồng thời)', 409);
    }
    return new ApiError('Lỗi lưu đồng bộ bảng lương: ' + msg, 500);
}

/**
 * Build an EmployeeAdvanceSnapshot from Phase 1 salary_advances rows (approved + deducted).
 * Re-running generate, recalculate, or single-employee calculate preserves already-deducted advances
 * in expectedTotal while marking ONLY currently approved advance IDs for transition to deducted.
 */
export function buildEmployeeAdvanceSnapshot(
    rows: Array<{ id: string; amount: number | string | null; status: string | null }>
): EmployeeAdvanceSnapshot {
    const approved: AdvanceSnapshotItem[] = [];
    const deducted: AdvanceSnapshotItem[] = [];
    let expectedTotal = 0;

    for (const row of rows || []) {
        const status = String(row.status || '').trim().toLowerCase();
        const amount = Number(row.amount) || 0;
        if (status === 'approved') {
            approved.push({ id: row.id, amount });
            expectedTotal += amount;
        } else if (status === 'deducted') {
            deducted.push({ id: row.id, amount });
            expectedTotal += amount;
        }
    }

    approved.sort((a, b) => a.id.localeCompare(b.id));
    deducted.sort((a, b) => a.id.localeCompare(b.id));

    return { approved, deducted, expectedTotal };
}

/**
 * Strictly validate that live salary_advances rows for an employee match the Phase 1 snapshot
 * (exact IDs, exact statuses, exact per-row amounts, and exact total).
 * Throws 409 Conflict if any advance was concurrently approved, cancelled, modified, or un-deducted.
 */
export function validateAdvanceSnapshotMatchesLive(
    userId: string,
    snapshot: EmployeeAdvanceSnapshot,
    liveRowsForUser: Array<{ id: string; amount: number | string | null; status: string | null }>,
    options: { afterDeduction?: boolean } = {}
): void {
    const expectedApprovedMap = new Map<string, number>();
    const expectedDeductedMap = new Map<string, number>();

    if (options.afterDeduction) {
        for (const item of snapshot.approved) expectedDeductedMap.set(item.id, item.amount);
        for (const item of snapshot.deducted) expectedDeductedMap.set(item.id, item.amount);
    } else {
        for (const item of snapshot.approved) expectedApprovedMap.set(item.id, item.amount);
        for (const item of snapshot.deducted) expectedDeductedMap.set(item.id, item.amount);
    }

    const liveApproved: Array<{ id: string; amount: number }> = [];
    const liveDeducted: Array<{ id: string; amount: number }> = [];
    let liveTotal = 0;

    for (const row of liveRowsForUser || []) {
        const st = String(row.status || '').trim().toLowerCase();
        const amt = Number(row.amount) || 0;
        if (st === 'approved') {
            liveApproved.push({ id: row.id, amount: amt });
            liveTotal += amt;
        } else if (st === 'deducted') {
            liveDeducted.push({ id: row.id, amount: amt });
            liveTotal += amt;
        }
    }

    const fail = (reason: string): never => {
        throw new ApiError(
            `Dữ liệu ứng lương của nhân viên (${userId}) đã thay đổi trong lúc tính lương (${reason}). Vui lòng tính lại bảng lương để tránh lệch khấu trừ.`,
            409
        );
    };

    if (liveApproved.length !== expectedApprovedMap.size) {
        fail(`số phiếu ứng lương trạng thái approved thay đổi (${expectedApprovedMap.size} -> ${liveApproved.length})`);
    }
    if (liveDeducted.length !== expectedDeductedMap.size) {
        fail(`số phiếu ứng lương trạng thái deducted thay đổi (${expectedDeductedMap.size} -> ${liveDeducted.length})`);
    }
    if (Math.abs(liveTotal - snapshot.expectedTotal) > 0.01) {
        fail(`tổng ứng lương thay đổi (${snapshot.expectedTotal} -> ${liveTotal})`);
    }

    for (const item of liveApproved) {
        const expAmt = expectedApprovedMap.get(item.id);
        if (expAmt === undefined || Math.abs(expAmt - item.amount) > 0.01) {
            fail(`phiếu ứng lương approved ${item.id} không khớp số tiền/mã phiếu`);
        }
    }
    for (const item of liveDeducted) {
        const expAmt = expectedDeductedMap.get(item.id);
        if (expAmt === undefined || Math.abs(expAmt - item.amount) > 0.01) {
            fail(`phiếu ứng lương deducted ${item.id} không khớp số tiền/mã phiếu`);
        }
    }
}

async function checkLivePayrollBatchSafeForRollback(
    supabase: SupabaseClient,
    batchId: string
): Promise<{ safe: boolean; reason?: string }> {
    const { data: liveBatch, error } = await supabase
        .from('payroll_batches')
        .select('status')
        .eq('id', batchId)
        .maybeSingle();
    if (error) {
        return {
            safe: false,
            reason: `Refused rollback because live payroll_batch(${batchId}) status check failed: ${error.message}`,
        };
    }
    if (liveBatch && isFinalizedPayrollBatchStatus(liveBatch.status)) {
        return {
            safe: false,
            reason: `Refused rollback because parent payroll_batch(${batchId}) was concurrently finalized ("${liveBatch.status}") — preserving records and deducted advances`,
        };
    }
    return { safe: true };
}

/**
 * Commit all prepared payroll batch records, exact validated salary_advances, batch notes, and totals.
 *
 * Security & Atomicity policy:
 *   - Requires transactional PostgreSQL RPC `commit_payroll_batch_records` (migration 20260808) by default;
 *     fails closed with 503 if the RPC is missing unless `allowNonAtomicFallback` /
 *     `ALLOW_NON_ATOMIC_PAYROLL_FALLBACK=true` is explicitly enabled.
 *   - Serialized inside `withPayrollAdvanceSyncLock` for both RPC and opt-in fallback paths.
 *   - Opt-in fallback rollback enforces Step 0 parent-batch finalization check + exact `updated_at` CAS on
 *     every rollback write so rollback never overwrites concurrently finalized records OR concurrent draft edits.
 */
export async function commitPayrollBatchChanges(
    supabase: SupabaseClient,
    params: CommitPayrollBatchParams
): Promise<{ usedRpc: boolean; batchId: string; batch?: Record<string, any> }> {
    const { batchId, month, year, mode, notes, updateNotes, actorId, records, pageSize, allowNonAtomicFallback } = params;
    const batchUserIds = records.map((r) => r.user_id);

    if (mode === 'recalculate' && !batchId) {
        throw new ApiError('Thiếu mã bảng lương cần tính lại', 400);
    }

    for (const rec of records) {
        if (isFinalizedSalaryRecordStatus(rec.existing_record_status)) {
            throw new ApiError(
                `Phiếu lương của nhân viên (${rec.user_id}) đã ở trạng thái "${rec.existing_record_status}" (đã chốt/duyệt/thanh toán), không thể ghi đè.`,
                409
            );
        }
    }

    return withPayrollAdvanceSyncLock(async () => {
        // 1. Try atomic PostgreSQL RPC first (creates batch inside the same transaction when batchId is null in generate mode!)
        const rpcRecordsPayload = records.map((r) => {
            const payload: Record<string, any> = {
                ...r.salaryData,
                user_id: r.user_id,
            };
            if (r.expect_new_record !== undefined) payload.expect_new_record = r.expect_new_record;
            if (r.existing_record_id !== undefined) payload.expected_record_id = r.existing_record_id;
            if (r.existing_record_updated_at !== undefined) payload.expected_updated_at = r.existing_record_updated_at;
            if (r.expected_bonus_details !== undefined) payload.expected_bonus_details = r.expected_bonus_details;
            if (r.expected_deduction_details !== undefined) payload.expected_deduction_details = r.expected_deduction_details;
            return payload;
        });
        const rpcAdvanceSnapshots = records.map((r) => ({
            user_id: r.user_id,
            approved: r.advanceSnapshot.approved,
            deducted: r.advanceSnapshot.deducted,
            expected_total: r.advanceSnapshot.expectedTotal,
        }));

        const { data: rpcData, error: rpcErr } = await supabase.rpc('commit_payroll_batch_records', {
            p_batch_id: batchId,
            p_month: month,
            p_year: year,
            p_mode: mode,
            p_notes: notes,
            p_update_notes: updateNotes,
            p_actor_id: actorId,
            p_records: rpcRecordsPayload,
            p_advance_snapshots: rpcAdvanceSnapshots,
        });

        if (!rpcErr && rpcData) {
            const committedBatchId = String(rpcData?.batch?.id || batchId || '');
            return { usedRpc: true, batchId: committedBatchId, batch: rpcData?.batch };
        }

        if (rpcErr && !isMissingPayrollCommitRpcError(rpcErr, 'commit_payroll_batch_records')) {
            throw mapPayrollRpcError(rpcErr);
        }

        if (!isNonAtomicFallbackAllowed(allowNonAtomicFallback)) {
            throw new ApiError(
                'Thiếu hàm giao dịch cơ sở dữ liệu commit_payroll_batch_records (migration 20260808). Hệ thống từ chối lưu không giao dịch để đảm bảo tính toàn vẹn đồng thời — vui lòng áp dụng migration 20260808.',
                503
            );
        }

        // 2. Explicit opt-in degraded fallback (non-ACID across multi-process / hard crashes)
        let resolvedBatchId = batchId;
        let batchSnapshot: Record<string, any> | null = null;
        let createdBatchInFallback = false;

        if (resolvedBatchId) {
            const { data: snap, error: batchSnapErr } = await supabase
                .from('payroll_batches')
                .select('*')
                .eq('id', resolvedBatchId)
                .single();
            if (batchSnapErr || !snap) {
                throw new ApiError('Lỗi đọc snapshot bảng lương trước khi lưu: ' + (batchSnapErr?.message || 'not found'), 500);
            }
            batchSnapshot = snap;
        } else {
            const { data: existingForPeriod, error: existingPeriodErr } = await supabase
                .from('payroll_batches')
                .select('*')
                .eq('month', month)
                .eq('year', year)
                .maybeSingle();
            if (existingPeriodErr) {
                throw new ApiError('Lỗi kiểm tra bảng lương hiện có: ' + existingPeriodErr.message, 500);
            }
            if (existingForPeriod) {
                batchSnapshot = existingForPeriod;
                resolvedBatchId = existingForPeriod.id;
            } else {
                const lastDay = new Date(year, month, 0).getDate();
                const workPeriodStart = `${year}-${String(month).padStart(2, '0')}-01`;
                const workPeriodEnd = `${year}-${String(month).padStart(2, '0')}-${lastDay}`;
                const { data: createdBatch, error: createErr } = await supabase
                    .from('payroll_batches')
                    .insert({
                        code: '',
                        name: `Bảng lương tháng ${month}/${year}`,
                        month,
                        year,
                        pay_period: 'Hàng tháng',
                        work_period_start: workPeriodStart,
                        work_period_end: workPeriodEnd,
                        status: 'pending',
                        scope: 'Tất cả nhân viên',
                        notes: updateNotes ? notes : null,
                        created_by: actorId || null,
                    })
                    .select('*')
                    .single();
                if (createErr || !createdBatch?.id) {
                    throw new ApiError('Lỗi tạo bảng lương trong fallback: ' + (createErr?.message || 'no id returned'), 500);
                }
                batchSnapshot = createdBatch;
                resolvedBatchId = createdBatch.id;
                createdBatchInFallback = true;
            }
        }

        if (!resolvedBatchId || !batchSnapshot) {
            throw new ApiError('Không xác định được bảng lương để lưu', 500);
        }
        const activeBatchId: string = resolvedBatchId;
        const activeBatchSnapshot: Record<string, any> = batchSnapshot;

        if (Number(activeBatchSnapshot.month) !== Number(month) || Number(activeBatchSnapshot.year) !== Number(year)) {
            throw new ApiError('Tháng/năm cập nhật không khớp với kỳ của bảng lương', 409);
        }
        if (isFinalizedPayrollBatchStatus(activeBatchSnapshot.status)) {
            throw new ApiError(`Bảng lương đang ở trạng thái "${activeBatchSnapshot.status}", không thể cập nhật`, 409);
        }

        for (const rec of records) {
            if (mode === 'generate') {
                rec.salaryData.payroll_batch_id = activeBatchId;
            }
        }

        const existingRecordSnapById = new Map<string, Record<string, any>>();
        const existingRecordSnapByUserId = new Map<string, Record<string, any>>();
        if (batchUserIds.length > 0) {
            const recSnaps = await queryInChunksPaginated<Record<string, any>>(
                batchUserIds,
                DEFAULT_IN_CHUNK_SIZE,
                async (chunk, from, to) => {
                    let q = supabase.from('salary_records').select('*').in('user_id', chunk);
                    if (mode === 'generate') {
                        q = q.eq('month', month).eq('year', year);
                    } else {
                        q = q.eq('payroll_batch_id', activeBatchId);
                    }
                    const res = await q.order('id', { ascending: true }).range(from, to);
                    return {
                        data: res.data as Record<string, any>[] | null,
                        error: res.error,
                    };
                },
                'Lỗi đọc snapshot bản ghi lương trước khi lưu',
                { pageSize }
            );
            for (const row of recSnaps) {
                if (isFinalizedSalaryRecordStatus(row.status)) {
                    throw new ApiError(
                        `Phiếu lương của nhân viên (${row.user_id}) đã ở trạng thái "${row.status}", không thể ghi đè hoặc đặt lại về nháp.`,
                        409
                    );
                }
                existingRecordSnapById.set(row.id, row);
                existingRecordSnapByUserId.set(row.user_id, row);
            }
        }

        // Validate Phase 1 optimistic identity / microsecond-version / manual-detail snapshots BEFORE any write
        for (const rec of records) {
            const liveRow = existingRecordSnapByUserId.get(rec.user_id) || null;
            validateSalaryRecordSnapshotMatchesLive(
                rec.user_id,
                {
                    expectNewRecord: rec.expect_new_record,
                    expectedRecordId: rec.existing_record_id,
                    expectedUpdatedAt: rec.existing_record_updated_at,
                    expectedBonusDetails: rec.expected_bonus_details,
                    expectedDeductionDetails: rec.expected_deduction_details,
                },
                liveRow
            );
        }

        let advancesTableAvailable = true;
        const fetchLiveAdvancesByUser = async (): Promise<Map<string, LiveSalaryAdvanceRow[]>> => {
            const byUser = new Map<string, LiveSalaryAdvanceRow[]>();
            if (batchUserIds.length === 0) return byUser;

            const liveAdvRows = await queryInChunksPaginated<LiveSalaryAdvanceRow>(
                batchUserIds,
                DEFAULT_IN_CHUNK_SIZE,
                async (chunk, from, to) => {
                    const res = await supabase
                        .from('salary_advances')
                        .select('id, user_id, amount, status')
                        .in('user_id', chunk)
                        .eq('month', month)
                        .eq('year', year)
                        .in('status', ['approved', 'deducted'])
                        .order('id', { ascending: true })
                        .range(from, to);
                    if (res.error && isMissingRelationError(res.error)) {
                        advancesTableAvailable = false;
                        return { data: [], error: null };
                    }
                    return {
                        data: res.data as LiveSalaryAdvanceRow[] | null,
                        error: res.error,
                    };
                },
                'Lỗi kiểm tra danh sách ứng lương trước khi khấu trừ',
                { pageSize }
            );

            for (const row of liveAdvRows) {
                const list = byUser.get(row.user_id) || [];
                list.push(row);
                byUser.set(row.user_id, list);
            }
            return byUser;
        };

        const liveAdvancesBefore = await fetchLiveAdvancesByUser();
        const expectedApprovedIdsAll: string[] = [];
        const advanceIdToUserId = new Map<string, string>();
        if (advancesTableAvailable) {
            for (const rec of records) {
                validateAdvanceSnapshotMatchesLive(
                    rec.user_id,
                    rec.advanceSnapshot,
                    liveAdvancesBefore.get(rec.user_id) || [],
                    { afterDeduction: false }
                );
                for (const item of rec.advanceSnapshot.approved) {
                    expectedApprovedIdsAll.push(item.id);
                    advanceIdToUserId.set(item.id, rec.user_id);
                }
            }
        }

        const insertedRecordIds: string[] = [];
        const updatedRecordIds: string[] = [];
        const userIdByRecordId = new Map<string, string>();
        const writtenUpdatedAtByRecordId = new Map<string, string | null>();
        const deductedAdvancesByUser = new Map<string, string[]>();
        let batchRowUpdated = false;
        let writtenBatchUpdatedAt: string | null = null;
        const nowIso = new Date().toISOString();

        try {
            for (const rec of records) {
                if (mode === 'generate') {
                    const liveExisting = existingRecordSnapByUserId.get(rec.user_id);
                    const targetId = liveExisting?.id || rec.existing_record_id || null;
                    if (targetId) {
                        const { status: _ignoredDraftStatus, ...safeUpdateData } = rec.salaryData;
                        let updQuery = supabase
                            .from('salary_records')
                            .update({
                                ...safeUpdateData,
                                status: liveExisting?.status || 'draft',
                                updated_at: nowIso,
                            })
                            .eq('id', targetId)
                            .or(NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER);
                        if (liveExisting && 'updated_at' in liveExisting) {
                            updQuery =
                                liveExisting.updated_at === null
                                    ? updQuery.is('updated_at', null)
                                    : updQuery.eq('updated_at', liveExisting.updated_at);
                        }
                        const { data: updatedRows, error: updErr } = await updQuery.select('id, updated_at');
                        if (updErr) {
                            throw new ApiError(`Lỗi cập nhật bản ghi lương (${rec.user_id}): ${updErr.message}`, 500);
                        }
                        if (!updatedRows || updatedRows.length !== 1) {
                            throw new ApiError(
                                `Không thể cập nhật bản ghi lương của nhân viên (${rec.user_id}): bản ghi đã bị chốt/thanh toán, chỉnh sửa đồng thời, hoặc không còn tồn tại.`,
                                409
                            );
                        }
                        updatedRecordIds.push(targetId);
                        userIdByRecordId.set(targetId, rec.user_id);
                        if ('updated_at' in updatedRows[0]) {
                            writtenUpdatedAtByRecordId.set(targetId, updatedRows[0].updated_at ?? nowIso);
                        }
                    } else {
                        const { data: inserted, error: insErr } = await supabase
                            .from('salary_records')
                            .insert({ ...rec.salaryData, updated_at: nowIso, created_by: actorId })
                            .select('id, updated_at')
                            .single();
                        if (insErr || !inserted?.id) {
                            throw new ApiError(`Lỗi tạo bản ghi lương (${rec.user_id}): ${insErr?.message || 'no id returned'}`, 500);
                        }
                        insertedRecordIds.push(inserted.id);
                        userIdByRecordId.set(inserted.id, rec.user_id);
                        if ('updated_at' in inserted) {
                            writtenUpdatedAtByRecordId.set(inserted.id, inserted.updated_at ?? nowIso);
                        }
                    }
                } else {
                    const liveExisting = existingRecordSnapByUserId.get(rec.user_id);
                    let updQuery = supabase
                        .from('salary_records')
                        .update({ ...rec.salaryData, updated_at: nowIso })
                        .eq('user_id', rec.user_id)
                        .eq('payroll_batch_id', activeBatchId)
                        .or(NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER);
                    if (liveExisting && 'updated_at' in liveExisting) {
                        updQuery =
                            liveExisting.updated_at === null
                                ? updQuery.is('updated_at', null)
                                : updQuery.eq('updated_at', liveExisting.updated_at);
                    }
                    const { data: updatedRows, error: updErr } = await updQuery.select('id, updated_at');
                    if (updErr) {
                        throw new ApiError(`Lỗi cập nhật lại bản ghi lương (${rec.user_id}): ${updErr.message}`, 500);
                    }
                    if (!updatedRows || updatedRows.length !== 1) {
                        throw new ApiError(
                            `Không tìm thấy hoặc không thể cập nhật phiếu lương của nhân viên (${rec.user_id}) trong bảng lương (phiếu đã bị xóa, chỉnh sửa đồng thời, hoặc đã chốt/thanh toán).`,
                            409
                        );
                    }
                    updatedRecordIds.push(updatedRows[0].id);
                    userIdByRecordId.set(updatedRows[0].id, rec.user_id);
                    if ('updated_at' in updatedRows[0]) {
                        writtenUpdatedAtByRecordId.set(updatedRows[0].id, updatedRows[0].updated_at ?? nowIso);
                    }
                }
            }

            if (advancesTableAvailable && expectedApprovedIdsAll.length > 0) {
                for (let i = 0; i < expectedApprovedIdsAll.length; i += DEFAULT_IN_CHUNK_SIZE) {
                    const chunk = expectedApprovedIdsAll.slice(i, i + DEFAULT_IN_CHUNK_SIZE);
                    const { data: updatedAdvRows, error: advUpdErr } = await supabase
                        .from('salary_advances')
                        .update({ status: 'deducted', deducted_at: nowIso })
                        .in('id', chunk)
                        .eq('status', 'approved')
                        .select('id, amount');
                    if (advUpdErr) {
                        throw new ApiError('Lỗi đánh dấu khấu trừ ứng lương: ' + advUpdErr.message, 500);
                    }
                    const chunkUpdatedIds: string[] = [];
                    for (const row of updatedAdvRows || []) {
                        if (row?.id) {
                            chunkUpdatedIds.push(row.id);
                            const ownerUserId = advanceIdToUserId.get(row.id) || '__unknown__';
                            const list = deductedAdvancesByUser.get(ownerUserId) || [];
                            list.push(row.id);
                            deductedAdvancesByUser.set(ownerUserId, list);
                        }
                    }
                    if (chunkUpdatedIds.length !== chunk.length) {
                        throw new ApiError(
                            'Trạng thái phiếu ứng lương đã thay đổi đồng thời trước khi khấu trừ. Đang hoàn tác để tránh lệch số liệu.',
                            409
                        );
                    }
                }
            }

            if (advancesTableAvailable) {
                const liveAdvancesAfter = await fetchLiveAdvancesByUser();
                for (const rec of records) {
                    validateAdvanceSnapshotMatchesLive(
                        rec.user_id,
                        rec.advanceSnapshot,
                        liveAdvancesAfter.get(rec.user_id) || [],
                        { afterDeduction: true }
                    );
                }
            }

            const safeRecords = await fetchAllPages<{
                gross_salary?: number | null;
                net_salary?: number | null;
                deduction?: number | null;
                status?: string | null;
            }>(
                async (from, to) => {
                    const res = await supabase
                        .from('salary_records')
                        .select('gross_salary, net_salary, deduction, status')
                        .eq('payroll_batch_id', activeBatchId)
                        .order('id', { ascending: true })
                        .range(from, to);
                    return {
                        data: res.data as Array<{
                            gross_salary?: number | null;
                            net_salary?: number | null;
                            deduction?: number | null;
                            status?: string | null;
                        }> | null,
                        error: res.error,
                    };
                },
                { errorPrefix: 'Lỗi tổng hợp số liệu bảng lương', pageSize }
            );

            const totalSalary = safeRecords.reduce((s, r) => s + (Number(r.net_salary) || 0), 0);
            const totalPaid = safeRecords.reduce((s, r) => s + (r.status === 'paid' ? Number(r.net_salary) || 0 : 0), 0);

            const batchUpdatePayload: Record<string, any> = {
                total_salary: totalSalary,
                total_paid: totalPaid,
                total_remaining: totalSalary - totalPaid,
                employee_count: safeRecords.length,
                updated_at: nowIso,
            };
            if (updateNotes) {
                batchUpdatePayload.notes = notes;
            }

            const { data: updatedBatchRows, error: batchUpdErr } = await supabase
                .from('payroll_batches')
                .update(batchUpdatePayload)
                .eq('id', activeBatchId)
                .or(NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER)
                .select('id, updated_at');
            if (batchUpdErr) {
                throw new ApiError('Lỗi cập nhật tổng hợp bảng lương: ' + batchUpdErr.message, 500);
            }
            if (!updatedBatchRows || updatedBatchRows.length !== 1) {
                throw new ApiError('Bảng lương đã bị khóa/duyệt/thanh toán đồng thời trong lúc lưu.', 409);
            }
            batchRowUpdated = true;
            if ('updated_at' in updatedBatchRows[0]) {
                writtenBatchUpdatedAt = updatedBatchRows[0].updated_at ?? nowIso;
            }

            return { usedRpc: false, batchId: activeBatchId };
        } catch (mutationErr) {
            const rollbackSteps: NamedSupabaseStep[] = [];
            const unsafeAdvanceRevertUserIds = new Set<string>();
            let parentBatchBlockedRollbackReason: string | null = null;

            const hasAnyMutationsToRollBack =
                createdBatchInFallback ||
                batchRowUpdated ||
                insertedRecordIds.length > 0 ||
                updatedRecordIds.length > 0 ||
                deductedAdvancesByUser.size > 0;

            // STEP 0: Verify parent payroll_batch was NOT concurrently finalized by another process BEFORE rolling back anything
            if (hasAnyMutationsToRollBack) {
                rollbackSteps.push({
                    label: `verify payroll_batches(${activeBatchId}) not finalized`,
                    run: async () => {
                        const check = await checkLivePayrollBatchSafeForRollback(supabase, activeBatchId);
                        if (!check.safe) {
                            parentBatchBlockedRollbackReason = check.reason || 'parent payroll_batch finalized';
                            return { error: { message: parentBatchBlockedRollbackReason } };
                        }
                        return { error: null };
                    },
                });
            }

            // STEP A: Roll back payroll_batches (if modified and pre-existing), guarded by non-finalized status AND exact written updated_at CAS
            if (batchRowUpdated && !createdBatchInFallback) {
                rollbackSteps.push({
                    label: `payroll_batches(${activeBatchId})`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            return { error: { message: parentBatchBlockedRollbackReason } };
                        }
                        let rbQuery = supabase
                            .from('payroll_batches')
                            .update({
                                notes: activeBatchSnapshot.notes,
                                total_salary: activeBatchSnapshot.total_salary,
                                total_paid: activeBatchSnapshot.total_paid,
                                total_remaining: activeBatchSnapshot.total_remaining,
                                employee_count: activeBatchSnapshot.employee_count,
                                updated_at: activeBatchSnapshot.updated_at,
                            })
                            .eq('id', activeBatchId)
                            .or(NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER);
                        if (writtenBatchUpdatedAt !== null) {
                            rbQuery = rbQuery.eq('updated_at', writtenBatchUpdatedAt);
                        }
                        const { data, error } = await rbQuery.select('id');
                        if (error) {
                            parentBatchBlockedRollbackReason = `payroll_batches rollback error: ${error.message}`;
                            return { error };
                        }
                        if (!data || data.length !== 1) {
                            parentBatchBlockedRollbackReason =
                                'Refused to overwrite concurrently finalized, concurrently modified, or missing payroll_batch during rollback';
                            return { error: { message: parentBatchBlockedRollbackReason } };
                        }
                        return { error: null };
                    },
                });
            }

            // STEP B: Roll back salary_records BEFORE touching salary_advances, with exact written updated_at CAS
            // so rollback NEVER overwrites or deletes a concurrently finalized record OR a concurrent draft edit!
            for (const recId of [...insertedRecordIds].reverse()) {
                const ownerUid = userIdByRecordId.get(recId);
                rollbackSteps.push({
                    label: `delete inserted salary_records(${recId})`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            if (ownerUid) unsafeAdvanceRevertUserIds.add(ownerUid);
                            return {
                                error: {
                                    message: `Skipped deleting inserted salary_records(${recId}): ${parentBatchBlockedRollbackReason}`,
                                },
                            };
                        }
                        let delQuery = supabase
                            .from('salary_records')
                            .delete()
                            .eq('id', recId)
                            .or(NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER);
                        const writtenTs = writtenUpdatedAtByRecordId.get(recId);
                        if (writtenTs !== undefined) {
                            delQuery = writtenTs === null ? delQuery.is('updated_at', null) : delQuery.eq('updated_at', writtenTs);
                        }
                        const { data, error } = await delQuery.select('id');
                        if (error) {
                            if (ownerUid) unsafeAdvanceRevertUserIds.add(ownerUid);
                            return { error };
                        }
                        if (!data || data.length !== 1) {
                            if (ownerUid) unsafeAdvanceRevertUserIds.add(ownerUid);
                            return {
                                error: {
                                    message:
                                        'Refused to delete concurrently finalized, concurrently edited, or missing inserted salary_record during rollback',
                                },
                            };
                        }
                        return { error: null };
                    },
                });
            }

            for (const recId of [...updatedRecordIds].reverse()) {
                const snap = existingRecordSnapById.get(recId);
                const ownerUid = userIdByRecordId.get(recId) || snap?.user_id;
                if (!snap) {
                    if (ownerUid) unsafeAdvanceRevertUserIds.add(ownerUid);
                    continue;
                }
                const { id: _id, ...restoreFields } = snap;
                rollbackSteps.push({
                    label: `restore salary_records(${recId})`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            if (ownerUid) unsafeAdvanceRevertUserIds.add(ownerUid);
                            return {
                                error: {
                                    message: `Skipped restoring salary_records(${recId}): ${parentBatchBlockedRollbackReason}`,
                                },
                            };
                        }
                        let rbQuery = supabase
                            .from('salary_records')
                            .update(restoreFields)
                            .eq('id', recId)
                            .or(NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER);
                        const writtenTs = writtenUpdatedAtByRecordId.get(recId);
                        if (writtenTs !== undefined) {
                            rbQuery = writtenTs === null ? rbQuery.is('updated_at', null) : rbQuery.eq('updated_at', writtenTs);
                        }
                        const { data, error } = await rbQuery.select('id');
                        if (error) {
                            if (ownerUid) unsafeAdvanceRevertUserIds.add(ownerUid);
                            return { error };
                        }
                        if (!data || data.length !== 1) {
                            if (ownerUid) unsafeAdvanceRevertUserIds.add(ownerUid);
                            return {
                                error: {
                                    message:
                                        'Refused to overwrite concurrently finalized, concurrently edited, or missing salary_record during rollback',
                                },
                            };
                        }
                        return { error: null };
                    },
                });
            }

            // STEP C: Re-verify parent batch + live salary_records status, then revert advances ONLY for safe users
            if (deductedAdvancesByUser.size > 0) {
                rollbackSteps.push({
                    label: `salary_advances(${deductedAdvancesByUser.size} users)`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            return {
                                error: {
                                    message: `Refused to re-approve deducted advances because ${parentBatchBlockedRollbackReason}`,
                                },
                            };
                        }
                        const batchRecheck = await checkLivePayrollBatchSafeForRollback(supabase, activeBatchId);
                        if (!batchRecheck.safe) {
                            return {
                                error: {
                                    message: `Refused to re-approve deducted advances: ${batchRecheck.reason}`,
                                },
                            };
                        }

                        const candidateUserIds = Array.from(deductedAdvancesByUser.keys()).filter(
                            (uid) => uid !== '__unknown__' && !unsafeAdvanceRevertUserIds.has(uid)
                        );
                        if (deductedAdvancesByUser.has('__unknown__')) {
                            unsafeAdvanceRevertUserIds.add('__unknown__');
                        }

                        if (candidateUserIds.length > 0) {
                            try {
                                const liveStatusRows = await queryInChunksPaginated<{ user_id: string; status?: string | null }>(
                                    candidateUserIds,
                                    DEFAULT_IN_CHUNK_SIZE,
                                    async (chunk, from, to) => {
                                        let q = supabase.from('salary_records').select('user_id, status').in('user_id', chunk);
                                        if (mode === 'generate') {
                                            q = q.eq('month', month).eq('year', year);
                                        } else {
                                            q = q.eq('payroll_batch_id', activeBatchId);
                                        }
                                        const res = await q.order('id', { ascending: true }).range(from, to);
                                        return {
                                            data: res.data as Array<{ user_id: string; status?: string | null }> | null,
                                            error: res.error,
                                        };
                                    },
                                    'Rollback live salary_records status check failed',
                                    { pageSize }
                                );
                                for (const row of liveStatusRows) {
                                    if (isFinalizedSalaryRecordStatus(row.status)) {
                                        unsafeAdvanceRevertUserIds.add(row.user_id);
                                    }
                                }
                            } catch (statusCheckErr: any) {
                                return {
                                    error: {
                                        message: `Refused to re-approve deducted advances because live salary_records status check failed: ${statusCheckErr?.message || String(statusCheckErr)}`,
                                    },
                                };
                            }
                        }

                        const advErrors: string[] = [];
                        for (const [uid, advIds] of deductedAdvancesByUser.entries()) {
                            if (unsafeAdvanceRevertUserIds.has(uid)) {
                                advErrors.push(
                                    `user(${uid}): Refused to re-approve ${advIds.length} deducted advance(s) because salary_record was concurrently finalized, concurrently edited, or failed rollback (prevents duplicate deduction)`
                                );
                                continue;
                            }
                            for (let i = 0; i < advIds.length; i += DEFAULT_IN_CHUNK_SIZE) {
                                const chunk = advIds.slice(i, i + DEFAULT_IN_CHUNK_SIZE);
                                const { data, error } = await supabase
                                    .from('salary_advances')
                                    .update({ status: 'approved', deducted_at: null })
                                    .in('id', chunk)
                                    .eq('status', 'deducted')
                                    .select('id');
                                if (error) {
                                    advErrors.push(`user(${uid}): ${error.message}`);
                                } else if (!data || data.length !== chunk.length) {
                                    advErrors.push(
                                        `user(${uid}): Expected to revert ${chunk.length} deducted advances, reverted ${data?.length || 0}`
                                    );
                                }
                            }
                        }

                        if (advErrors.length > 0) {
                            return { error: { message: advErrors.join('; ') } };
                        }
                        return { error: null };
                    },
                });
            }

            // STEP D: If this opt-in fallback created an empty batch, delete it only if non-finalized and no salary_records remain
            if (createdBatchInFallback) {
                rollbackSteps.push({
                    label: `delete newly created payroll_batches(${activeBatchId})`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            return {
                                error: {
                                    message: `Skipped deleting newly created payroll_batch: ${parentBatchBlockedRollbackReason}`,
                                },
                            };
                        }
                        const { data: remainingRecs, error: remErr } = await supabase
                            .from('salary_records')
                            .select('id')
                            .eq('payroll_batch_id', activeBatchId)
                            .limit(1);
                        if (remErr) {
                            return { error: remErr };
                        }
                        if (remainingRecs && remainingRecs.length > 0) {
                            return {
                                error: {
                                    message: 'Refused to delete newly created payroll_batch because salary_records still reference it',
                                },
                            };
                        }
                        const { data: deleted, error: delErr } = await supabase
                            .from('payroll_batches')
                            .delete()
                            .eq('id', activeBatchId)
                            .or(NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER)
                            .select('id');
                        if (delErr) return { error: delErr };
                        if (!deleted || deleted.length !== 1) {
                            return {
                                error: {
                                    message: 'Refused to delete concurrently finalized or missing newly created payroll_batch',
                                },
                            };
                        }
                        return { error: null };
                    },
                });
            }

            const rollbackErrors = await runCompensatingRollback('payroll-batches commit', rollbackSteps);
            throw wrapMutationWithRollbackErrors('payroll-batches commit', mutationErr, rollbackErrors);
        }
    });
}

/**
 * Commit a single employee's salary_record + exact validated salary_advances + parent payroll_batch totals
 * (`POST /api/salary/calculate`).
 *
 * Requires transactional RPC `commit_single_salary_record_with_advances` (migration 20260808) by default;
 * fails closed with 503 if unavailable unless `allowNonAtomicFallback` / `ALLOW_NON_ATOMIC_PAYROLL_FALLBACK=true`.
 */
export async function commitSingleSalaryRecordWithAdvances(
    supabase: SupabaseClient,
    params: CommitSingleSalaryParams
): Promise<{ salaryRecordId: string; usedRpc: boolean }> {
    const {
        userId,
        month,
        year,
        actorId,
        existingRecordId,
        existingRecordStatus,
        existingRecordUpdatedAt,
        expectedBonusDetails,
        expectedDeductionDetails,
        expectNewRecord,
        salaryData,
        advanceSnapshot,
        pageSize,
        allowNonAtomicFallback,
    } = params;

    if (isFinalizedSalaryRecordStatus(existingRecordStatus)) {
        throw new ApiError(
            `Phiếu lương của nhân viên (${userId}) đã ở trạng thái "${existingRecordStatus}" (đã chốt/duyệt/thanh toán), không thể ghi đè.`,
            409
        );
    }

    return withPayrollAdvanceSyncLock(async () => {
        // 1. Try atomic PostgreSQL RPC first
        const rpcRecordPayload: Record<string, any> = { ...salaryData };
        if (expectNewRecord !== undefined) rpcRecordPayload.expect_new_record = expectNewRecord;
        if (existingRecordId !== undefined) rpcRecordPayload.expected_record_id = existingRecordId;
        if (existingRecordUpdatedAt !== undefined) rpcRecordPayload.expected_updated_at = existingRecordUpdatedAt;
        if (expectedBonusDetails !== undefined) rpcRecordPayload.expected_bonus_details = expectedBonusDetails;
        if (expectedDeductionDetails !== undefined) rpcRecordPayload.expected_deduction_details = expectedDeductionDetails;

        const { data: rpcData, error: rpcErr } = await supabase.rpc('commit_single_salary_record_with_advances', {
            p_user_id: userId,
            p_month: month,
            p_year: year,
            p_actor_id: actorId,
            p_record: rpcRecordPayload,
            p_advance_snapshot: {
                approved: advanceSnapshot.approved,
                deducted: advanceSnapshot.deducted,
                expected_total: advanceSnapshot.expectedTotal,
            },
        });

        if (!rpcErr && rpcData?.salary_record_id) {
            return { salaryRecordId: String(rpcData.salary_record_id), usedRpc: true };
        }

        if (rpcErr && !isMissingPayrollCommitRpcError(rpcErr, 'commit_single_salary_record_with_advances')) {
            throw mapPayrollRpcError(rpcErr);
        }

        if (!isNonAtomicFallbackAllowed(allowNonAtomicFallback)) {
            throw new ApiError(
                'Thiếu hàm giao dịch cơ sở dữ liệu commit_single_salary_record_with_advances (migration 20260808). Hệ thống từ chối lưu không giao dịch để đảm bảo tính toàn vẹn đồng thời — vui lòng áp dụng migration 20260808.',
                503
            );
        }

        // 2. Explicit opt-in degraded fallback
        const { data: periodBatchSnap, error: batchErr } = await supabase
            .from('payroll_batches')
            .select('*')
            .eq('month', month)
            .eq('year', year)
            .maybeSingle();
        if (batchErr && !isMissingRelationError(batchErr)) {
            throw new ApiError('Lỗi kiểm tra trạng thái bảng lương tháng: ' + batchErr.message, 500);
        }
        if (periodBatchSnap && isFinalizedPayrollBatchStatus(periodBatchSnap.status)) {
            throw new ApiError(
                `Bảng lương tháng ${month}/${year} đã ở trạng thái "${periodBatchSnap.status}", không thể tính lại phiếu lương lẻ.`,
                409
            );
        }

        const { data: existingSnap, error: existingSnapErr } = await supabase
            .from('salary_records')
            .select('*')
            .eq('user_id', userId)
            .eq('month', month)
            .eq('year', year)
            .maybeSingle();
        if (existingSnapErr) {
            if (isMissingRelationError(existingSnapErr)) {
                throw new ApiError('Bảng salary_records chưa được tạo. Vui lòng chạy migration.', 500);
            }
            throw new ApiError('Lỗi đọc phiếu lương hiện có: ' + existingSnapErr.message, 500);
        }
        if (existingSnap && isFinalizedSalaryRecordStatus(existingSnap.status)) {
            throw new ApiError(
                `Phiếu lương của nhân viên (${userId}) đã ở trạng thái "${existingSnap.status}", không thể ghi đè hoặc đặt lại về nháp.`,
                409
            );
        }

        validateSalaryRecordSnapshotMatchesLive(
            userId,
            {
                expectNewRecord,
                expectedRecordId: existingRecordId,
                expectedUpdatedAt: existingRecordUpdatedAt,
                expectedBonusDetails,
                expectedDeductionDetails,
            },
            existingSnap
        );

        const parentBatchId: string | null = existingSnap?.payroll_batch_id || null;
        let parentBatchSnapshot: Record<string, any> | null =
            parentBatchId && periodBatchSnap?.id === parentBatchId ? periodBatchSnap : null;
        if (parentBatchId && !parentBatchSnapshot) {
            const { data: pBatch, error: pBatchErr } = await supabase
                .from('payroll_batches')
                .select('*')
                .eq('id', parentBatchId)
                .maybeSingle();
            if (pBatchErr) {
                throw new ApiError('Lỗi đọc bảng lương cha của phiếu lương: ' + pBatchErr.message, 500);
            }
            if (pBatch && isFinalizedPayrollBatchStatus(pBatch.status)) {
                throw new ApiError(
                    `Bảng lương cha đang ở trạng thái "${pBatch.status}", không thể tính lại phiếu lương lẻ.`,
                    409
                );
            }
            parentBatchSnapshot = pBatch || null;
        }

        let advancesTableAvailable = true;
        const fetchLiveAdvances = async (): Promise<LiveSalaryAdvanceRow[]> => {
            return fetchAllPages<LiveSalaryAdvanceRow>(
                async (from, to) => {
                    const res = await supabase
                        .from('salary_advances')
                        .select('id, user_id, amount, status')
                        .eq('user_id', userId)
                        .eq('month', month)
                        .eq('year', year)
                        .in('status', ['approved', 'deducted'])
                        .order('id', { ascending: true })
                        .range(from, to);
                    if (res.error && isMissingRelationError(res.error)) {
                        advancesTableAvailable = false;
                        return { data: [], error: null };
                    }
                    return { data: res.data as LiveSalaryAdvanceRow[] | null, error: res.error };
                },
                { errorPrefix: 'Lỗi kiểm tra ứng lương trước khi khấu trừ', pageSize }
            );
        };

        const liveBefore = await fetchLiveAdvances();
        const expectedApprovedIds = advanceSnapshot.approved.map((a) => a.id);
        if (advancesTableAvailable) {
            validateAdvanceSnapshotMatchesLive(userId, advanceSnapshot, liveBefore, { afterDeduction: false });
        }

        const nowIso = new Date().toISOString();
        const targetId = existingSnap?.id || existingRecordId || null;
        let committedSalaryId: string | null = null;
        let writtenRecordUpdatedAt: string | null | undefined = undefined;
        let writtenParentBatchUpdatedAt: string | null = null;
        let insertedNewRecord = false;
        let updatedExistingRecord = false;
        let parentBatchRowUpdated = false;
        const deductedAdvanceIds: string[] = [];

        try {
            if (targetId) {
                const { status: _ignoredDraftStatus, ...safeUpdateData } = salaryData;
                let updQuery = supabase
                    .from('salary_records')
                    .update({
                        ...safeUpdateData,
                        status: existingSnap?.status || 'draft',
                        updated_at: nowIso,
                    })
                    .eq('id', targetId)
                    .or(NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER);
                if (existingSnap && 'updated_at' in existingSnap) {
                    updQuery =
                        existingSnap.updated_at === null
                            ? updQuery.is('updated_at', null)
                            : updQuery.eq('updated_at', existingSnap.updated_at);
                }
                const { data: updatedRows, error: updErr } = await updQuery.select('id, updated_at');
                if (updErr) {
                    throw new ApiError('Lỗi khi cập nhật lương: ' + updErr.message, 500);
                }
                if (!updatedRows || updatedRows.length !== 1) {
                    throw new ApiError(
                        `Không thể cập nhật phiếu lương của nhân viên (${userId}): phiếu đã bị chốt/thanh toán, chỉnh sửa đồng thời, hoặc không còn tồn tại.`,
                        409
                    );
                }
                committedSalaryId = targetId;
                updatedExistingRecord = true;
                if ('updated_at' in updatedRows[0]) {
                    writtenRecordUpdatedAt = updatedRows[0].updated_at ?? nowIso;
                }
            } else {
                const { data: inserted, error: insErr } = await supabase
                    .from('salary_records')
                    .insert({ ...salaryData, updated_at: nowIso, created_by: actorId })
                    .select('id, updated_at')
                    .single();
                if (insErr || !inserted?.id) {
                    throw new ApiError('Lỗi khi tạo bản ghi lương: ' + (insErr?.message || 'no id returned'), 500);
                }
                committedSalaryId = inserted.id;
                insertedNewRecord = true;
                if ('updated_at' in inserted) {
                    writtenRecordUpdatedAt = inserted.updated_at ?? nowIso;
                }
            }

            if (advancesTableAvailable && expectedApprovedIds.length > 0) {
                for (let i = 0; i < expectedApprovedIds.length; i += DEFAULT_IN_CHUNK_SIZE) {
                    const chunk = expectedApprovedIds.slice(i, i + DEFAULT_IN_CHUNK_SIZE);
                    const { data: updatedAdvRows, error: advUpdErr } = await supabase
                        .from('salary_advances')
                        .update({
                            status: 'deducted',
                            deducted_at: nowIso,
                            salary_record_id: committedSalaryId,
                        })
                        .in('id', chunk)
                        .eq('status', 'approved')
                        .select('id');
                    if (advUpdErr) {
                        throw new ApiError('Lỗi đánh dấu khấu trừ ứng lương: ' + advUpdErr.message, 500);
                    }
                    const chunkIds = (updatedAdvRows || []).map((r: any) => r?.id).filter(Boolean) as string[];
                    deductedAdvanceIds.push(...chunkIds);
                    if (chunkIds.length !== chunk.length) {
                        throw new ApiError(
                            'Trạng thái phiếu ứng lương đã thay đổi đồng thời trước khi khấu trừ. Vui lòng tính lại.',
                            409
                        );
                    }
                }
            }

            if (advancesTableAvailable) {
                const liveAfter = await fetchLiveAdvances();
                validateAdvanceSnapshotMatchesLive(userId, advanceSnapshot, liveAfter, { afterDeduction: true });
            }

            if (parentBatchId) {
                const batchRecords = await fetchAllPages<{
                    net_salary?: number | null;
                    status?: string | null;
                }>(
                    async (from, to) => {
                        const res = await supabase
                            .from('salary_records')
                            .select('net_salary, status')
                            .eq('payroll_batch_id', parentBatchId)
                            .order('id', { ascending: true })
                            .range(from, to);
                        return {
                            data: res.data as Array<{ net_salary?: number | null; status?: string | null }> | null,
                            error: res.error,
                        };
                    },
                    { errorPrefix: 'Lỗi tổng hợp lại số liệu bảng lương cha', pageSize }
                );
                const totalSalary = batchRecords.reduce((s, r) => s + (Number(r.net_salary) || 0), 0);
                const totalPaid = batchRecords.reduce((s, r) => s + (r.status === 'paid' ? Number(r.net_salary) || 0 : 0), 0);

                const { data: updatedBatchRows, error: batchUpdErr } = await supabase
                    .from('payroll_batches')
                    .update({
                        total_salary: totalSalary,
                        total_paid: totalPaid,
                        total_remaining: totalSalary - totalPaid,
                        employee_count: batchRecords.length,
                        updated_at: nowIso,
                    })
                    .eq('id', parentBatchId)
                    .or(NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER)
                    .select('id, updated_at');
                if (batchUpdErr) {
                    throw new ApiError('Lỗi cập nhật tổng hợp bảng lương cha: ' + batchUpdErr.message, 500);
                }
                if (!updatedBatchRows || updatedBatchRows.length !== 1) {
                    throw new ApiError('Bảng lương cha đã bị khóa/duyệt/thanh toán đồng thời trong lúc lưu phiếu lương.', 409);
                }
                parentBatchRowUpdated = true;
                if ('updated_at' in updatedBatchRows[0]) {
                    writtenParentBatchUpdatedAt = updatedBatchRows[0].updated_at ?? nowIso;
                }
            }

            if (!committedSalaryId) {
                throw new ApiError('Không xác định được mã phiếu lương sau khi lưu', 500);
            }

            return { salaryRecordId: committedSalaryId, usedRpc: false };
        } catch (mutationErr) {
            const rollbackSteps: NamedSupabaseStep[] = [];
            let parentBatchBlockedRollbackReason: string | null = null;
            let salaryRollbackSafeForAdvanceRevert = true;
            const guardBatchId = parentBatchId || periodBatchSnap?.id || null;

            const hasAnyMutationsToRollBack =
                parentBatchRowUpdated || insertedNewRecord || updatedExistingRecord || deductedAdvanceIds.length > 0;

            if (hasAnyMutationsToRollBack && guardBatchId) {
                rollbackSteps.push({
                    label: `verify payroll_batches(${guardBatchId}) not finalized`,
                    run: async () => {
                        const check = await checkLivePayrollBatchSafeForRollback(supabase, guardBatchId);
                        if (!check.safe) {
                            parentBatchBlockedRollbackReason = check.reason || 'parent payroll_batch finalized';
                            salaryRollbackSafeForAdvanceRevert = false;
                            return { error: { message: parentBatchBlockedRollbackReason } };
                        }
                        return { error: null };
                    },
                });
            }

            if (parentBatchRowUpdated && parentBatchId && parentBatchSnapshot) {
                rollbackSteps.push({
                    label: `payroll_batches(${parentBatchId})`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            return { error: { message: parentBatchBlockedRollbackReason } };
                        }
                        let rbQuery = supabase
                            .from('payroll_batches')
                            .update({
                                total_salary: parentBatchSnapshot.total_salary,
                                total_paid: parentBatchSnapshot.total_paid,
                                total_remaining: parentBatchSnapshot.total_remaining,
                                employee_count: parentBatchSnapshot.employee_count,
                                updated_at: parentBatchSnapshot.updated_at,
                            })
                            .eq('id', parentBatchId)
                            .or(NON_FINALIZED_PAYROLL_BATCH_STATUS_OR_FILTER);
                        if (writtenParentBatchUpdatedAt !== null) {
                            rbQuery = rbQuery.eq('updated_at', writtenParentBatchUpdatedAt);
                        }
                        const { data, error } = await rbQuery.select('id');
                        if (error) {
                            parentBatchBlockedRollbackReason = `payroll_batches rollback error: ${error.message}`;
                            salaryRollbackSafeForAdvanceRevert = false;
                            return { error };
                        }
                        if (!data || data.length !== 1) {
                            parentBatchBlockedRollbackReason =
                                'Refused to overwrite concurrently finalized, concurrently modified, or missing payroll_batch during rollback';
                            salaryRollbackSafeForAdvanceRevert = false;
                            return { error: { message: parentBatchBlockedRollbackReason } };
                        }
                        return { error: null };
                    },
                });
            }

            if (insertedNewRecord && committedSalaryId) {
                const recId = committedSalaryId;
                rollbackSteps.push({
                    label: `delete inserted salary_record(${recId})`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            salaryRollbackSafeForAdvanceRevert = false;
                            return { error: { message: `Skipped deleting salary_record(${recId}): ${parentBatchBlockedRollbackReason}` } };
                        }
                        let delQuery = supabase
                            .from('salary_records')
                            .delete()
                            .eq('id', recId)
                            .or(NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER);
                        if (writtenRecordUpdatedAt !== undefined) {
                            delQuery =
                                writtenRecordUpdatedAt === null
                                    ? delQuery.is('updated_at', null)
                                    : delQuery.eq('updated_at', writtenRecordUpdatedAt);
                        }
                        const { data, error } = await delQuery.select('id');
                        if (error) {
                            salaryRollbackSafeForAdvanceRevert = false;
                            return { error };
                        }
                        if (!data || data.length !== 1) {
                            salaryRollbackSafeForAdvanceRevert = false;
                            return {
                                error: {
                                    message:
                                        'Refused to delete concurrently finalized, concurrently edited, or missing inserted salary_record during rollback',
                                },
                            };
                        }
                        return { error: null };
                    },
                });
            } else if (updatedExistingRecord && committedSalaryId && existingSnap) {
                const recId = committedSalaryId;
                const { id: _id, ...restoreFields } = existingSnap;
                rollbackSteps.push({
                    label: `restore salary_record(${recId})`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            salaryRollbackSafeForAdvanceRevert = false;
                            return { error: { message: `Skipped restoring salary_record(${recId}): ${parentBatchBlockedRollbackReason}` } };
                        }
                        let rbQuery = supabase
                            .from('salary_records')
                            .update(restoreFields)
                            .eq('id', recId)
                            .or(NON_FINALIZED_SALARY_RECORD_STATUS_OR_FILTER);
                        if (writtenRecordUpdatedAt !== undefined) {
                            rbQuery =
                                writtenRecordUpdatedAt === null
                                    ? rbQuery.is('updated_at', null)
                                    : rbQuery.eq('updated_at', writtenRecordUpdatedAt);
                        }
                        const { data, error } = await rbQuery.select('id');
                        if (error) {
                            salaryRollbackSafeForAdvanceRevert = false;
                            return { error };
                        }
                        if (!data || data.length !== 1) {
                            salaryRollbackSafeForAdvanceRevert = false;
                            return {
                                error: {
                                    message:
                                        'Refused to overwrite concurrently finalized, concurrently edited, or missing salary_record during rollback',
                                },
                            };
                        }
                        return { error: null };
                    },
                });
            }

            if (deductedAdvanceIds.length > 0) {
                rollbackSteps.push({
                    label: `salary_advances(${deductedAdvanceIds.length} rows)`,
                    run: async () => {
                        if (parentBatchBlockedRollbackReason) {
                            return {
                                error: {
                                    message: `Refused to re-approve ${deductedAdvanceIds.length} deducted advance(s): ${parentBatchBlockedRollbackReason}`,
                                },
                            };
                        }
                        if (!salaryRollbackSafeForAdvanceRevert) {
                            return {
                                error: {
                                    message: `Refused to re-approve ${deductedAdvanceIds.length} deducted advance(s) because salary_record was concurrently finalized, concurrently edited, or failed rollback (prevents duplicate deduction)`,
                                },
                            };
                        }
                        if (guardBatchId) {
                            const batchRecheck = await checkLivePayrollBatchSafeForRollback(supabase, guardBatchId);
                            if (!batchRecheck.safe) {
                                return {
                                    error: {
                                        message: `Refused to re-approve ${deductedAdvanceIds.length} deducted advance(s): ${batchRecheck.reason}`,
                                    },
                                };
                            }
                        }
                        if (committedSalaryId) {
                            const { data: liveRec, error: liveRecErr } = await supabase
                                .from('salary_records')
                                .select('status')
                                .eq('id', committedSalaryId)
                                .maybeSingle();
                            if (liveRecErr) {
                                return {
                                    error: {
                                        message: `Refused to re-approve deducted advances because live salary_record status check failed: ${liveRecErr.message}`,
                                    },
                                };
                            }
                            if (liveRec && isFinalizedSalaryRecordStatus(liveRec.status)) {
                                return {
                                    error: {
                                        message: `Refused to re-approve ${deductedAdvanceIds.length} deducted advance(s) because salary_record is finalized ("${liveRec.status}")`,
                                    },
                                };
                            }
                        }
                        const advErrors: string[] = [];
                        for (let i = 0; i < deductedAdvanceIds.length; i += DEFAULT_IN_CHUNK_SIZE) {
                            const chunk = deductedAdvanceIds.slice(i, i + DEFAULT_IN_CHUNK_SIZE);
                            const { data, error } = await supabase
                                .from('salary_advances')
                                .update({ status: 'approved', deducted_at: null, salary_record_id: null })
                                .in('id', chunk)
                                .eq('status', 'deducted')
                                .select('id');
                            if (error) advErrors.push(error.message);
                            else if (!data || data.length !== chunk.length) {
                                advErrors.push(`Expected to revert ${chunk.length} advances, reverted ${data?.length || 0}`);
                            }
                        }
                        return advErrors.length > 0 ? { error: { message: advErrors.join('; ') } } : { error: null };
                    },
                });
            }

            const rollbackErrors = await runCompensatingRollback('salary calculate commit', rollbackSteps);
            throw wrapMutationWithRollbackErrors('salary calculate commit', mutationErr, rollbackErrors);
        }
    });
}

/**
 * Push one or many locked KPI records into `salary_records` atomically (all-or-nothing) via
 * PostgreSQL RPC `push_kpi_to_salary_records_atomic` (migration 20260808).
 * Fails closed with 503 if the transactional RPC is missing so bulk pushes never partially apply on conflict.
 */
export async function pushKpiToSalaryRecordsAtomic(
    supabase: SupabaseClient,
    params: {
        month: number;
        year: number;
        updates: KpiSalaryPushUpdate[];
    }
): Promise<{ updatedCount: number }> {
    const { month, year, updates } = params;
    if (!updates || updates.length === 0) {
        return { updatedCount: 0 };
    }

    return withPayrollAdvanceSyncLock(async () => {
        const { data: rpcData, error: rpcErr } = await supabase.rpc('push_kpi_to_salary_records_atomic', {
            p_month: month,
            p_year: year,
            p_updates: updates,
        });

        if (!rpcErr && rpcData) {
            return { updatedCount: Number(rpcData.updated_count) || 0 };
        }

        if (rpcErr && isMissingPayrollCommitRpcError(rpcErr, 'push_kpi_to_salary_records_atomic')) {
            throw new ApiError(
                'Thiếu hàm giao dịch cơ sở dữ liệu push_kpi_to_salary_records_atomic (migration 20260808). Hệ thống từ chối đồng bộ KPI không giao dịch để tránh áp dụng dở dang khi xung đột — vui lòng áp dụng migration 20260808.',
                503
            );
        }

        throw mapPayrollRpcError(rpcErr || { message: 'empty rpc response' });
    });
}

/**
 * Atomically create (and, for `primary`, replace) an employee KPI assignment inside a single PostgreSQL
 * transaction via `create_employee_kpi_assignment_atomic` (migration 20260808) under the shared
 * advisory lock `(88202608, 0)`.
 *
 * Guarantees:
 *   - Concurrent KPI pushes never observe a zero-assignment gap during a primary swap.
 *   - If inserting the replacement assignment fails (e.g. unique violation `23505`), PostgreSQL rolls back
 *     deactivation of the existing primary assignment and `users.kpi_policy_id` automatically.
 *   - Fails closed with HTTP 503 if the transactional RPC is missing (no non-atomic PostgREST fallback).
 */
export async function createEmployeeKpiAssignmentAtomic(
    supabase: SupabaseClient,
    params: CreateEmployeeKpiAssignmentParams
): Promise<{ assignment: Record<string, any> }> {
    const { employeeId, policyId, assignmentType, compensationBucket, effectiveFrom, assignedBy } = params;

    return withPayrollAdvanceSyncLock(async () => {
        const { data: rpcData, error: rpcErr } = await supabase.rpc('create_employee_kpi_assignment_atomic', {
            p_employee_id: employeeId,
            p_policy_id: policyId,
            p_assignment_type: assignmentType,
            p_compensation_bucket: compensationBucket,
            p_effective_from: effectiveFrom || new Date().toISOString().split('T')[0],
            p_assigned_by: assignedBy || null,
        });

        if (!rpcErr && rpcData && rpcData.assignment && typeof rpcData.assignment === 'object') {
            return { assignment: rpcData.assignment as Record<string, any> };
        }

        if (rpcErr && isMissingPayrollCommitRpcError(rpcErr, 'create_employee_kpi_assignment_atomic')) {
            throw new ApiError(
                'Thiếu hàm giao dịch cơ sở dữ liệu create_employee_kpi_assignment_atomic (migration 20260808). Hệ thống từ chối gán/thay thế KPI không giao dịch để tránh mất phân bổ KPI chính khi lỗi — vui lòng áp dụng migration 20260808.',
                503
            );
        }

        throw mapPayrollRpcError(rpcErr || { message: 'empty rpc response' });
    });
}

/**
 * Validate and normalize batch KPI assignment items and optional removal IDs up-front before touching the database.
 * Rejects duplicate `primary` assignments for the same employee and duplicate `(employee_id, policy_id)` pairs
 * within a single request so no misleading history or self-deactivation can occur.
 * Keeps `compensation_bucket` as `null` when omitted by the caller so request hashes reflect stable client intent
 * rather than mutable server-derived values from `kpi_policies.code`.
 */
export function normalizeAndValidateKpiAssignmentBatch(
    assignments: BatchCreateEmployeeKpiAssignmentItem[],
    removals: string[] = []
): Array<{
    employee_id: string;
    policy_id: string;
    assignment_type: 'primary' | 'secondary';
    compensation_bucket: string | null;
    effective_from: string | null;
}> {
    if (!Array.isArray(assignments) || !Array.isArray(removals)) {
        throw new ApiError('Danh sách gán hoặc gỡ KPI không hợp lệ', 400);
    }
    if (assignments.length === 0 && removals.length === 0) {
        throw new ApiError('Thiếu danh sách gán (assignments) hoặc danh sách gỡ (removals)', 400);
    }

    const seenPrimaryEmployees = new Set<string>();
    const seenEmployeePolicyPairs = new Set<string>();

    return assignments.map((item, idx) => {
        if (!item || typeof item !== 'object') {
            throw new ApiError(`Mục gán KPI #${idx + 1} không hợp lệ`, 400);
        }
        const employee_id = typeof item.employee_id === 'string' ? item.employee_id.trim() : '';
        const policy_id = typeof item.policy_id === 'string' ? item.policy_id.trim() : '';
        const assignment_type = item.assignment_type ?? 'primary';
        const rawBucket =
            item.compensation_bucket === undefined || item.compensation_bucket === null
                ? null
                : typeof item.compensation_bucket === 'string'
                  ? item.compensation_bucket.trim() || null
                  : '__invalid__';
        const effective_from =
            typeof item.effective_from === 'string' && item.effective_from.trim()
                ? item.effective_from.trim()
                : null;

        if (!employee_id || !policy_id) {
            throw new ApiError(`Mục gán KPI #${idx + 1}: thiếu employee_id hoặc policy_id`, 400);
        }
        if (assignment_type !== 'primary' && assignment_type !== 'secondary') {
            throw new ApiError(`Mục gán KPI #${idx + 1}: assignment_type phải là primary hoặc secondary`, 400);
        }
        if (rawBucket !== null && !VALID_KPI_COMPENSATION_BUCKETS.has(rawBucket)) {
            throw new ApiError(`Mục gán KPI #${idx + 1}: compensation_bucket không hợp lệ`, 400);
        }
        if (assignment_type === 'primary') {
            if (seenPrimaryEmployees.has(employee_id)) {
                throw new ApiError(
                    `Không được gán nhiều chính sách KPI chính (primary) cho cùng một nhân viên (${employee_id}) trong cùng một yêu cầu`,
                    400
                );
            }
            seenPrimaryEmployees.add(employee_id);
        }
        const pairKey = `${employee_id}:${policy_id}`;
        if (seenEmployeePolicyPairs.has(pairKey)) {
            throw new ApiError(
                `Không được lặp lại cùng một cặp nhân viên (${employee_id}) - chính sách KPI (${policy_id}) trong cùng một yêu cầu`,
                400
            );
        }
        seenEmployeePolicyPairs.add(pairKey);

        return {
            employee_id,
            policy_id,
            assignment_type,
            compensation_bucket: rawBucket,
            effective_from,
        };
    });
}

export function normalizeAndValidateKpiAssignmentRemovals(removals: unknown = []): string[] {
    if (!Array.isArray(removals)) {
        throw new ApiError('Danh sách gỡ KPI (removals) phải là mảng', 400);
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (let idx = 0; idx < removals.length; idx++) {
        const raw = removals[idx];
        if (typeof raw !== 'string' || !raw.trim()) {
            throw new ApiError(`Mục gỡ KPI #${idx + 1} không hợp lệ`, 400);
        }
        const trimmed = raw.trim();
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
        }
    }
    return out;
}

/**
 * Compute a deterministic SHA-256 request payload hash for durable KPI assignment batch idempotency.
 * Hashes ONLY stable client intent (`assigned_by`, `assignments` with explicit or `null` `compensation_bucket`
 * and `effective_from`, plus `removals`) — NEVER mutable server-derived values from `kpi_policies.code` or
 * auto-defaulted wall-clock dates — so policy renames/deactivations or midnight retries never trigger false 409s.
 */
export function computeKpiAssignmentBatchRequestHash(params: {
    assignments: Array<{
        employee_id: string;
        policy_id: string;
        assignment_type: 'primary' | 'secondary';
        compensation_bucket: string | null;
        effective_from: string | null;
    }>;
    removals?: string[];
    assignedBy?: string | null;
}): string {
    const canonical = canonicalizeJson({
        assigned_by: params.assignedBy || null,
        assignments: params.assignments,
        removals: params.removals || [],
    });
    return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Read-only lookup of a durable KPI assignment idempotency operation record (used by client outbox
 * reconciliation after reload or post-failure edits to determine whether an ambiguous request committed).
 */
export async function getKpiAssignmentIdempotencyStatus(
    supabase: SupabaseClient,
    params: {
        idempotencyKey: string;
        actorId?: string | null;
    }
): Promise<KpiAssignmentIdempotencyStatus> {
    const trimmed = typeof params.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
    if (!trimmed || trimmed.length > 255) {
        throw new ApiError('Idempotency-Key không hợp lệ (không được để trống và tối đa 255 ký tự)', 400);
    }

    const { data, error } = await supabase
        .from('kpi_assignment_idempotency_requests')
        .select('idempotency_key, status, request_hash, assigned_by, response_payload, created_at')
        .eq('idempotency_key', trimmed)
        .maybeSingle();

    if (error) {
        if (isMissingRelationError(error) || error.code === '42703') {
            throw new ApiError(
                'Thiếu bảng hoặc cột trạng thái kpi_assignment_idempotency_requests (migration 20260809/20260810). Vui lòng áp dụng migration 20260810.',
                503
            );
        }
        throw new ApiError('Lỗi kiểm tra trạng thái Idempotency-Key: ' + error.message, 500);
    }

    if (!data) {
        return { found: false };
    }

    if (data.assigned_by && params.actorId && data.assigned_by !== params.actorId) {
        throw new ApiError('Không có quyền truy cập trạng thái Idempotency-Key của người dùng khác', 403);
    }

    return {
        found: true,
        status: data.status === 'fenced' ? 'fenced' : 'committed',
        idempotencyKey: data.idempotency_key,
        requestHash: data.request_hash,
        responsePayload: (data.response_payload || {}) as {
            results?: Array<Record<string, any>>;
            removed_ids?: string[];
        },
        createdAt: data.created_at,
    };
}

/**
 * Linearizable server-side reconciliation/fencing via `reconcile_or_fence_kpi_assignment_operation_atomic`
 * (migration 20260810) under the shared advisory lock `(88202608, 0)`.
 *
 * Guarantees:
 *   - Serializes directly against any in-flight `create_employee_kpi_assignments_batch_atomic` transaction.
 *   - Either returns `{ outcome: 'committed', responsePayload }` if the original already committed, OR
 *     atomically writes a durable `'fenced'` tombstone so any delayed original can NEVER commit later.
 *   - Fails closed with HTTP 503 if migration 20260810 RPC is missing.
 */
export async function reconcileOrFenceKpiAssignmentOperationAtomic(
    supabase: SupabaseClient,
    params: {
        idempotencyKey: string;
        actorId?: string | null;
    }
): Promise<KpiAssignmentFenceResult> {
    const trimmed = typeof params.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
    if (!trimmed || trimmed.length > 255) {
        throw new ApiError('Idempotency-Key không hợp lệ (không được để trống và tối đa 255 ký tự)', 400);
    }

    return withPayrollAdvanceSyncLock(async () => {
        const { data: rpcData, error: rpcErr } = await supabase.rpc(
            'reconcile_or_fence_kpi_assignment_operation_atomic',
            {
                p_idempotency_key: trimmed,
                p_actor_id: params.actorId || null,
            }
        );

        if (!rpcErr && rpcData && (rpcData.outcome === 'committed' || rpcData.outcome === 'fenced')) {
            return {
                outcome: rpcData.outcome,
                idempotencyKey: String(rpcData.idempotency_key || trimmed),
                requestHash: rpcData.request_hash,
                responsePayload: rpcData.response_payload,
                createdAt: rpcData.created_at,
            };
        }

        if (rpcErr && isMissingPayrollCommitRpcError(rpcErr, 'reconcile_or_fence_kpi_assignment_operation_atomic')) {
            throw new ApiError(
                'Thiếu hàm đối soát/đóng băng giao dịch reconcile_or_fence_kpi_assignment_operation_atomic (migration 20260810). Hệ thống từ chối bỏ qua thao tác cũ chưa chắc chắn — vui lòng áp dụng migration 20260810.',
                503
            );
        }

        throw mapPayrollRpcError(rpcErr || { message: 'empty rpc response' });
    });
}

/**
 * Atomically create/replace and/or remove an entire batch of employee KPI assignments in a SINGLE PostgreSQL
 * transaction via `create_employee_kpi_assignments_batch_atomic` (migration 20260809) under
 * the shared advisory lock `(88202608, 0)`.
 *
 * Guarantees:
 *   - Rejects duplicate primary assignments per employee and duplicate (employee_id, policy_id) pairs up-front.
 *   - Hashes ONLY stable client intent (never mutable `kpi_policies.code` derivations) and checks idempotency
 *     replay INSIDE the RPC BEFORE reading mutable `kpi_policies` or `users`.
 *   - Executes removals (idempotent deactivation) and assignments together atomically (all-or-nothing).
 *   - Fails closed with HTTP 503 if the 5-argument migration 20260809 RPC is missing (no non-atomic fallback).
 */
export async function createEmployeeKpiAssignmentsBatchAtomic(
    supabase: SupabaseClient,
    params: {
        assignments?: BatchCreateEmployeeKpiAssignmentItem[];
        removals?: string[];
        assignedBy?: string | null;
        idempotencyKey?: string | null;
    }
): Promise<{ results: Array<Record<string, any>>; removedIds: string[]; replayed: boolean }> {
    const { assignments = [], removals = [], assignedBy, idempotencyKey } = params;
    const normalizedRemovals = normalizeAndValidateKpiAssignmentRemovals(removals);
    const normalizedPayload = normalizeAndValidateKpiAssignmentBatch(assignments, normalizedRemovals);

    let normalizedIdempotencyKey: string | null = null;
    if (idempotencyKey !== undefined && idempotencyKey !== null) {
        const trimmed = String(idempotencyKey).trim();
        if (!trimmed || trimmed.length > 255) {
            throw new ApiError('Idempotency-Key không hợp lệ (không được để trống và tối đa 255 ký tự)', 400);
        }
        normalizedIdempotencyKey = trimmed;
    }

    const requestHash = normalizedIdempotencyKey
        ? computeKpiAssignmentBatchRequestHash({
              assignments: normalizedPayload,
              removals: normalizedRemovals,
              assignedBy: assignedBy || null,
          })
        : null;

    return withPayrollAdvanceSyncLock(async () => {
        const { data: rpcData, error: rpcErr } = await supabase.rpc('create_employee_kpi_assignments_batch_atomic', {
            p_assignments: normalizedPayload,
            p_assigned_by: assignedBy || null,
            p_idempotency_key: normalizedIdempotencyKey,
            p_request_hash: requestHash,
            p_removals: normalizedRemovals,
        });

        if (!rpcErr && rpcData && Array.isArray(rpcData.results)) {
            return {
                results: rpcData.results as Array<Record<string, any>>,
                removedIds: Array.isArray(rpcData.removed_ids) ? (rpcData.removed_ids as string[]) : [],
                replayed: Boolean(rpcData.replayed),
            };
        }

        if (rpcErr && isMissingPayrollCommitRpcError(rpcErr, 'create_employee_kpi_assignments_batch_atomic')) {
            throw new ApiError(
                'Thiếu hàm giao dịch idempotent create_employee_kpi_assignments_batch_atomic (migration 20260809). Hệ thống từ chối gán/thay thế KPI hàng loạt không giao dịch/không idempotent — vui lòng áp dụng migration 20260809.',
                503
            );
        }

        throw mapPayrollRpcError(rpcErr || { message: 'empty rpc response' });
    });
}
