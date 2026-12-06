import { Router } from 'express';
import { type OrderDiscountSource } from '../utils/orderDiscountHelper.js';
import {
    assertAllPayrollEmployeesSucceeded,
    calculateEmployeeCommissionsForPeriod,
    calculateTechnicianCommissionByKpiPolicy,
    fetchAllPages,
    fetchValidOrdersForCommission,
    isMissingRelationError,
    queryInChunksPaginated,
} from '../utils/commissionCalculator.js';
import {
    buildEmployeeAdvanceSnapshot,
    commitPayrollBatchChanges,
    isFinalizedPayrollBatchStatus,
    isFinalizedSalaryRecordStatus,
    sumManualAdjustmentDetails,
    withPayrollAdvanceSyncLock,
    type PreparedPayrollRecord,
} from '../utils/payrollBatchCommit.js';
import { supabaseAdmin } from '../config/supabase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { authenticate, AuthenticatedRequest, requireAccountant, requireManager } from '../middleware/auth.js';
import { resolveEmployeeKpiForPayroll } from '../utils/kpiPayrollResolver.js';

const router = Router();
const TECH_KPI_COMMISSION_POLICY_MARKER = '[TECH_KPI_COMMISSION_POLICY_V1]';

// ========== Helper: Get last Sunday of a given month ==========
function getLastSundayOfMonth(year: number, month: number): Date {
    // month is 1-based
    const lastDay = new Date(year, month, 0); // last day of the month
    const dayOfWeek = lastDay.getDay(); // 0=Sunday
    const lastSunday = new Date(lastDay);
    lastSunday.setDate(lastDay.getDate() - (dayOfWeek === 0 ? 0 : dayOfWeek));
    return lastSunday;
}

function parseMoneyValue(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
        const cleaned = value.replace(/[^\d]/g, '');
        if (!cleaned) return 0;
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
}

function toNumber(value: unknown, fallback = 0): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

async function resolveSalaryBasis(userId: string, userData: any) {
    let salaryConfig: any = null;
    const { data, error } = await supabaseAdmin
        .from('salary_configs')
        .select('salary_type, base_amount, overtime_enabled, allowance_enabled, allowance_amount, commission_enabled')
        .eq('user_id', userId)
        .maybeSingle();
    if (error) {
        if (!isMissingRelationError(error)) {
            throw new ApiError(`Lỗi đọc cấu hình lương nhân viên (${userId}): ${error.message}`, 500);
        }
    } else {
        salaryConfig = data || null;
    }

    const configuredBase = toNumber(salaryConfig?.base_amount);
    const userBase = toNumber(userData?.base_salary);
    const baseAmount = configuredBase > 0 ? configuredBase : userBase;
    const standardWorkDays = 26;
    const salaryType = salaryConfig?.salary_type || (userData?.hourly_rate ? 'hourly' : 'standard_day');
    const hourlyRate = toNumber(userData?.hourly_rate) || Math.floor(baseAmount / (standardWorkDays * 8));

    return {
        salaryConfig,
        salaryType,
        baseAmount,
        standardWorkDays,
        hourlyRate,
    };
}

async function resolveApprovedAttendanceSalary(params: {
    userId: string;
    startDate: string;
    endDate: string;
    baseAmount: number;
    salaryType: string;
    standardWorkDays: number;
    hourlyRate: number;
    overtimeEnabled: boolean;
}) {
    const { userId, startDate, endDate, baseAmount, salaryType, standardWorkDays, hourlyRate, overtimeEnabled } = params;
    let totalHours = 0;
    let workedDays = 0;
    let overtimeHours = 0;

    const timesheets = await fetchAllPages<{
        check_in?: string | null;
        check_out?: string | null;
        status?: string | null;
        schedule_date?: string | null;
    }>(
        async (from, to) => {
            const res = await supabaseAdmin
                .from('timesheets')
                .select('id, check_in, check_out, status, schedule_date')
                .eq('user_id', userId)
                .eq('status', 'approved')
                .gte('schedule_date', startDate)
                .lte('schedule_date', endDate)
                .order('id', { ascending: true })
                .range(from, to);
            return { data: res.data, error: res.error };
        },
        { errorPrefix: `Lỗi đọc chấm công nhân viên (${userId})`, tolerateMissingTable: true }
    );

    const workedDates = new Set<string>();
    for (const t of timesheets) {
        if (t.schedule_date) workedDates.add(t.schedule_date);
        if (!t.check_in || !t.check_out) continue;
        const hours = (new Date(t.check_out).getTime() - new Date(t.check_in).getTime()) / (1000 * 60 * 60);
        if (!Number.isFinite(hours) || hours <= 0) continue;
        const cappedHours = Math.min(hours, 12);
        totalHours += cappedHours;
        overtimeHours += Math.max(0, cappedHours - 8);
    }
    workedDays = workedDates.size;

    totalHours = Math.round(totalHours * 100) / 100;
    overtimeHours = overtimeEnabled ? Math.round(overtimeHours * 100) / 100 : 0;

    const baseSalary = salaryType === 'hourly'
        ? Math.round(totalHours * hourlyRate)
        : Math.round((baseAmount / standardWorkDays) * workedDays);
    const hourlyWage = Math.round(totalHours * hourlyRate);
    const overtimePay = overtimeEnabled ? Math.round(overtimeHours * hourlyRate * 1.5) : 0;

    return { totalHours, workedDays, overtimeHours, baseSalary, hourlyWage, overtimePay };
}

function setTechKpiPolicyMarker(notes: string | null | undefined, enabled: boolean): string | null {
    const lines = String(notes || '')
        .split('\n')
        .map(s => s.trim())
        .filter(s => s.length > 0 && s !== TECH_KPI_COMMISSION_POLICY_MARKER);

    if (enabled) lines.unshift(TECH_KPI_COMMISSION_POLICY_MARKER);
    if (lines.length === 0) return null;
    return lines.join('\n');
}

function hasTechKpiPolicyMarker(notes: string | null | undefined): boolean {
    return String(notes || '').includes(TECH_KPI_COMMISSION_POLICY_MARKER);
}

function getValidOrderFilter(onlyFullyPaid: boolean): string {
    return onlyFullyPaid
        ? 'payment_status.eq.paid'
        : 'payment_status.eq.paid,status.in.(done,completed,delivered,after_sale)';
}

// ========== Helper: Create or get payroll batch for a month ==========
async function getOrCreatePayrollBatch(
    month: number,
    year: number,
    createdBy?: string,
    options: { rejectFinalized?: boolean } = {}
) {
    // Check if batch already exists
    const { data: existing, error: existingErr } = await supabaseAdmin
        .from('payroll_batches')
        .select('*')
        .eq('month', month)
        .eq('year', year)
        .maybeSingle();

    if (existingErr) {
        throw new ApiError('Lỗi kiểm tra bảng lương hiện có: ' + existingErr.message, 500);
    }

    if (existing) {
        // NEVER auto-unlock a locked/approved/paid batch!
        if (isFinalizedPayrollBatchStatus(existing.status)) {
            if (options.rejectFinalized) {
                throw new ApiError(
                    `Bảng lương tháng ${month}/${year} đã ở trạng thái "${existing.status}" (đã chốt/duyệt/thanh toán), không thể tạo lại hoặc mở khóa tự động.`,
                    409
                );
            }
            return existing;
        }
        return existing;
    }

    // Create new batch
    const lastDay = new Date(year, month, 0).getDate();
    const workPeriodStart = `${year}-${String(month).padStart(2, '0')}-01`;
    const workPeriodEnd = `${year}-${String(month).padStart(2, '0')}-${lastDay}`;

    const { data: batch, error } = await supabaseAdmin
        .from('payroll_batches')
        .insert({
            code: '', // auto-generated via trigger
            name: `Bảng lương tháng ${month}/${year}`,
            month,
            year,
            pay_period: 'Hàng tháng',
            work_period_start: workPeriodStart,
            work_period_end: workPeriodEnd,
            status: 'pending',
            scope: 'Tất cả nhân viên',
            created_by: createdBy || null,
        })
        .select()
        .single();

    if (error) {
        console.error('[PayrollBatch] Error creating batch:', error);
        throw new ApiError('Lỗi khi tạo bảng lương: ' + error.message, 500);
    }

    return batch;
}

// ========== Helper: Recalculate batch totals from salary_records ==========
async function recalculateBatchTotals(batchId: string) {
    const safeRecords = await fetchAllPages<{
        gross_salary?: number | null;
        net_salary?: number | null;
        deduction?: number | null;
        status?: string | null;
    }>(
        async (from, to) => {
            const res = await supabaseAdmin
                .from('salary_records')
                .select('id, gross_salary, net_salary, deduction, status')
                .eq('payroll_batch_id', batchId)
                .order('id', { ascending: true })
                .range(from, to);
            return { data: res.data, error: res.error };
        },
        { errorPrefix: 'Lỗi đọc bản ghi lương để tính tổng bảng lương' }
    );

    const totalSalary = safeRecords.reduce((s, r) => s + (Number(r.net_salary) || 0), 0);
    const totalPaid = safeRecords.reduce((s, r) => s + (r.status === 'paid' ? Number(r.net_salary) || 0 : 0), 0);

    const { error: updateErr } = await supabaseAdmin
        .from('payroll_batches')
        .update({
            total_salary: totalSalary,
            total_paid: totalPaid,
            total_remaining: totalSalary - totalPaid,
            employee_count: safeRecords.length,
        })
        .eq('id', batchId);

    if (updateErr) {
        throw new ApiError('Lỗi cập nhật tổng bảng lương: ' + updateErr.message, 500);
    }
}

// ========================================================================
// ROUTES
// ========================================================================

// GET /api/payroll-batches - List all payroll batches
router.get('/', authenticate, requireAccountant, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { status, month, year } = req.query;

        let query = supabaseAdmin
            .from('payroll_batches')
            .select('*, creator:users!payroll_batches_created_by_fkey(id, name), approver:users!payroll_batches_approved_by_fkey(id, name)')
            .order('year', { ascending: false })
            .order('month', { ascending: false });

        if (status) query = query.eq('status', status);
        if (month) query = query.eq('month', Number(month));
        if (year) query = query.eq('year', Number(year));

        const { data: batches, error } = await query;

        if (error) {
            if (error.code === '42P01' || error.message?.includes('does not exist')) {
                return res.json({ status: 'success', data: { batches: [] } });
            }
            throw new ApiError('Lỗi khi lấy danh sách bảng lương: ' + error.message, 500);
        }

        res.json({ status: 'success', data: { batches: batches || [] } });
    } catch (error) {
        next(error);
    }
});

// GET /api/payroll-batches/:id - Get single batch with salary records
router.get('/:id', authenticate, requireAccountant, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;

        const { data: batch, error } = await supabaseAdmin
            .from('payroll_batches')
            .select('*, creator:users!payroll_batches_created_by_fkey(id, name), approver:users!payroll_batches_approved_by_fkey(id, name)')
            .eq('id', id)
            .single();

        if (error || !batch) throw new ApiError('Không tìm thấy bảng lương', 404);

        // Get salary records for this batch (paginated)
        const records = await fetchAllPages<any>(
            async (from, to) => {
                const res = await supabaseAdmin
                    .from('salary_records')
                    .select(`*, user:users!salary_records_user_id_fkey(id, name, email, avatar, department, role, employee_code)`)
                    .eq('payroll_batch_id', id)
                    .order('created_at', { ascending: false })
                    .order('id', { ascending: true })
                    .range(from, to);
                return { data: res.data, error: res.error };
            },
            { errorPrefix: 'Lỗi khi lấy danh sách phiếu lương trong bảng' }
        );

        res.json({
            status: 'success',
            data: { batch, records },
        });
    } catch (error) {
        next(error);
    }
});

// POST /api/payroll-batches/generate - Generate payroll batch for a month
// This calculates salary for ALL active employees and creates/updates the batch
router.post('/generate', authenticate, requireAccountant, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { month, year, apply_technician_kpi_commission_policy: applyTechKpiPolicyRaw, user_ids: userIdsRaw } = req.body;
        if (!month || !year) throw new ApiError('Thiếu tháng hoặc năm', 400);
        const applyTechKpiPolicy = Boolean(applyTechKpiPolicyRaw);
        const userIds = Array.isArray(userIdsRaw)
            ? userIdsRaw.filter((id: unknown) => typeof id === 'string' && id.length > 0)
            : [];

        // Fail-fast: nếu bảng lương tháng này đã khóa/duyệt/thanh toán, từ chối trước khi tính toán
        const { data: existingBatchCheck, error: existingBatchCheckErr } = await supabaseAdmin
            .from('payroll_batches')
            .select('id, status, notes')
            .eq('month', month)
            .eq('year', year)
            .maybeSingle();
        if (existingBatchCheckErr) {
            throw new ApiError('Lỗi kiểm tra trạng thái bảng lương hiện có: ' + existingBatchCheckErr.message, 500);
        }
        if (existingBatchCheck && isFinalizedPayrollBatchStatus(existingBatchCheck.status)) {
            throw new ApiError(
                `Bảng lương tháng ${month}/${year} đã ở trạng thái "${existingBatchCheck.status}" (đã chốt/duyệt/thanh toán), không thể tạo lại hoặc ghi đè.`,
                409
            );
        }

        // Get active employees (all, or scoped to selected user_ids) BEFORE mutating any batch/records (chunked + paginated!)
        const uniqueRequestedUserIds = Array.from(new Set(userIds));
        const users =
            uniqueRequestedUserIds.length > 0
                ? await queryInChunksPaginated<{ id: string }>(
                      uniqueRequestedUserIds,
                      200,
                      async (chunk, from, to) => {
                          const res = await supabaseAdmin
                              .from('users')
                              .select('id')
                              .eq('status', 'active')
                              .in('id', chunk)
                              .order('id', { ascending: true })
                              .range(from, to);
                          return { data: res.data as Array<{ id: string }> | null, error: res.error };
                      },
                      'Lỗi đọc danh sách nhân viên active'
                  )
                : await fetchAllPages<{ id: string }>(
                      async (from, to) => {
                          const res = await supabaseAdmin
                              .from('users')
                              .select('id')
                              .eq('status', 'active')
                              .order('id', { ascending: true })
                              .range(from, to);
                          return { data: res.data as Array<{ id: string }> | null, error: res.error };
                      },
                      { errorPrefix: 'Lỗi đọc danh sách nhân viên active' }
                  );

        if (users.length === 0) {
            // Pure no-op without DB mutation: never create an empty batch outside the atomic RPC
            return res.json({
                status: 'success',
                data: { batch: existingBatchCheck || null, message: 'Không có nhân viên active' },
                message: 'Không có nhân viên active',
            });
        }

        const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
        const endDate = new Date(year, month, 0).toISOString().split('T')[0];

        // ── PHA 1 (CHỈ ĐỌC & TÍNH TOÁN TRONG BỘ NHỚ — KHÔNG GHI DB TRƯỚC KHI TẤT CẢ NHÂN VIÊN THÀNH CÔNG) ──
        const validOrders = await fetchValidOrdersForCommission(supabaseAdmin, {
            startDate,
            endDate,
            validOrderFilter: getValidOrderFilter(applyTechKpiPolicy),
            onlyFullyPaid: applyTechKpiPolicy,
        });
        const validOrderIds = validOrders.map((o) => o.id);
        const orderById = new Map<string, OrderDiscountSource>(validOrders.map((o) => [o.id, o]));

        const preparedRecords: PreparedPayrollRecord[] = [];
        const failedEmployees: Array<{ userId: string; error: string }> = [];

        for (const user of users) {
            try {
                const { data: userData, error: userFetchErr } = await supabaseAdmin
                    .from('users')
                    .select('id, name, base_salary, hourly_rate, role, commission')
                    .eq('id', user.id)
                    .single();

                if (userFetchErr) {
                    throw new ApiError('Lỗi đọc thông tin nhân viên: ' + userFetchErr.message, 500);
                }
                if (!userData) {
                    throw new ApiError('Không tìm thấy hồ sơ nhân viên', 404);
                }

                // Snapshot existing salary_record identity, version & manual details FIRST (before KPI/commission/advance reads)
                // so any concurrent KPI push, manual edit, or deletion during calculation is detected at commit time!
                const { data: existingRec, error: existingRecErr } = await supabaseAdmin
                    .from('salary_records')
                    .select('id, status, updated_at, bonus_details, deduction_details')
                    .eq('user_id', user.id)
                    .eq('month', month)
                    .eq('year', year)
                    .maybeSingle();

                if (existingRecErr) {
                    throw new ApiError('Lỗi kiểm tra bản ghi lương hiện có: ' + existingRecErr.message, 500);
                }
                if (existingRec && isFinalizedSalaryRecordStatus(existingRec.status)) {
                    throw new ApiError(
                        `Phiếu lương của nhân viên "${userData.name || user.id}" đã ở trạng thái "${existingRec.status}", không thể ghi đè hoặc đặt lại về nháp.`,
                        409
                    );
                }
                const bonusDetails = existingRec?.bonus_details ?? null;
                const deductionDetails = existingRec?.deduction_details ?? null;
                const manualBonus = sumManualAdjustmentDetails(bonusDetails);
                const manualDeduction = sumManualAdjustmentDetails(deductionDetails);

                const salaryBasis = await resolveSalaryBasis(user.id, userData);
                const { salaryConfig, salaryType, baseAmount, standardWorkDays, hourlyRate } = salaryBasis;

                // ── Commission breakdown (đã chống trùng commissions <-> order line items và V1 <-> V2) ──
                let { serviceCommission, productCommission, referralCommission } =
                    await calculateEmployeeCommissionsForPeriod(supabaseAdmin, {
                        userId: user.id,
                        startDate,
                        endDate,
                        validOrders,
                        onlyFullyPaid: applyTechKpiPolicy,
                        defaultTechCommissionRate: Number((userData as any)?.commission) || 0,
                    });

                let totalCommission = (salaryConfig?.commission_enabled === false) ? 0 : serviceCommission + productCommission + referralCommission;

                // ── Timesheets ──
                const attendanceSalary = await resolveApprovedAttendanceSalary({
                    userId: user.id,
                    startDate,
                    endDate,
                    baseAmount,
                    salaryType,
                    standardWorkDays,
                    hourlyRate,
                    overtimeEnabled: !!salaryConfig?.overtime_enabled,
                });
                const { totalHours, overtimeHours, baseSalary, hourlyWage, overtimePay } = attendanceSalary;

                // ── KPI (from kpi_monthly locked records) ──
                const monthKey = `${year}-${String(month).padStart(2, '0')}`;
                const kpiPayroll = await resolveEmployeeKpiForPayroll(user.id, monthKey);
                let kpiAchievement = kpiPayroll.primary.score;
                let kpiBonus = kpiPayroll.primary.bonus;
                let kpiPenalty = kpiPayroll.primary.penalty;
                let kpiFactor = kpiPayroll.primary.commissionFactor;
                const kpiTeamleadBonus = kpiPayroll.teamleadBonus;
                const kpiManagementBonus = kpiPayroll.managementBonus;
                let techServiceFeeTotal: number | null = null;
                let techAccessoryCostTotal: number | null = null;
                let techCommissionFinal: number | null = null;
                let techCommissionPolicyApplied = false;

                if (applyTechKpiPolicy && userData.role === 'technician') {
                    const policyResult = await calculateTechnicianCommissionByKpiPolicy(supabaseAdmin, {
                        userId: user.id,
                        validOrderIds,
                        kpiFactor,
                        orderById,
                    });
                    serviceCommission = policyResult.commissionAmount;
                    productCommission = 0;
                    referralCommission = 0;
                    techServiceFeeTotal = policyResult.totalServiceFee;
                    techAccessoryCostTotal = policyResult.totalAccessoryCost;
                    techCommissionFinal = policyResult.commissionAmount;
                    techCommissionPolicyApplied = true;
                }

                // ── Violations / Rewards (paginated) ──
                let totalRewards = 0, totalViolationAmount = 0;
                const vrRecords = await fetchAllPages<{ type?: string | null; amount?: number | string | null }>(
                    async (from, to) => {
                        const res = await supabaseAdmin
                            .from('violations_rewards')
                            .select('id, type, amount')
                            .eq('user_id', user.id)
                            .eq('month', month)
                            .eq('year', year)
                            .order('id', { ascending: true })
                            .range(from, to);
                        return { data: res.data, error: res.error };
                    },
                    { errorPrefix: 'Lỗi đọc thưởng/phạt nhân viên', tolerateMissingTable: true }
                );
                for (const r of vrRecords) {
                    if (r.type === 'reward') totalRewards += Number(r.amount);
                    else totalViolationAmount += Number(r.amount);
                }

                // ── Advances (paginated; đọc cả approved & deducted để chạy lại generate vẫn giữ đúng khấu trừ đã ứng) ──
                const advances = await fetchAllPages<{ id: string; amount: number | string | null; status: string | null }>(
                    async (from, to) => {
                        const res = await supabaseAdmin
                            .from('salary_advances')
                            .select('id, amount, status')
                            .eq('user_id', user.id)
                            .eq('month', month)
                            .eq('year', year)
                            .in('status', ['approved', 'deducted'])
                            .order('id', { ascending: true })
                            .range(from, to);
                        return { data: res.data, error: res.error };
                    },
                    { errorPrefix: 'Lỗi đọc ứng lương nhân viên', tolerateMissingTable: true }
                );
                const advanceSnapshot = buildEmployeeAdvanceSnapshot(advances);
                const totalAdvances = advanceSnapshot.expectedTotal;

                // ── Final calculation (aligned with salary.ts & recalculate formula, preserving manual adjustments) ──
                totalCommission = (salaryConfig?.commission_enabled === false) ? 0 : serviceCommission + productCommission + referralCommission;
                if (totalCommission > 0 && !(applyTechKpiPolicy && userData.role === 'technician')) {
                    totalCommission = Math.floor(totalCommission * (kpiFactor / 100));
                }
                const allowance = salaryConfig?.allowance_enabled ? toNumber(salaryConfig.allowance_amount) : 0;
                const totalBonus = kpiBonus + totalRewards + kpiTeamleadBonus + kpiManagementBonus + manualBonus + allowance;
                const grossSalary = baseSalary + overtimePay + totalCommission + totalBonus;
                const socialInsurance = 0;
                const healthInsurance = 0;
                const personalTax = 0;
                const totalDeduction = socialInsurance + healthInsurance + personalTax + totalAdvances + totalViolationAmount + kpiPenalty + manualDeduction;
                const netSalary = grossSalary - totalDeduction;

                preparedRecords.push({
                    user_id: user.id,
                    existing_record_id: existingRec?.id || null,
                    existing_record_status: existingRec?.status || null,
                    existing_record_updated_at: existingRec ? (existingRec.updated_at ?? null) : undefined,
                    expected_bonus_details: existingRec ? bonusDetails : undefined,
                    expected_deduction_details: existingRec ? deductionDetails : undefined,
                    expect_new_record: !existingRec,
                    advanceSnapshot,
                    salaryData: {
                        user_id: user.id,
                        month,
                        year,
                        base_salary: baseSalary,
                        hourly_rate: hourlyRate,
                        hourly_wage: hourlyWage,
                        overtime_pay: overtimePay,
                        total_hours: totalHours,
                        overtime_hours: overtimeHours,
                        service_commission: serviceCommission,
                        product_commission: productCommission,
                        referral_commission: referralCommission,
                        commission: totalCommission,
                        tech_service_fee_total: techServiceFeeTotal,
                        tech_accessory_cost_total: techAccessoryCostTotal,
                        tech_commission_final: techCommissionFinal,
                        tech_commission_policy_applied: techCommissionPolicyApplied,
                        kpi_achievement: kpiAchievement,
                        kpi_primary_score: kpiAchievement,
                        kpi_primary_rank: kpiPayroll.primary.rank,
                        kpi_primary_bonus: kpiPayroll.primary.bonus,
                        kpi_primary_penalty: kpiPayroll.primary.penalty,
                        kpi_primary_commission_factor: kpiPayroll.primary.commissionFactor,
                        kpi_secondary_details: kpiPayroll.secondaryDetails.length > 0 ? kpiPayroll.secondaryDetails : null,
                        teamlead_bonus: kpiTeamleadBonus,
                        management_bonus: kpiManagementBonus,
                        bonus: totalBonus,
                        bonus_details: bonusDetails,
                        social_insurance: socialInsurance,
                        health_insurance: healthInsurance,
                        personal_tax: personalTax,
                        advances: totalAdvances,
                        deduction: totalDeduction,
                        deduction_details: deductionDetails,
                        gross_salary: grossSalary,
                        net_salary: netSalary,
                        status: existingRec?.status || 'draft',
                    },
                });
            } catch (e: any) {
                console.error(`[PayrollBatch] Error calculating for user ${user.id}:`, e);
                if (e instanceof ApiError && e.statusCode === 409) {
                    throw e;
                }
                failedEmployees.push({ userId: user.id, error: e?.message || String(e) });
            }
        }

        // Fail TRƯỚC KHI ghi bất kỳ bản ghi lương / ứng lương / bảng lương nào nếu có bất kỳ nhân viên nào lỗi
        assertAllPayrollEmployeesSucceeded(users.length, failedEmployees, 'Tạo bảng lương');

        // ── PHA 2 (COMMIT ĐỒNG BỘ — TẠO/CẬP NHẬT BẢNG LƯƠNG TRONG CÙNG GIAO DỊCH RPC, KHÔNG TẠO BẢNG RỖNG TRƯỚC KHI RPC CHẠY) ──
        const existingNotes = (existingBatchCheck as any)?.notes ?? null;
        const desiredNotes = setTechKpiPolicyMarker(existingNotes, applyTechKpiPolicy);
        const shouldUpdateNotes = !existingBatchCheck || (existingNotes || null) !== desiredNotes;

        const commitResult = await commitPayrollBatchChanges(supabaseAdmin, {
            batchId: existingBatchCheck?.id || null,
            month,
            year,
            mode: 'generate',
            notes: desiredNotes,
            updateNotes: shouldUpdateNotes,
            actorId: req.user!.id,
            records: preparedRecords,
        });

        const committedBatchId = commitResult.batchId;
        let updatedBatch: any = commitResult.batch || null;
        if (!updatedBatch) {
            const { data: fetchedBatch, error: updatedBatchErr } = await supabaseAdmin
                .from('payroll_batches')
                .select('*')
                .eq('id', committedBatchId)
                .single();

            if (updatedBatchErr || !fetchedBatch) {
                throw new ApiError('Lỗi đọc lại bảng lương sau khi tạo: ' + (updatedBatchErr?.message || ''), 500);
            }
            updatedBatch = fetchedBatch;
        }

        res.json({
            status: 'success',
            data: { batch: updatedBatch },
            message: `Đã tạo bảng lương tháng ${month}/${year} cho ${users.length} nhân viên`,
        });
    } catch (error) {
        next(error);
    }
});

// PATCH /api/payroll-batches/:id/status - Update batch status
router.patch('/:id/status', authenticate, requireManager, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        const updateData: Record<string, any> = { status };
        if (status === 'approved') {
            updateData.approved_by = req.user!.id;
            updateData.approved_at = new Date().toISOString();
        }

        const batch = await withPayrollAdvanceSyncLock(async () => {
            const { data, error } = await supabaseAdmin
                .from('payroll_batches')
                .update(updateData)
                .eq('id', id)
                .select()
                .single();

            if (error) throw new ApiError('Lỗi khi cập nhật trạng thái: ' + error.message, 500);
            return data;
        });

        res.json({ status: 'success', data: { batch } });
    } catch (error) {
        next(error);
    }
});

// POST /api/payroll-batches/auto-create - Auto-create batch for current month
// Called by cron on last Sunday of month
router.post('/auto-create', async (req, res, next) => {
    try {
        // Verify cron secret
        const secret = req.headers['x-cron-secret'] || req.query.secret;
        const expectedSecret = process.env.CRON_SECRET;
        if (expectedSecret && secret !== expectedSecret) {
            throw new ApiError('Unauthorized', 401);
        }

        const now = new Date();
        const month = now.getMonth() + 1;
        const year = now.getFullYear();

        // Check if today is the last Sunday
        const lastSunday = getLastSundayOfMonth(year, month);
        const isLastSunday = now.getDate() === lastSunday.getDate() &&
            now.getMonth() === lastSunday.getMonth() &&
            now.getFullYear() === lastSunday.getFullYear();

        if (!isLastSunday) {
            return res.json({
                status: 'skipped',
                message: `Hôm nay không phải chủ nhật cuối tháng. Chủ nhật cuối: ${lastSunday.toISOString().split('T')[0]}`,
            });
        }

        // Create batch
        const batch = await getOrCreatePayrollBatch(month, year);

        console.log(`[PayrollBatch] Auto-created batch for ${month}/${year}: ${batch.code}`);

        res.json({
            status: 'success',
            data: { batch },
            message: `Đã tự động tạo bảng lương tháng ${month}/${year}`,
        });
    } catch (error) {
        next(error);
    }
});

// POST /api/payroll-batches/:id/recalculate - Recalculate all salary records in a batch from source data
router.post('/:id/recalculate', authenticate, requireAccountant, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;
        const { apply_technician_kpi_commission_policy: applyTechKpiPolicyRaw } = req.body || {};

        const { data: batch, error: batchErr } = await supabaseAdmin
            .from('payroll_batches')
            .select('*')
            .eq('id', id)
            .single();

        if (batchErr || !batch) throw new ApiError('Không tìm thấy bảng lương', 404);
        if (isFinalizedPayrollBatchStatus(batch.status)) {
            throw new ApiError(
                `Bảng lương đã ở trạng thái "${batch.status}" (đã chốt/duyệt/thanh toán), không thể tính lại.`,
                409
            );
        }
        const applyTechKpiPolicy = (applyTechKpiPolicyRaw === undefined || applyTechKpiPolicyRaw === null)
            ? hasTechKpiPolicyMarker((batch as any)?.notes)
            : Boolean(applyTechKpiPolicyRaw);
        const shouldUpdateNotes =
            !(applyTechKpiPolicyRaw === undefined || applyTechKpiPolicyRaw === null) &&
            ((batch as any)?.notes || null) !== setTechKpiPolicyMarker((batch as any)?.notes, applyTechKpiPolicy);
        const desiredNotes = shouldUpdateNotes
            ? setTechKpiPolicyMarker((batch as any)?.notes, applyTechKpiPolicy)
            : ((batch as any)?.notes || null);

        const { month, year } = batch;
        const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
        const endDate = new Date(year, month, 0).toISOString().split('T')[0];

        // Get all employees currently in this batch (paginated + checked + fail-closed if any record is finalized!)
        const existingRecords = await fetchAllPages<{ id: string; user_id: string; status?: string | null }>(
            async (from, to) => {
                const res = await supabaseAdmin
                    .from('salary_records')
                    .select('id, user_id, status')
                    .eq('payroll_batch_id', id)
                    .order('id', { ascending: true })
                    .range(from, to);
                return { data: res.data, error: res.error };
            },
            { errorPrefix: 'Lỗi đọc danh sách nhân viên trong bảng lương' }
        );

        const finalizedInBatch = existingRecords.filter((r) => isFinalizedSalaryRecordStatus(r.status));
        if (finalizedInBatch.length > 0) {
            throw new ApiError(
                `Không thể tính lại bảng lương vì có ${finalizedInBatch.length} phiếu lương đã chốt/duyệt/thanh toán.`,
                409
            );
        }

        const userIds = existingRecords.map(r => r.user_id);

        if (userIds.length === 0) {
            return res.json({ status: 'success', data: { batch }, message: 'Không có nhân viên trong bảng lương' });
        }

        // ── PHA 1 (CHỈ ĐỌC & TÍNH TOÁN — KHÔNG RESET salary_advances TRƯỚC VÀ KHÔNG ĐỤNG NHÂN VIÊN NGOÀI BATCH) ──
        const validOrders = await fetchValidOrdersForCommission(supabaseAdmin, {
            startDate,
            endDate,
            validOrderFilter: getValidOrderFilter(applyTechKpiPolicy),
            onlyFullyPaid: applyTechKpiPolicy,
        });
        const validOrderIds = validOrders.map((o) => o.id);
        const orderById = new Map<string, OrderDiscountSource>(validOrders.map((o) => [o.id, o]));

        const preparedRecords: PreparedPayrollRecord[] = [];
        const failedRecalcEmployees: Array<{ userId: string; error: string }> = [];

        for (const userId of userIds) {
            try {
                const { data: userData, error: userFetchErr } = await supabaseAdmin
                    .from('users')
                    .select('id, name, base_salary, hourly_rate, role, commission')
                    .eq('id', userId)
                    .single();

                if (userFetchErr) {
                    throw new ApiError('Lỗi đọc thông tin nhân viên: ' + userFetchErr.message, 500);
                }
                if (!userData) {
                    throw new ApiError('Không tìm thấy hồ sơ nhân viên', 404);
                }

                // Snapshot existing salary_record identity, version & manual details FIRST (before KPI/commission/advance reads)
                // so any concurrent KPI push, manual edit, or deletion during recalculation is detected at commit time!
                const { data: existingRec, error: existingRecErr } = await supabaseAdmin
                    .from('salary_records')
                    .select('id, status, updated_at, bonus_details, deduction_details')
                    .eq('user_id', userId)
                    .eq('payroll_batch_id', id)
                    .single();
                if (existingRecErr || !existingRec) {
                    throw new ApiError('Lỗi đọc phiếu lương cần tính lại: ' + (existingRecErr?.message || 'not found'), 500);
                }
                if (isFinalizedSalaryRecordStatus(existingRec.status)) {
                    throw new ApiError(
                        `Phiếu lương của nhân viên "${userData.name || userId}" đã ở trạng thái "${existingRec.status}", không thể tính lại.`,
                        409
                    );
                }
                const bonusDetails = existingRec?.bonus_details ?? null;
                const deductionDetails = existingRec?.deduction_details ?? null;
                const manualBonus = sumManualAdjustmentDetails(bonusDetails);
                const manualDeduction = sumManualAdjustmentDetails(deductionDetails);

                const salaryBasis = await resolveSalaryBasis(userId, userData);
                const { salaryConfig, salaryType, baseAmount, standardWorkDays, hourlyRate } = salaryBasis;

                // ── Commission breakdown (đã chống trùng commissions <-> order line items và V1 <-> V2) ──
                let { serviceCommission, productCommission, referralCommission } =
                    await calculateEmployeeCommissionsForPeriod(supabaseAdmin, {
                        userId,
                        startDate,
                        endDate,
                        validOrders,
                        onlyFullyPaid: applyTechKpiPolicy,
                        defaultTechCommissionRate: Number((userData as any)?.commission) || 0,
                    });

                let totalCommission = (salaryConfig?.commission_enabled === false) ? 0 : serviceCommission + productCommission + referralCommission;

                // ── Timesheets ──
                const attendanceSalary = await resolveApprovedAttendanceSalary({
                    userId,
                    startDate,
                    endDate,
                    baseAmount,
                    salaryType,
                    standardWorkDays,
                    hourlyRate,
                    overtimeEnabled: !!salaryConfig?.overtime_enabled,
                });
                const { totalHours, overtimeHours, baseSalary, hourlyWage, overtimePay } = attendanceSalary;

                // ── KPI ──
                const monthKey = `${year}-${String(month).padStart(2, '0')}`;
                const kpiPayrollRec = await resolveEmployeeKpiForPayroll(userId, monthKey);
                const kpiAchievement = kpiPayrollRec.primary.score;
                const kpiBonus = kpiPayrollRec.primary.bonus;
                const kpiPenalty = kpiPayrollRec.primary.penalty;
                const kpiFactor = kpiPayrollRec.primary.commissionFactor;
                const kpiPrimaryRank = kpiPayrollRec.primary.rank;
                const kpiTeamleadBonus = kpiPayrollRec.teamleadBonus;
                const kpiManagementBonus = kpiPayrollRec.managementBonus;
                const kpiSecondaryDetails = kpiPayrollRec.secondaryDetails;
                let techServiceFeeTotal: number | null = null;
                let techAccessoryCostTotal: number | null = null;
                let techCommissionFinal: number | null = null;
                let techCommissionPolicyApplied = false;

                if (applyTechKpiPolicy && userData.role === 'technician') {
                    const policyResult = await calculateTechnicianCommissionByKpiPolicy(supabaseAdmin, {
                        userId,
                        validOrderIds,
                        kpiFactor,
                        orderById,
                    });
                    serviceCommission = policyResult.commissionAmount;
                    productCommission = 0;
                    referralCommission = 0;
                    techServiceFeeTotal = policyResult.totalServiceFee;
                    techAccessoryCostTotal = policyResult.totalAccessoryCost;
                    techCommissionFinal = policyResult.commissionAmount;
                    techCommissionPolicyApplied = true;
                }

                // ── Violations / Rewards (paginated) ──
                let totalRewards = 0, totalViolationAmount = 0;
                const vrRecords = await fetchAllPages<{ type?: string | null; amount?: number | string | null }>(
                    async (from, to) => {
                        const res = await supabaseAdmin
                            .from('violations_rewards')
                            .select('id, type, amount')
                            .eq('user_id', userId)
                            .eq('month', month)
                            .eq('year', year)
                            .order('id', { ascending: true })
                            .range(from, to);
                        return { data: res.data, error: res.error };
                    },
                    { errorPrefix: 'Lỗi đọc thưởng/phạt nhân viên', tolerateMissingTable: true }
                );
                for (const r of vrRecords) {
                    if (r.type === 'reward') totalRewards += Number(r.amount);
                    else totalViolationAmount += Number(r.amount);
                }

                // ── Advances (paginated; đọc cả approved & deducted cùng ID/số tiền chính xác để kiểm tra race khi commit) ──
                const advances = await fetchAllPages<{ id: string; amount: number | string | null; status: string | null }>(
                    async (from, to) => {
                        const res = await supabaseAdmin
                            .from('salary_advances')
                            .select('id, amount, status')
                            .eq('user_id', userId)
                            .eq('month', month)
                            .eq('year', year)
                            .in('status', ['approved', 'deducted'])
                            .order('id', { ascending: true })
                            .range(from, to);
                        return { data: res.data, error: res.error };
                    },
                    { errorPrefix: 'Lỗi đọc ứng lương nhân viên', tolerateMissingTable: true }
                );
                const advanceSnapshot = buildEmployeeAdvanceSnapshot(advances);
                const totalAdvances = advanceSnapshot.expectedTotal;

                // ── Final calculation ──
                totalCommission = (salaryConfig?.commission_enabled === false) ? 0 : serviceCommission + productCommission + referralCommission;
                if (totalCommission > 0 && !(applyTechKpiPolicy && userData.role === 'technician')) {
                    totalCommission = Math.floor(totalCommission * (kpiFactor / 100));
                }
                const allowance = salaryConfig?.allowance_enabled ? toNumber(salaryConfig.allowance_amount) : 0;
                const totalBonus = kpiBonus + totalRewards + kpiTeamleadBonus + kpiManagementBonus + manualBonus + allowance;
                const grossSalary = baseSalary + overtimePay + totalCommission + totalBonus;
                const socialInsurance = 0;
                const healthInsurance = 0;
                const personalTax = 0;
                const totalDeduction = socialInsurance + healthInsurance + personalTax + totalAdvances + totalViolationAmount + kpiPenalty + manualDeduction;
                const netSalary = grossSalary - totalDeduction;

                preparedRecords.push({
                    user_id: userId,
                    existing_record_id: existingRec.id,
                    existing_record_status: existingRec.status || null,
                    existing_record_updated_at: existingRec.updated_at ?? null,
                    expected_bonus_details: bonusDetails,
                    expected_deduction_details: deductionDetails,
                    expect_new_record: false,
                    advanceSnapshot,
                    salaryData: {
                        base_salary: baseSalary,
                        hourly_rate: hourlyRate,
                        hourly_wage: hourlyWage,
                        overtime_pay: overtimePay,
                        total_hours: totalHours,
                        overtime_hours: overtimeHours,
                        service_commission: serviceCommission,
                        product_commission: productCommission,
                        referral_commission: referralCommission,
                        commission: totalCommission,
                        tech_service_fee_total: techServiceFeeTotal,
                        tech_accessory_cost_total: techAccessoryCostTotal,
                        tech_commission_final: techCommissionFinal,
                        tech_commission_policy_applied: techCommissionPolicyApplied,
                        kpi_achievement: kpiAchievement,
                        kpi_primary_score: kpiAchievement,
                        kpi_primary_rank: kpiPrimaryRank,
                        kpi_primary_bonus: kpiBonus,
                        kpi_primary_penalty: kpiPenalty,
                        kpi_primary_commission_factor: kpiFactor,
                        kpi_secondary_details: kpiSecondaryDetails.length > 0 ? kpiSecondaryDetails : null,
                        teamlead_bonus: kpiTeamleadBonus,
                        management_bonus: kpiManagementBonus,
                        bonus: totalBonus,
                        bonus_details: bonusDetails,
                        social_insurance: socialInsurance,
                        health_insurance: healthInsurance,
                        personal_tax: personalTax,
                        advances: totalAdvances,
                        deduction: totalDeduction,
                        deduction_details: deductionDetails,
                        gross_salary: grossSalary,
                        net_salary: netSalary,
                    },
                });
            } catch (e: any) {
                console.error(`[PayrollBatch] Recalculate error for user ${userId}:`, e);
                if (e instanceof ApiError && e.statusCode === 409) {
                    throw e;
                }
                failedRecalcEmployees.push({ userId, error: e?.message || String(e) });
            }
        }

        // Fail TRƯỚC KHI ghi bất kỳ bản ghi nào nếu có bất kỳ nhân viên nào lỗi (0 thay đổi DB!)
        assertAllPayrollEmployeesSucceeded(userIds.length, failedRecalcEmployees, 'Tính lại bảng lương');

        // ── PHA 2 (COMMIT ĐỒNG BỘ — ƯU TIÊN RPC TRANSACTION, FALLBACK SNAPSHOT + ROLLBACK) ──
        await commitPayrollBatchChanges(supabaseAdmin, {
            batchId: id,
            month,
            year,
            mode: 'recalculate',
            notes: desiredNotes,
            updateNotes: shouldUpdateNotes,
            actorId: req.user!.id,
            records: preparedRecords,
        });

        // Return updated batch + records (checked!)
        const { data: updatedBatch, error: updatedBatchErr } = await supabaseAdmin
            .from('payroll_batches')
            .select('*, creator:users!payroll_batches_created_by_fkey(id, name), approver:users!payroll_batches_approved_by_fkey(id, name)')
            .eq('id', id)
            .single();

        if (updatedBatchErr || !updatedBatch) {
            throw new ApiError('Lỗi đọc lại bảng lương sau khi tính lại: ' + (updatedBatchErr?.message || ''), 500);
        }

        const updatedRecords = await fetchAllPages<any>(
            async (from, to) => {
                const res = await supabaseAdmin
                    .from('salary_records')
                    .select('*, user:users!salary_records_user_id_fkey(id, name, email, avatar, department, role, employee_code)')
                    .eq('payroll_batch_id', id)
                    .order('created_at', { ascending: false })
                    .order('id', { ascending: true })
                    .range(from, to);
                return { data: res.data, error: res.error };
            },
            { errorPrefix: 'Lỗi đọc lại danh sách phiếu lương sau khi tính lại' }
        );

        res.json({
            status: 'success',
            data: { batch: updatedBatch, records: updatedRecords },
            message: `Đã tính lại lương cho ${userIds.length} nhân viên`,
        });
    } catch (error) {
        next(error);
    }
});

// DELETE /api/payroll-batches/:id - Cancel/delete a batch
router.delete('/:id', authenticate, requireManager, async (req: AuthenticatedRequest, res, next) => {
    try {
        const { id } = req.params;

        await withPayrollAdvanceSyncLock(async () => {
            const { data: batch, error: batchErr } = await supabaseAdmin
                .from('payroll_batches')
                .select('status')
                .eq('id', id)
                .single();
            if (batchErr || !batch) {
                throw new ApiError('Không tìm thấy bảng lương', 404);
            }
            if (isFinalizedPayrollBatchStatus(batch.status)) {
                throw new ApiError(`Không thể xóa bảng lương đang ở trạng thái "${batch.status}"`, 409);
            }

            // Hard delete salary records first (only non-finalized; fail if finalized rows exist)
            const { data: finalizedRows, error: finErr } = await supabaseAdmin
                .from('salary_records')
                .select('id')
                .eq('payroll_batch_id', id)
                .in('status', ['paid', 'approved', 'locked'])
                .limit(1);
            if (finErr) {
                throw new ApiError('Lỗi kiểm tra phiếu lương trước khi xóa bảng lương: ' + finErr.message, 500);
            }
            if (finalizedRows && finalizedRows.length > 0) {
                throw new ApiError('Không thể xóa bảng lương có phiếu lương đã chốt/duyệt/thanh toán', 409);
            }

            const { error: delRecsErr } = await supabaseAdmin
                .from('salary_records')
                .delete()
                .eq('payroll_batch_id', id);
            if (delRecsErr) {
                throw new ApiError('Lỗi khi xóa phiếu lương trong bảng: ' + delRecsErr.message, 500);
            }

            // Delete the batch
            const { error } = await supabaseAdmin
                .from('payroll_batches')
                .delete()
                .eq('id', id);

            if (error) throw new ApiError('Lỗi khi xóa bảng lương: ' + error.message, 500);
        });

        res.json({ status: 'success', message: 'Đã xóa bảng lương thành công' });
    } catch (error) {
        next(error);
    }
});

export { router as payrollBatchesRouter };
