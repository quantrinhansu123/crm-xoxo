-- Reliability migration (LOCAL PREPARATION ONLY — do not auto-apply to production):
-- Atomic PL/pgSQL RPCs + statement-level advance write synchronization trigger for committing:
--   1) `public.commit_payroll_batch_records` (batch generate & recalculate)
--   2) `public.commit_single_salary_record_with_advances` (single-employee POST /api/salary/calculate)
--   3) `public.push_kpi_to_salary_records_atomic` (single & bulk KPI-to-payroll push, all-or-nothing)
--   4) `public.create_employee_kpi_assignments_batch_atomic` + `public.create_employee_kpi_assignment_atomic`
--      (atomic single & bulk KPI assignment creation / primary replacement under shared advisory lock)
--   5) Replaces `uq_employee_policy_active UNIQUE (employee_id, policy_id, is_active)` with active-only partial
--      unique index `idx_uq_employee_policy_active (employee_id, policy_id) WHERE is_active = true` so employees
--      can be reassigned a previously deactivated policy and later deactivated/replaced again without 23505 conflicts.
-- Guards:
--   * Migration fails loudly (RAISE EXCEPTION) if required tables (payroll_batches, salary_records, salary_advances) are absent
--   * Positive service_role allowlist + REVOKE FROM PUBLIC/anon/authenticated + SET search_path = public, pg_temp
--   * Statement-level BEFORE INSERT/UPDATE/DELETE trigger `trg_salary_advances_payroll_sync` on `public.salary_advances`
--     acquires `pg_advisory_xact_lock(88202608, 0)` BEFORE any row locks are taken, serializing pending->approved updates,
--     new approved inserts, amount edits, and deletes against all payroll/KPI RPCs without deadlocks or phantom-insert races.
--   * Payroll commit RPCs verify via `pg_catalog.pg_trigger` that `trg_salary_advances_payroll_sync` points to
--     `public.lock_salary_advances_for_payroll_sync()` and is enabled for normal origin writes (`tgenabled IN ('O', 'A')`,
--     rejecting both disabled 'D' and replica-only 'R' triggers) — failing closed with SQLSTATE 55000 if not.
--   * Optimistic identity + version + manual-detail conflict checks under `FOR UPDATE` row locks on `salary_records`:
--     detects concurrent edits to `updated_at` (full PostgreSQL microsecond timestamptz precision), `bonus_details`,
--     `deduction_details`, unexpected concurrent insert, concurrent delete of an expected existing record, or record ID
--     replacement (`40001: SALARY_RECORD_CONCURRENTLY_MODIFIED`).
--   * Strict lock hierarchy across all writers:
--     advisory_lock(88202608, 0) -> payroll_batches -> salary_advances (ALL period rows, ORDER BY id) -> salary_records

CREATE OR REPLACE FUNCTION public.lock_salary_advances_for_payroll_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Statement-level BEFORE trigger acquires transaction-scoped advisory lock BEFORE Postgres scans
    -- or locks any salary_advances rows. Re-entrant within the same transaction so RPCs do not self-block.
    PERFORM pg_advisory_xact_lock(88202608, 0);
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.lock_kpi_assignments_for_payroll_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Statement-level BEFORE trigger acquires the shared transaction-scoped advisory lock BEFORE Postgres
    -- scans or locks any employee_kpi_assignments rows, serializing INSERT/UPDATE/DELETE (including new
    -- secondary assignment inserts after an empty lookup) against push_kpi_to_salary_records_atomic without deadlocks.
    PERFORM pg_advisory_xact_lock(88202608, 0);
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.lock_salary_advances_for_payroll_sync() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lock_kpi_assignments_for_payroll_sync() FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.lock_salary_advances_for_payroll_sync() FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.lock_kpi_assignments_for_payroll_sync() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.lock_salary_advances_for_payroll_sync() FROM authenticated';
        EXECUTE 'REVOKE ALL ON FUNCTION public.lock_kpi_assignments_for_payroll_sync() FROM authenticated';
    END IF;

    -- Fail loudly instead of silently skipping trigger installation when required tables are missing
    IF to_regclass('public.payroll_batches') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.payroll_batches must exist before applying migration 20260808';
    END IF;
    IF to_regclass('public.salary_records') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.salary_records must exist before applying migration 20260808';
    END IF;
    IF to_regclass('public.salary_advances') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.salary_advances must exist before applying migration 20260808 (required for trg_salary_advances_payroll_sync)';
    END IF;
    IF to_regclass('public.kpi_monthly') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.kpi_monthly must exist before applying migration 20260808';
    END IF;
    IF to_regclass('public.employee_kpi_assignments') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.employee_kpi_assignments must exist before applying migration 20260808 (required for trg_kpi_assignments_payroll_sync)';
    END IF;

    EXECUTE 'DROP TRIGGER IF EXISTS trg_salary_advances_payroll_sync ON public.salary_advances';
    EXECUTE 'CREATE TRIGGER trg_salary_advances_payroll_sync BEFORE INSERT OR UPDATE OR DELETE ON public.salary_advances FOR EACH STATEMENT EXECUTE FUNCTION public.lock_salary_advances_for_payroll_sync()';

    EXECUTE 'DROP TRIGGER IF EXISTS trg_kpi_assignments_payroll_sync ON public.employee_kpi_assignments';
    EXECUTE 'CREATE TRIGGER trg_kpi_assignments_payroll_sync BEFORE INSERT OR UPDATE OR DELETE ON public.employee_kpi_assignments FOR EACH STATEMENT EXECUTE FUNCTION public.lock_kpi_assignments_for_payroll_sync()';

    -- Fix history semantics on employee_kpi_assignments:
    -- 20260426_kpi_multi_assignment.sql defined `CONSTRAINT uq_employee_policy_active UNIQUE (employee_id, policy_id, is_active)`,
    -- which mistakenly capped each (employee_id, policy_id) to a single inactive (`is_active = false`) row, causing 23505 on
    -- deactivation after reassigning a previously deactivated policy. Create the active-only partial unique index FIRST
    -- (no unprotected window; fails cleanly if unexpected duplicate active rows already exist), then drop the old constraint/index.
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS idx_uq_employee_policy_active ON public.employee_kpi_assignments (employee_id, policy_id) WHERE is_active = true';
    EXECUTE 'ALTER TABLE public.employee_kpi_assignments DROP CONSTRAINT IF EXISTS uq_employee_policy_active';
    EXECUTE 'DROP INDEX IF EXISTS public.uq_employee_policy_active';
END;
$$;

DROP FUNCTION IF EXISTS public.commit_payroll_batch_records(uuid, integer, integer, text, text, boolean, uuid, jsonb, uuid[]);

CREATE OR REPLACE FUNCTION public.commit_payroll_batch_records(
    p_batch_id uuid,
    p_month integer,
    p_year integer,
    p_mode text,
    p_notes text DEFAULT NULL,
    p_update_notes boolean DEFAULT false,
    p_actor_id uuid DEFAULT NULL,
    p_records jsonb DEFAULT '[]'::jsonb,
    p_advance_snapshots jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now timestamptz := now();
    v_caller_role text;
    v_batch record;
    v_batch_id uuid;
    v_rec jsonb;
    v_adv_snap jsonb;
    v_user_id uuid;
    v_existing_rec_id uuid;
    v_existing_rec_status text;
    v_existing_rec_updated_at timestamptz;
    v_existing_bonus_details jsonb;
    v_existing_deduction_details jsonb;
    v_expected_bonus_details jsonb;
    v_expected_deduction_details jsonb;
    v_expected_rec_id uuid;
    v_row_count integer;
    v_expected_approved_ids uuid[];
    v_expected_deducted_ids uuid[];
    v_expected_total numeric;
    v_live_approved_ids uuid[];
    v_live_deducted_ids uuid[];
    v_live_total numeric;
    v_expected_pair_mismatch boolean;
    v_total_salary numeric := 0;
    v_total_paid numeric := 0;
    v_emp_count integer := 0;
    v_updated_batch jsonb;
BEGIN
    -- Positive allowlist: require service_role JWT (supabaseAdmin), or direct superuser/service_role DB session without JWT
    v_caller_role := COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        NULLIF(COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb->>'role', '')
    );
    IF v_caller_role IS DISTINCT FROM 'service_role'
       AND NOT (
           v_caller_role IS NULL
           AND EXISTS (
               SELECT 1
               FROM pg_catalog.pg_roles
               WHERE rolname = session_user
                 AND (rolsuper OR rolname = 'service_role')
           )
       )
    THEN
        RAISE EXCEPTION 'FORBIDDEN_CALLER_ROLE' USING ERRCODE = '42501';
    END IF;

    IF p_mode NOT IN ('generate', 'recalculate') THEN
        RAISE EXCEPTION 'INVALID_PAYROLL_COMMIT_MODE' USING ERRCODE = '22023';
    END IF;

    -- Fail closed if salary_advances exists without its trigger enabled for normal origin writes ('O' or 'A', NOT 'D' or replica-only 'R')
    IF to_regclass('public.salary_advances') IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_trigger t
            WHERE t.tgrelid = to_regclass('public.salary_advances')
              AND t.tgname = 'trg_salary_advances_payroll_sync'
              AND t.tgfoid = 'public.lock_salary_advances_for_payroll_sync()'::regprocedure
              AND NOT t.tgisinternal
              AND t.tgenabled IN ('O', 'A')
        ) THEN
            RAISE EXCEPTION 'SALARY_ADVANCE_SYNC_TRIGGER_MISSING' USING ERRCODE = '55000';
        END IF;
    END IF;

    -- Acquire transaction-scoped advisory lock FIRST (matches trg_salary_advances_payroll_sync)
    PERFORM pg_advisory_xact_lock(88202608, 0);

    -- In generate mode, allow p_batch_id IS NULL so batch creation happens atomically inside this transaction
    -- (rolling back cleanly with zero orphaned empty batch if any guard/advance/record conflict fails).
    IF p_batch_id IS NOT NULL THEN
        SELECT id, status, month, year
        INTO v_batch
        FROM public.payroll_batches
        WHERE id = p_batch_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'PAYROLL_BATCH_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
    ELSIF p_mode = 'generate' THEN
        SELECT id, status, month, year
        INTO v_batch
        FROM public.payroll_batches
        WHERE month = p_month
          AND year = p_year
        FOR UPDATE;

        IF NOT FOUND THEN
            INSERT INTO public.payroll_batches (
                code,
                name,
                month,
                year,
                pay_period,
                work_period_start,
                work_period_end,
                status,
                scope,
                notes,
                created_by
            ) VALUES (
                '',
                'Bảng lương tháng ' || p_month::text || '/' || p_year::text,
                p_month,
                p_year,
                'Hàng tháng',
                make_date(p_year, p_month, 1),
                (make_date(p_year, p_month, 1) + interval '1 month - 1 day')::date,
                'pending',
                'Tất cả nhân viên',
                CASE WHEN p_update_notes THEN p_notes ELSE NULL END,
                p_actor_id
            )
            RETURNING id, status, month, year INTO v_batch;
        END IF;
    ELSE
        RAISE EXCEPTION 'PAYROLL_BATCH_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    v_batch_id := v_batch.id;

    IF v_batch.month IS DISTINCT FROM p_month OR v_batch.year IS DISTINCT FROM p_year THEN
        RAISE EXCEPTION 'PAYROLL_BATCH_PERIOD_MISMATCH' USING ERRCODE = '22023';
    END IF;

    IF COALESCE(lower(v_batch.status), '') IN ('locked', 'approved', 'paid') THEN
        RAISE EXCEPTION 'PAYROLL_BATCH_FINALIZED' USING ERRCODE = 'P0001';
    END IF;

    -- Validate and deduct exact expected salary_advances under advisory lock + FOR UPDATE on ALL period rows
    IF to_regclass('public.salary_advances') IS NOT NULL THEN
        FOR v_adv_snap IN
            SELECT elem
            FROM jsonb_array_elements(COALESCE(p_advance_snapshots, '[]'::jsonb)) AS elem
            ORDER BY (elem->>'user_id')::uuid
        LOOP
            v_user_id := (v_adv_snap->>'user_id')::uuid;
            v_expected_total := COALESCE((v_adv_snap->>'expected_total')::numeric, 0);

            SELECT COALESCE(array_agg((x->>'id')::uuid ORDER BY (x->>'id')::uuid), ARRAY[]::uuid[])
            INTO v_expected_approved_ids
            FROM jsonb_array_elements(COALESCE(v_adv_snap->'approved', '[]'::jsonb)) AS x;

            SELECT COALESCE(array_agg((x->>'id')::uuid ORDER BY (x->>'id')::uuid), ARRAY[]::uuid[])
            INTO v_expected_deducted_ids
            FROM jsonb_array_elements(COALESCE(v_adv_snap->'deducted', '[]'::jsonb)) AS x;

            -- Lock ALL salary_advances rows for this employee + period (including pending/rejected) in deterministic order
            PERFORM 1
            FROM public.salary_advances sa
            WHERE sa.user_id = v_user_id
              AND sa.month = p_month
              AND sa.year = p_year
            ORDER BY sa.id
            FOR UPDATE;

            SELECT
                COALESCE(array_agg(sa.id ORDER BY sa.id) FILTER (WHERE sa.status = 'approved'), ARRAY[]::uuid[]),
                COALESCE(array_agg(sa.id ORDER BY sa.id) FILTER (WHERE sa.status = 'deducted'), ARRAY[]::uuid[]),
                COALESCE(SUM(COALESCE(sa.amount, 0)), 0)
            INTO v_live_approved_ids, v_live_deducted_ids, v_live_total
            FROM public.salary_advances sa
            WHERE sa.user_id = v_user_id
              AND sa.month = p_month
              AND sa.year = p_year
              AND sa.status IN ('approved', 'deducted');

            IF v_live_approved_ids IS DISTINCT FROM v_expected_approved_ids
               OR v_live_deducted_ids IS DISTINCT FROM v_expected_deducted_ids
               OR ABS(v_live_total - v_expected_total) > 0.01
            THEN
                RAISE EXCEPTION 'SALARY_ADVANCE_STATE_CHANGED' USING ERRCODE = '40001';
            END IF;

            -- Verify every individual expected advance ID still has its exact expected amount and status
            SELECT EXISTS (
                SELECT 1
                FROM (
                    SELECT (x->>'id')::uuid AS id, COALESCE((x->>'amount')::numeric, 0) AS amount, 'approved'::text AS status
                    FROM jsonb_array_elements(COALESCE(v_adv_snap->'approved', '[]'::jsonb)) AS x
                    UNION ALL
                    SELECT (x->>'id')::uuid AS id, COALESCE((x->>'amount')::numeric, 0) AS amount, 'deducted'::text AS status
                    FROM jsonb_array_elements(COALESCE(v_adv_snap->'deducted', '[]'::jsonb)) AS x
                ) exp
                LEFT JOIN public.salary_advances sa
                  ON sa.id = exp.id
                 AND sa.user_id = v_user_id
                 AND sa.month = p_month
                 AND sa.year = p_year
                WHERE sa.id IS NULL
                   OR sa.status IS DISTINCT FROM exp.status
                   OR ABS(COALESCE(sa.amount, 0) - exp.amount) > 0.01
            )
            INTO v_expected_pair_mismatch;

            IF v_expected_pair_mismatch THEN
                RAISE EXCEPTION 'SALARY_ADVANCE_STATE_CHANGED' USING ERRCODE = '40001';
            END IF;

            IF COALESCE(array_length(v_expected_approved_ids, 1), 0) > 0 THEN
                UPDATE public.salary_advances
                SET status = 'deducted',
                    deducted_at = v_now
                WHERE id = ANY(v_expected_approved_ids)
                  AND user_id = v_user_id
                  AND month = p_month
                  AND year = p_year
                  AND status = 'approved';

                GET DIAGNOSTICS v_row_count = ROW_COUNT;
                IF v_row_count <> array_length(v_expected_approved_ids, 1) THEN
                    RAISE EXCEPTION 'SALARY_ADVANCE_STATE_CHANGED' USING ERRCODE = '40001';
                END IF;
            END IF;
        END LOOP;
    END IF;

    -- Upsert / update salary_records in deterministic user_id order with finalized-record protection,
    -- optimistic identity/version/manual-detail snapshot conflict checks under FOR UPDATE, and strict ROW_COUNT.
    FOR v_rec IN
        SELECT elem
        FROM jsonb_array_elements(COALESCE(p_records, '[]'::jsonb)) AS elem
        ORDER BY (elem->>'user_id')::uuid
    LOOP
        v_user_id := (v_rec->>'user_id')::uuid;
        v_existing_rec_id := NULL;
        v_existing_rec_status := NULL;
        v_existing_rec_updated_at := NULL;
        v_existing_bonus_details := NULL;
        v_existing_deduction_details := NULL;
        v_expected_rec_id := NULLIF(v_rec->>'expected_record_id', '')::uuid;

        IF p_mode = 'generate' THEN
            SELECT id, status, updated_at, bonus_details, deduction_details
            INTO v_existing_rec_id, v_existing_rec_status, v_existing_rec_updated_at, v_existing_bonus_details, v_existing_deduction_details
            FROM public.salary_records
            WHERE user_id = v_user_id
              AND month = p_month
              AND year = p_year
            FOR UPDATE;

            IF FOUND THEN
                IF COALESCE(lower(v_existing_rec_status), '') IN ('paid', 'approved', 'locked') THEN
                    RAISE EXCEPTION 'SALARY_RECORD_FINALIZED' USING ERRCODE = 'P0001';
                END IF;

                -- Optimistic conflict detection: reject unexpected concurrent insert, record identity replacement, or edits
                IF COALESCE((v_rec->>'expect_new_record')::boolean, false) THEN
                    RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                END IF;
                IF v_expected_rec_id IS NOT NULL AND v_existing_rec_id IS DISTINCT FROM v_expected_rec_id THEN
                    RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                END IF;
                IF v_rec ? 'expected_updated_at' THEN
                    IF v_existing_rec_updated_at IS DISTINCT FROM NULLIF(v_rec->>'expected_updated_at', '')::timestamptz THEN
                        RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                    END IF;
                END IF;
                IF v_rec ? 'expected_bonus_details' THEN
                    v_expected_bonus_details := CASE WHEN v_rec->'expected_bonus_details' = 'null'::jsonb THEN NULL ELSE v_rec->'expected_bonus_details' END;
                    IF v_existing_bonus_details IS DISTINCT FROM v_expected_bonus_details THEN
                        RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                    END IF;
                END IF;
                IF v_rec ? 'expected_deduction_details' THEN
                    v_expected_deduction_details := CASE WHEN v_rec->'expected_deduction_details' = 'null'::jsonb THEN NULL ELSE v_rec->'expected_deduction_details' END;
                    IF v_existing_deduction_details IS DISTINCT FROM v_expected_deduction_details THEN
                        RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                    END IF;
                END IF;

                UPDATE public.salary_records
                SET base_salary = COALESCE((v_rec->>'base_salary')::numeric, 0),
                    hourly_rate = COALESCE((v_rec->>'hourly_rate')::numeric, 0),
                    hourly_wage = COALESCE((v_rec->>'hourly_wage')::numeric, 0),
                    overtime_pay = COALESCE((v_rec->>'overtime_pay')::numeric, 0),
                    total_hours = COALESCE((v_rec->>'total_hours')::numeric, 0),
                    overtime_hours = COALESCE((v_rec->>'overtime_hours')::numeric, 0),
                    service_commission = COALESCE((v_rec->>'service_commission')::numeric, 0),
                    product_commission = COALESCE((v_rec->>'product_commission')::numeric, 0),
                    referral_commission = COALESCE((v_rec->>'referral_commission')::numeric, 0),
                    commission = COALESCE((v_rec->>'commission')::numeric, 0),
                    tech_service_fee_total = (v_rec->>'tech_service_fee_total')::numeric,
                    tech_accessory_cost_total = (v_rec->>'tech_accessory_cost_total')::numeric,
                    tech_commission_final = (v_rec->>'tech_commission_final')::numeric,
                    tech_commission_policy_applied = COALESCE((v_rec->>'tech_commission_policy_applied')::boolean, false),
                    kpi_achievement = COALESCE((v_rec->>'kpi_achievement')::numeric, 0),
                    kpi_primary_score = COALESCE((v_rec->>'kpi_primary_score')::numeric, 0),
                    kpi_primary_rank = v_rec->>'kpi_primary_rank',
                    kpi_primary_bonus = COALESCE((v_rec->>'kpi_primary_bonus')::numeric, 0),
                    kpi_primary_penalty = COALESCE((v_rec->>'kpi_primary_penalty')::numeric, 0),
                    kpi_primary_commission_factor = COALESCE((v_rec->>'kpi_primary_commission_factor')::numeric, 100),
                    kpi_secondary_details = CASE WHEN v_rec->'kpi_secondary_details' = 'null'::jsonb THEN NULL ELSE v_rec->'kpi_secondary_details' END,
                    teamlead_bonus = COALESCE((v_rec->>'teamlead_bonus')::numeric, 0),
                    management_bonus = COALESCE((v_rec->>'management_bonus')::numeric, 0),
                    bonus = COALESCE((v_rec->>'bonus')::numeric, 0),
                    bonus_details = CASE
                        WHEN v_rec ? 'bonus_details' THEN
                            CASE WHEN v_rec->'bonus_details' = 'null'::jsonb THEN NULL ELSE v_rec->'bonus_details' END
                        ELSE bonus_details
                    END,
                    social_insurance = COALESCE((v_rec->>'social_insurance')::numeric, 0),
                    health_insurance = COALESCE((v_rec->>'health_insurance')::numeric, 0),
                    personal_tax = COALESCE((v_rec->>'personal_tax')::numeric, 0),
                    advances = COALESCE((v_rec->>'advances')::numeric, 0),
                    deduction = COALESCE((v_rec->>'deduction')::numeric, 0),
                    deduction_details = CASE
                        WHEN v_rec ? 'deduction_details' THEN
                            CASE WHEN v_rec->'deduction_details' = 'null'::jsonb THEN NULL ELSE v_rec->'deduction_details' END
                        ELSE deduction_details
                    END,
                    gross_salary = COALESCE((v_rec->>'gross_salary')::numeric, 0),
                    net_salary = COALESCE((v_rec->>'net_salary')::numeric, 0),
                    status = COALESCE(NULLIF(v_existing_rec_status, ''), COALESCE(v_rec->>'status', 'draft')),
                    payroll_batch_id = v_batch_id,
                    updated_at = v_now
                WHERE id = v_existing_rec_id
                  AND COALESCE(lower(status), '') NOT IN ('paid', 'approved', 'locked');

                GET DIAGNOSTICS v_row_count = ROW_COUNT;
                IF v_row_count <> 1 THEN
                    RAISE EXCEPTION 'SALARY_RECORD_UPDATE_FAILED' USING ERRCODE = 'P0001';
                END IF;
            ELSE
                -- NEVER silently re-insert a record that Phase 1 expected to already exist (concurrent deletion!)
                IF v_expected_rec_id IS NOT NULL
                   OR (v_rec ? 'expect_new_record' AND COALESCE((v_rec->>'expect_new_record')::boolean, false) = false)
                THEN
                    RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                END IF;

                INSERT INTO public.salary_records (
                    user_id, month, year,
                    base_salary, hourly_rate, hourly_wage, overtime_pay, total_hours, overtime_hours,
                    service_commission, product_commission, referral_commission, commission,
                    tech_service_fee_total, tech_accessory_cost_total, tech_commission_final, tech_commission_policy_applied,
                    kpi_achievement, kpi_primary_score, kpi_primary_rank, kpi_primary_bonus, kpi_primary_penalty,
                    kpi_primary_commission_factor, kpi_secondary_details, teamlead_bonus, management_bonus,
                    bonus, bonus_details, social_insurance, health_insurance, personal_tax, advances, deduction, deduction_details,
                    gross_salary, net_salary, status, payroll_batch_id, created_by
                ) VALUES (
                    v_user_id, p_month, p_year,
                    COALESCE((v_rec->>'base_salary')::numeric, 0),
                    COALESCE((v_rec->>'hourly_rate')::numeric, 0),
                    COALESCE((v_rec->>'hourly_wage')::numeric, 0),
                    COALESCE((v_rec->>'overtime_pay')::numeric, 0),
                    COALESCE((v_rec->>'total_hours')::numeric, 0),
                    COALESCE((v_rec->>'overtime_hours')::numeric, 0),
                    COALESCE((v_rec->>'service_commission')::numeric, 0),
                    COALESCE((v_rec->>'product_commission')::numeric, 0),
                    COALESCE((v_rec->>'referral_commission')::numeric, 0),
                    COALESCE((v_rec->>'commission')::numeric, 0),
                    (v_rec->>'tech_service_fee_total')::numeric,
                    (v_rec->>'tech_accessory_cost_total')::numeric,
                    (v_rec->>'tech_commission_final')::numeric,
                    COALESCE((v_rec->>'tech_commission_policy_applied')::boolean, false),
                    COALESCE((v_rec->>'kpi_achievement')::numeric, 0),
                    COALESCE((v_rec->>'kpi_primary_score')::numeric, 0),
                    v_rec->>'kpi_primary_rank',
                    COALESCE((v_rec->>'kpi_primary_bonus')::numeric, 0),
                    COALESCE((v_rec->>'kpi_primary_penalty')::numeric, 0),
                    COALESCE((v_rec->>'kpi_primary_commission_factor')::numeric, 100),
                    CASE WHEN v_rec->'kpi_secondary_details' = 'null'::jsonb THEN NULL ELSE v_rec->'kpi_secondary_details' END,
                    COALESCE((v_rec->>'teamlead_bonus')::numeric, 0),
                    COALESCE((v_rec->>'management_bonus')::numeric, 0),
                    COALESCE((v_rec->>'bonus')::numeric, 0),
                    CASE WHEN v_rec->'bonus_details' = 'null'::jsonb THEN NULL ELSE v_rec->'bonus_details' END,
                    COALESCE((v_rec->>'social_insurance')::numeric, 0),
                    COALESCE((v_rec->>'health_insurance')::numeric, 0),
                    COALESCE((v_rec->>'personal_tax')::numeric, 0),
                    COALESCE((v_rec->>'advances')::numeric, 0),
                    COALESCE((v_rec->>'deduction')::numeric, 0),
                    CASE WHEN v_rec->'deduction_details' = 'null'::jsonb THEN NULL ELSE v_rec->'deduction_details' END,
                    COALESCE((v_rec->>'gross_salary')::numeric, 0),
                    COALESCE((v_rec->>'net_salary')::numeric, 0),
                    COALESCE(v_rec->>'status', 'draft'),
                    v_batch_id,
                    p_actor_id
                );
            END IF;
        ELSE
            SELECT id, status, updated_at, bonus_details, deduction_details
            INTO v_existing_rec_id, v_existing_rec_status, v_existing_rec_updated_at, v_existing_bonus_details, v_existing_deduction_details
            FROM public.salary_records
            WHERE user_id = v_user_id
              AND payroll_batch_id = v_batch_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'SALARY_RECORD_NOT_FOUND' USING ERRCODE = 'P0002';
            END IF;

            IF COALESCE(lower(v_existing_rec_status), '') IN ('paid', 'approved', 'locked') THEN
                RAISE EXCEPTION 'SALARY_RECORD_FINALIZED' USING ERRCODE = 'P0001';
            END IF;

            IF v_expected_rec_id IS NOT NULL AND v_existing_rec_id IS DISTINCT FROM v_expected_rec_id THEN
                RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
            END IF;
            IF v_rec ? 'expected_updated_at' THEN
                IF v_existing_rec_updated_at IS DISTINCT FROM NULLIF(v_rec->>'expected_updated_at', '')::timestamptz THEN
                    RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                END IF;
            END IF;
            IF v_rec ? 'expected_bonus_details' THEN
                v_expected_bonus_details := CASE WHEN v_rec->'expected_bonus_details' = 'null'::jsonb THEN NULL ELSE v_rec->'expected_bonus_details' END;
                IF v_existing_bonus_details IS DISTINCT FROM v_expected_bonus_details THEN
                    RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                END IF;
            END IF;
            IF v_rec ? 'expected_deduction_details' THEN
                v_expected_deduction_details := CASE WHEN v_rec->'expected_deduction_details' = 'null'::jsonb THEN NULL ELSE v_rec->'expected_deduction_details' END;
                IF v_existing_deduction_details IS DISTINCT FROM v_expected_deduction_details THEN
                    RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                END IF;
            END IF;

            UPDATE public.salary_records
            SET base_salary = COALESCE((v_rec->>'base_salary')::numeric, 0),
                hourly_rate = COALESCE((v_rec->>'hourly_rate')::numeric, 0),
                hourly_wage = COALESCE((v_rec->>'hourly_wage')::numeric, 0),
                overtime_pay = COALESCE((v_rec->>'overtime_pay')::numeric, 0),
                total_hours = COALESCE((v_rec->>'total_hours')::numeric, 0),
                overtime_hours = COALESCE((v_rec->>'overtime_hours')::numeric, 0),
                service_commission = COALESCE((v_rec->>'service_commission')::numeric, 0),
                product_commission = COALESCE((v_rec->>'product_commission')::numeric, 0),
                referral_commission = COALESCE((v_rec->>'referral_commission')::numeric, 0),
                commission = COALESCE((v_rec->>'commission')::numeric, 0),
                tech_service_fee_total = (v_rec->>'tech_service_fee_total')::numeric,
                tech_accessory_cost_total = (v_rec->>'tech_accessory_cost_total')::numeric,
                tech_commission_final = (v_rec->>'tech_commission_final')::numeric,
                tech_commission_policy_applied = COALESCE((v_rec->>'tech_commission_policy_applied')::boolean, false),
                kpi_achievement = COALESCE((v_rec->>'kpi_achievement')::numeric, 0),
                kpi_primary_score = COALESCE((v_rec->>'kpi_primary_score')::numeric, 0),
                kpi_primary_rank = v_rec->>'kpi_primary_rank',
                kpi_primary_bonus = COALESCE((v_rec->>'kpi_primary_bonus')::numeric, 0),
                kpi_primary_penalty = COALESCE((v_rec->>'kpi_primary_penalty')::numeric, 0),
                kpi_primary_commission_factor = COALESCE((v_rec->>'kpi_primary_commission_factor')::numeric, 100),
                kpi_secondary_details = CASE WHEN v_rec->'kpi_secondary_details' = 'null'::jsonb THEN NULL ELSE v_rec->'kpi_secondary_details' END,
                teamlead_bonus = COALESCE((v_rec->>'teamlead_bonus')::numeric, 0),
                management_bonus = COALESCE((v_rec->>'management_bonus')::numeric, 0),
                bonus = COALESCE((v_rec->>'bonus')::numeric, 0),
                bonus_details = CASE WHEN v_rec->'bonus_details' = 'null'::jsonb THEN NULL ELSE v_rec->'bonus_details' END,
                social_insurance = COALESCE((v_rec->>'social_insurance')::numeric, 0),
                health_insurance = COALESCE((v_rec->>'health_insurance')::numeric, 0),
                personal_tax = COALESCE((v_rec->>'personal_tax')::numeric, 0),
                advances = COALESCE((v_rec->>'advances')::numeric, 0),
                deduction = COALESCE((v_rec->>'deduction')::numeric, 0),
                deduction_details = CASE WHEN v_rec->'deduction_details' = 'null'::jsonb THEN NULL ELSE v_rec->'deduction_details' END,
                gross_salary = COALESCE((v_rec->>'gross_salary')::numeric, 0),
                net_salary = COALESCE((v_rec->>'net_salary')::numeric, 0),
                updated_at = v_now
            WHERE id = v_existing_rec_id
              AND COALESCE(lower(status), '') NOT IN ('paid', 'approved', 'locked');

            GET DIAGNOSTICS v_row_count = ROW_COUNT;
            IF v_row_count <> 1 THEN
                RAISE EXCEPTION 'SALARY_RECORD_UPDATE_FAILED' USING ERRCODE = 'P0001';
            END IF;
        END IF;
    END LOOP;

    -- Recalculate batch totals atomically
    SELECT
        COALESCE(SUM(COALESCE(net_salary, 0)), 0),
        COALESCE(SUM(CASE WHEN status = 'paid' THEN COALESCE(net_salary, 0) ELSE 0 END), 0),
        COUNT(*)::integer
    INTO v_total_salary, v_total_paid, v_emp_count
    FROM public.salary_records
    WHERE payroll_batch_id = v_batch_id;

    UPDATE public.payroll_batches
    SET notes = CASE WHEN p_update_notes THEN p_notes ELSE notes END,
        total_salary = v_total_salary,
        total_paid = v_total_paid,
        total_remaining = v_total_salary - v_total_paid,
        employee_count = v_emp_count,
        updated_at = v_now
    WHERE id = v_batch_id
      AND COALESCE(lower(status), '') NOT IN ('locked', 'approved', 'paid')
    RETURNING to_jsonb(public.payroll_batches.*) INTO v_updated_batch;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'PAYROLL_BATCH_FINALIZED' USING ERRCODE = 'P0001';
    END IF;

    RETURN jsonb_build_object('batch', v_updated_batch);
END;
$$;

CREATE OR REPLACE FUNCTION public.commit_single_salary_record_with_advances(
    p_user_id uuid,
    p_month integer,
    p_year integer,
    p_actor_id uuid DEFAULT NULL,
    p_record jsonb DEFAULT '{}'::jsonb,
    p_advance_snapshot jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now timestamptz := now();
    v_caller_role text;
    v_batch_id uuid;
    v_batch_status text;
    v_existing_rec_id uuid;
    v_existing_rec_status text;
    v_existing_rec_updated_at timestamptz;
    v_existing_bonus_details jsonb;
    v_existing_deduction_details jsonb;
    v_expected_bonus_details jsonb;
    v_expected_deduction_details jsonb;
    v_expected_rec_id uuid;
    v_existing_batch_id uuid := NULL;
    v_salary_id uuid;
    v_row_count integer;
    v_expected_approved_ids uuid[];
    v_expected_deducted_ids uuid[];
    v_expected_total numeric;
    v_live_approved_ids uuid[];
    v_live_deducted_ids uuid[];
    v_live_total numeric;
    v_expected_pair_mismatch boolean;
    v_total_salary numeric := 0;
    v_total_paid numeric := 0;
    v_emp_count integer := 0;
BEGIN
    v_caller_role := COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        NULLIF(COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb->>'role', '')
    );
    IF v_caller_role IS DISTINCT FROM 'service_role'
       AND NOT (
           v_caller_role IS NULL
           AND EXISTS (
               SELECT 1
               FROM pg_catalog.pg_roles
               WHERE rolname = session_user
                 AND (rolsuper OR rolname = 'service_role')
           )
       )
    THEN
        RAISE EXCEPTION 'FORBIDDEN_CALLER_ROLE' USING ERRCODE = '42501';
    END IF;

    -- Fail closed if salary_advances exists without its trigger enabled for normal origin writes ('O' or 'A', NOT 'D' or replica-only 'R')
    IF to_regclass('public.salary_advances') IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_trigger t
            WHERE t.tgrelid = to_regclass('public.salary_advances')
              AND t.tgname = 'trg_salary_advances_payroll_sync'
              AND t.tgfoid = 'public.lock_salary_advances_for_payroll_sync()'::regprocedure
              AND NOT t.tgisinternal
              AND t.tgenabled IN ('O', 'A')
        ) THEN
            RAISE EXCEPTION 'SALARY_ADVANCE_SYNC_TRIGGER_MISSING' USING ERRCODE = '55000';
        END IF;
    END IF;

    -- Strict lock hierarchy: advisory_lock -> payroll_batches -> salary_advances -> salary_records
    PERFORM pg_advisory_xact_lock(88202608, 0);

    SELECT id, status
    INTO v_batch_id, v_batch_status
    FROM public.payroll_batches
    WHERE month = p_month
      AND year = p_year
    FOR UPDATE;

    IF FOUND AND COALESCE(lower(v_batch_status), '') IN ('locked', 'approved', 'paid') THEN
        RAISE EXCEPTION 'PAYROLL_BATCH_FINALIZED' USING ERRCODE = 'P0001';
    END IF;

    IF to_regclass('public.salary_advances') IS NOT NULL THEN
        v_expected_total := COALESCE((p_advance_snapshot->>'expected_total')::numeric, 0);

        SELECT COALESCE(array_agg((x->>'id')::uuid ORDER BY (x->>'id')::uuid), ARRAY[]::uuid[])
        INTO v_expected_approved_ids
        FROM jsonb_array_elements(COALESCE(p_advance_snapshot->'approved', '[]'::jsonb)) AS x;

        SELECT COALESCE(array_agg((x->>'id')::uuid ORDER BY (x->>'id')::uuid), ARRAY[]::uuid[])
        INTO v_expected_deducted_ids
        FROM jsonb_array_elements(COALESCE(p_advance_snapshot->'deducted', '[]'::jsonb)) AS x;

        PERFORM 1
        FROM public.salary_advances sa
        WHERE sa.user_id = p_user_id
          AND sa.month = p_month
          AND sa.year = p_year
        ORDER BY sa.id
        FOR UPDATE;

        SELECT
            COALESCE(array_agg(sa.id ORDER BY sa.id) FILTER (WHERE sa.status = 'approved'), ARRAY[]::uuid[]),
            COALESCE(array_agg(sa.id ORDER BY sa.id) FILTER (WHERE sa.status = 'deducted'), ARRAY[]::uuid[]),
            COALESCE(SUM(COALESCE(sa.amount, 0)), 0)
        INTO v_live_approved_ids, v_live_deducted_ids, v_live_total
        FROM public.salary_advances sa
        WHERE sa.user_id = p_user_id
          AND sa.month = p_month
          AND sa.year = p_year
          AND sa.status IN ('approved', 'deducted');

        IF v_live_approved_ids IS DISTINCT FROM v_expected_approved_ids
           OR v_live_deducted_ids IS DISTINCT FROM v_expected_deducted_ids
           OR ABS(v_live_total - v_expected_total) > 0.01
        THEN
            RAISE EXCEPTION 'SALARY_ADVANCE_STATE_CHANGED' USING ERRCODE = '40001';
        END IF;

        SELECT EXISTS (
            SELECT 1
            FROM (
                SELECT (x->>'id')::uuid AS id, COALESCE((x->>'amount')::numeric, 0) AS amount, 'approved'::text AS status
                FROM jsonb_array_elements(COALESCE(p_advance_snapshot->'approved', '[]'::jsonb)) AS x
                UNION ALL
                SELECT (x->>'id')::uuid AS id, COALESCE((x->>'amount')::numeric, 0) AS amount, 'deducted'::text AS status
                FROM jsonb_array_elements(COALESCE(p_advance_snapshot->'deducted', '[]'::jsonb)) AS x
            ) exp
            LEFT JOIN public.salary_advances sa
              ON sa.id = exp.id
             AND sa.user_id = p_user_id
             AND sa.month = p_month
             AND sa.year = p_year
            WHERE sa.id IS NULL
               OR sa.status IS DISTINCT FROM exp.status
               OR ABS(COALESCE(sa.amount, 0) - exp.amount) > 0.01
        )
        INTO v_expected_pair_mismatch;

        IF v_expected_pair_mismatch THEN
            RAISE EXCEPTION 'SALARY_ADVANCE_STATE_CHANGED' USING ERRCODE = '40001';
        END IF;
    END IF;

    v_expected_rec_id := NULLIF(p_record->>'expected_record_id', '')::uuid;

    SELECT id, status, updated_at, bonus_details, deduction_details, payroll_batch_id
    INTO v_existing_rec_id, v_existing_rec_status, v_existing_rec_updated_at, v_existing_bonus_details, v_existing_deduction_details, v_existing_batch_id
    FROM public.salary_records
    WHERE user_id = p_user_id
      AND month = p_month
      AND year = p_year
    FOR UPDATE;

    IF FOUND THEN
        IF COALESCE(lower(v_existing_rec_status), '') IN ('paid', 'approved', 'locked') THEN
            RAISE EXCEPTION 'SALARY_RECORD_FINALIZED' USING ERRCODE = 'P0001';
        END IF;

        -- Optimistic conflict detection under FOR UPDATE lock
        IF COALESCE((p_record->>'expect_new_record')::boolean, false) THEN
            RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
        END IF;
        IF v_expected_rec_id IS NOT NULL AND v_existing_rec_id IS DISTINCT FROM v_expected_rec_id THEN
            RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
        END IF;
        IF p_record ? 'expected_updated_at' THEN
            IF v_existing_rec_updated_at IS DISTINCT FROM NULLIF(p_record->>'expected_updated_at', '')::timestamptz THEN
                RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
            END IF;
        END IF;
        IF p_record ? 'expected_bonus_details' THEN
            v_expected_bonus_details := CASE WHEN p_record->'expected_bonus_details' = 'null'::jsonb THEN NULL ELSE p_record->'expected_bonus_details' END;
            IF v_existing_bonus_details IS DISTINCT FROM v_expected_bonus_details THEN
                RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
            END IF;
        END IF;
        IF p_record ? 'expected_deduction_details' THEN
            v_expected_deduction_details := CASE WHEN p_record->'expected_deduction_details' = 'null'::jsonb THEN NULL ELSE p_record->'expected_deduction_details' END;
            IF v_existing_deduction_details IS DISTINCT FROM v_expected_deduction_details THEN
                RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
            END IF;
        END IF;

        UPDATE public.salary_records
        SET base_salary = COALESCE((p_record->>'base_salary')::numeric, 0),
            hourly_rate = COALESCE((p_record->>'hourly_rate')::numeric, 0),
            hourly_wage = COALESCE((p_record->>'hourly_wage')::numeric, 0),
            overtime_pay = COALESCE((p_record->>'overtime_pay')::numeric, 0),
            total_hours = COALESCE((p_record->>'total_hours')::numeric, 0),
            overtime_hours = COALESCE((p_record->>'overtime_hours')::numeric, 0),
            service_commission = COALESCE((p_record->>'service_commission')::numeric, 0),
            product_commission = COALESCE((p_record->>'product_commission')::numeric, 0),
            referral_commission = COALESCE((p_record->>'referral_commission')::numeric, 0),
            commission = COALESCE((p_record->>'commission')::numeric, 0),
            kpi_achievement = COALESCE((p_record->>'kpi_achievement')::numeric, 0),
            kpi_primary_score = COALESCE((p_record->>'kpi_primary_score')::numeric, 0),
            kpi_primary_rank = p_record->>'kpi_primary_rank',
            kpi_primary_bonus = COALESCE((p_record->>'kpi_primary_bonus')::numeric, 0),
            kpi_primary_penalty = COALESCE((p_record->>'kpi_primary_penalty')::numeric, 0),
            kpi_primary_commission_factor = COALESCE((p_record->>'kpi_primary_commission_factor')::numeric, 100),
            kpi_secondary_details = CASE WHEN p_record->'kpi_secondary_details' = 'null'::jsonb THEN NULL ELSE p_record->'kpi_secondary_details' END,
            teamlead_bonus = COALESCE((p_record->>'teamlead_bonus')::numeric, 0),
            management_bonus = COALESCE((p_record->>'management_bonus')::numeric, 0),
            bonus = COALESCE((p_record->>'bonus')::numeric, 0),
            bonus_details = CASE WHEN p_record->'bonus_details' = 'null'::jsonb THEN NULL ELSE p_record->'bonus_details' END,
            social_insurance = COALESCE((p_record->>'social_insurance')::numeric, 0),
            health_insurance = COALESCE((p_record->>'health_insurance')::numeric, 0),
            personal_tax = COALESCE((p_record->>'personal_tax')::numeric, 0),
            advances = COALESCE((p_record->>'advances')::numeric, 0),
            deduction = COALESCE((p_record->>'deduction')::numeric, 0),
            deduction_details = CASE WHEN p_record->'deduction_details' = 'null'::jsonb THEN NULL ELSE p_record->'deduction_details' END,
            gross_salary = COALESCE((p_record->>'gross_salary')::numeric, 0),
            net_salary = COALESCE((p_record->>'net_salary')::numeric, 0),
            status = COALESCE(NULLIF(v_existing_rec_status, ''), COALESCE(p_record->>'status', 'draft')),
            updated_at = v_now
        WHERE id = v_existing_rec_id
          AND COALESCE(lower(status), '') NOT IN ('paid', 'approved', 'locked');

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        IF v_row_count <> 1 THEN
            RAISE EXCEPTION 'SALARY_RECORD_UPDATE_FAILED' USING ERRCODE = 'P0001';
        END IF;
        v_salary_id := v_existing_rec_id;
    ELSE
        -- NEVER silently insert if Phase 1 expected an existing record that was concurrently deleted!
        IF v_expected_rec_id IS NOT NULL
           OR (p_record ? 'expect_new_record' AND COALESCE((p_record->>'expect_new_record')::boolean, false) = false)
        THEN
            RAISE EXCEPTION 'SALARY_RECORD_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
        END IF;

        v_existing_batch_id := NULL;
        INSERT INTO public.salary_records (
            user_id, month, year,
            base_salary, hourly_rate, hourly_wage, overtime_pay, total_hours, overtime_hours,
            service_commission, product_commission, referral_commission, commission,
            kpi_achievement, kpi_primary_score, kpi_primary_rank, kpi_primary_bonus, kpi_primary_penalty,
            kpi_primary_commission_factor, kpi_secondary_details, teamlead_bonus, management_bonus,
            bonus, bonus_details, social_insurance, health_insurance, personal_tax, advances, deduction, deduction_details,
            gross_salary, net_salary, status, created_by
        ) VALUES (
            p_user_id, p_month, p_year,
            COALESCE((p_record->>'base_salary')::numeric, 0),
            COALESCE((p_record->>'hourly_rate')::numeric, 0),
            COALESCE((p_record->>'hourly_wage')::numeric, 0),
            COALESCE((p_record->>'overtime_pay')::numeric, 0),
            COALESCE((p_record->>'total_hours')::numeric, 0),
            COALESCE((p_record->>'overtime_hours')::numeric, 0),
            COALESCE((p_record->>'service_commission')::numeric, 0),
            COALESCE((p_record->>'product_commission')::numeric, 0),
            COALESCE((p_record->>'referral_commission')::numeric, 0),
            COALESCE((p_record->>'commission')::numeric, 0),
            COALESCE((p_record->>'kpi_achievement')::numeric, 0),
            COALESCE((p_record->>'kpi_primary_score')::numeric, 0),
            p_record->>'kpi_primary_rank',
            COALESCE((p_record->>'kpi_primary_bonus')::numeric, 0),
            COALESCE((p_record->>'kpi_primary_penalty')::numeric, 0),
            COALESCE((p_record->>'kpi_primary_commission_factor')::numeric, 100),
            CASE WHEN p_record->'kpi_secondary_details' = 'null'::jsonb THEN NULL ELSE p_record->'kpi_secondary_details' END,
            COALESCE((p_record->>'teamlead_bonus')::numeric, 0),
            COALESCE((p_record->>'management_bonus')::numeric, 0),
            COALESCE((p_record->>'bonus')::numeric, 0),
            CASE WHEN p_record->'bonus_details' = 'null'::jsonb THEN NULL ELSE p_record->'bonus_details' END,
            COALESCE((p_record->>'social_insurance')::numeric, 0),
            COALESCE((p_record->>'health_insurance')::numeric, 0),
            COALESCE((p_record->>'personal_tax')::numeric, 0),
            COALESCE((p_record->>'advances')::numeric, 0),
            COALESCE((p_record->>'deduction')::numeric, 0),
            CASE WHEN p_record->'deduction_details' = 'null'::jsonb THEN NULL ELSE p_record->'deduction_details' END,
            COALESCE((p_record->>'gross_salary')::numeric, 0),
            COALESCE((p_record->>'net_salary')::numeric, 0),
            COALESCE(p_record->>'status', 'draft'),
            p_actor_id
        )
        RETURNING id INTO v_salary_id;
    END IF;

    IF to_regclass('public.salary_advances') IS NOT NULL
       AND COALESCE(array_length(v_expected_approved_ids, 1), 0) > 0
    THEN
        UPDATE public.salary_advances
        SET status = 'deducted',
            deducted_at = v_now,
            salary_record_id = v_salary_id
        WHERE id = ANY(v_expected_approved_ids)
          AND user_id = p_user_id
          AND month = p_month
          AND year = p_year
          AND status = 'approved';

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        IF v_row_count <> array_length(v_expected_approved_ids, 1) THEN
            RAISE EXCEPTION 'SALARY_ADVANCE_STATE_CHANGED' USING ERRCODE = '40001';
        END IF;
    END IF;

    -- Keep parent payroll_batch totals in sync if this salary record belongs to a non-finalized batch
    IF v_existing_batch_id IS NOT NULL THEN
        SELECT
            COALESCE(SUM(COALESCE(net_salary, 0)), 0),
            COALESCE(SUM(CASE WHEN status = 'paid' THEN COALESCE(net_salary, 0) ELSE 0 END), 0),
            COUNT(*)::integer
        INTO v_total_salary, v_total_paid, v_emp_count
        FROM public.salary_records
        WHERE payroll_batch_id = v_existing_batch_id;

        UPDATE public.payroll_batches
        SET total_salary = v_total_salary,
            total_paid = v_total_paid,
            total_remaining = v_total_salary - v_total_paid,
            employee_count = v_emp_count,
            updated_at = v_now
        WHERE id = v_existing_batch_id
          AND COALESCE(lower(status), '') NOT IN ('locked', 'approved', 'paid');

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        IF v_row_count <> 1 THEN
            RAISE EXCEPTION 'PAYROLL_BATCH_FINALIZED' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    RETURN jsonb_build_object('salary_record_id', v_salary_id);
END;
$$;

-- Atomic single/bulk KPI-to-payroll push RPC: executes all-or-nothing in a single PostgreSQL transaction
-- under the shared lock hierarchy:
--   advisory_lock(88202608, 0) -> payroll_batches -> kpi_monthly -> employee_kpi_assignments -> salary_records
-- Locks & validates each source `kpi_monthly` row (must remain status='locked' and match expected version/values)
-- and `employee_kpi_assignments` row (active status, assignment_type, id, version) BEFORE updating `salary_records`
-- with the DB-locked authoritative values (preserving valid kpi_commission_factor = 0 via COALESCE).
CREATE OR REPLACE FUNCTION public.push_kpi_to_salary_records_atomic(
    p_month integer,
    p_year integer,
    p_updates jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now timestamptz := now();
    v_month_key text := lpad(p_year::text, 4, '0') || '-' || lpad(p_month::text, 2, '0');
    v_caller_role text;
    v_batch_id uuid;
    v_batch_status text;
    v_upd jsonb;
    v_kpi_monthly_id uuid;
    v_user_id uuid;
    v_policy_id uuid;
    v_expected_assignment_id uuid;
    v_expected_assignment_type text;
    v_km_employee_id uuid;
    v_km_policy_id uuid;
    v_km_month_key text;
    v_km_status text;
    v_km_updated_at timestamptz;
    v_km_total_score numeric;
    v_km_rank text;
    v_km_bonus numeric;
    v_km_penalty numeric;
    v_km_commission_factor numeric;
    v_assign_id uuid;
    v_assign_type text;
    v_assign_updated_at timestamptz;
    v_assign_policy_code text;
    v_effective_assignment_type text;
    v_effective_commission_factor numeric;
    v_sr_id uuid;
    v_sr_status text;
    v_sr_secondary_details jsonb;
    v_filtered_secondary jsonb;
    v_next_secondary jsonb;
    v_row_count integer;
    v_updated_count integer := 0;
BEGIN
    v_caller_role := COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        NULLIF(COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb->>'role', '')
    );
    IF v_caller_role IS DISTINCT FROM 'service_role'
       AND NOT (
           v_caller_role IS NULL
           AND EXISTS (
               SELECT 1
               FROM pg_catalog.pg_roles
               WHERE rolname = session_user
                 AND (rolsuper OR rolname = 'service_role')
           )
       )
    THEN
        RAISE EXCEPTION 'FORBIDDEN_CALLER_ROLE' USING ERRCODE = '42501';
    END IF;

    -- Fail closed if employee_kpi_assignments is missing its origin-enabled synchronization trigger ('O' or 'A')
    IF to_regclass('public.employee_kpi_assignments') IS NULL THEN
        RAISE EXCEPTION 'KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING' USING ERRCODE = '55000';
    END IF;
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = to_regclass('public.employee_kpi_assignments')
          AND t.tgname = 'trg_kpi_assignments_payroll_sync'
          AND t.tgfoid = 'public.lock_kpi_assignments_for_payroll_sync()'::regprocedure
          AND NOT t.tgisinternal
          AND t.tgenabled IN ('O', 'A')
    ) THEN
        RAISE EXCEPTION 'KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING' USING ERRCODE = '55000';
    END IF;

    -- Strict lock hierarchy: advisory_lock -> payroll_batches -> kpi_monthly -> employee_kpi_assignments -> salary_records
    PERFORM pg_advisory_xact_lock(88202608, 0);

    SELECT id, status
    INTO v_batch_id, v_batch_status
    FROM public.payroll_batches
    WHERE month = p_month
      AND year = p_year
    FOR UPDATE;

    IF FOUND AND COALESCE(lower(v_batch_status), '') IN ('locked', 'approved', 'paid') THEN
        RAISE EXCEPTION 'PAYROLL_BATCH_FINALIZED' USING ERRCODE = 'P0001';
    END IF;

    FOR v_upd IN
        SELECT elem
        FROM jsonb_array_elements(COALESCE(p_updates, '[]'::jsonb)) AS elem
        ORDER BY
            (elem->>'user_id')::uuid,
            CASE WHEN COALESCE(elem->>'assignment_type', 'primary') = 'primary' THEN 0 ELSE 1 END,
            COALESCE(elem->>'policy_id', ''),
            COALESCE(elem->>'kpi_monthly_id', '')
    LOOP
        v_kpi_monthly_id := NULLIF(v_upd->>'kpi_monthly_id', '')::uuid;
        v_user_id := (v_upd->>'user_id')::uuid;
        v_policy_id := NULLIF(v_upd->>'policy_id', '')::uuid;
        v_expected_assignment_id := NULLIF(v_upd->>'assignment_id', '')::uuid;
        v_expected_assignment_type := COALESCE(NULLIF(v_upd->>'assignment_type', ''), 'primary');

        IF v_kpi_monthly_id IS NULL OR v_policy_id IS NULL THEN
            RAISE EXCEPTION 'KPI_SOURCE_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
        END IF;

        -- 1. Lock and verify authoritative source kpi_monthly row (must remain status='locked' and match snapshot)
        v_km_employee_id := NULL;
        v_km_policy_id := NULL;
        v_km_month_key := NULL;
        v_km_status := NULL;
        v_km_updated_at := NULL;
        v_km_total_score := NULL;
        v_km_rank := NULL;
        v_km_bonus := NULL;
        v_km_penalty := NULL;
        v_km_commission_factor := NULL;

        SELECT
            km.employee_id,
            km.policy_id,
            km.month_key,
            km.status,
            km.updated_at,
            km.total_score,
            km.rank,
            km.kpi_bonus_amount,
            km.kpi_penalty_amount,
            km.kpi_commission_factor
        INTO
            v_km_employee_id,
            v_km_policy_id,
            v_km_month_key,
            v_km_status,
            v_km_updated_at,
            v_km_total_score,
            v_km_rank,
            v_km_bonus,
            v_km_penalty,
            v_km_commission_factor
        FROM public.kpi_monthly km
        WHERE km.id = v_kpi_monthly_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'KPI_SOURCE_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
        END IF;

        IF v_km_employee_id IS DISTINCT FROM v_user_id
           OR v_km_policy_id IS DISTINCT FROM v_policy_id
           OR v_km_month_key IS DISTINCT FROM v_month_key
        THEN
            RAISE EXCEPTION 'KPI_SOURCE_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
        END IF;

        IF v_km_status IS DISTINCT FROM 'locked' THEN
            RAISE EXCEPTION 'KPI_SOURCE_NOT_LOCKED' USING ERRCODE = '40001';
        END IF;

        IF v_upd ? 'expected_kpi_updated_at' THEN
            IF v_km_updated_at IS DISTINCT FROM NULLIF(v_upd->>'expected_kpi_updated_at', '')::timestamptz THEN
                RAISE EXCEPTION 'KPI_SOURCE_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
            END IF;
        END IF;

        -- Preserve valid 0 factor via COALESCE (never turning 0 into 100)
        v_effective_commission_factor := COALESCE(v_km_commission_factor, 100);

        IF ABS(COALESCE(v_km_total_score, 0) - COALESCE((v_upd->>'total_score')::numeric, 0)) > 0.01
           OR v_km_rank IS DISTINCT FROM (v_upd->>'rank')
           OR ABS(COALESCE(v_km_bonus, 0) - COALESCE((v_upd->>'kpi_bonus_amount')::numeric, 0)) > 0.01
           OR ABS(COALESCE(v_km_penalty, 0) - COALESCE((v_upd->>'kpi_penalty_amount')::numeric, 0)) > 0.01
           OR ABS(v_effective_commission_factor - COALESCE((v_upd->>'kpi_commission_factor')::numeric, 100)) > 0.01
        THEN
            RAISE EXCEPTION 'KPI_SOURCE_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
        END IF;

        -- 2. Lock ALL employee_kpi_assignments rows for (user_id, policy_id) (active AND inactive) under advisory lock,
        -- then verify active assignment (detects concurrent insert, reactivation, deactivation, or primary/secondary change)
        v_assign_id := NULL;
        v_assign_type := NULL;
        v_assign_updated_at := NULL;
        v_assign_policy_code := NULL;

        PERFORM 1
        FROM public.employee_kpi_assignments a
        WHERE a.employee_id = v_user_id
          AND a.policy_id = v_policy_id
        ORDER BY a.id
        FOR UPDATE;

        SELECT a.id, a.assignment_type, a.updated_at
        INTO v_assign_id, v_assign_type, v_assign_updated_at
        FROM public.employee_kpi_assignments a
        WHERE a.employee_id = v_user_id
          AND a.policy_id = v_policy_id
          AND a.is_active = true
        ORDER BY a.id
        LIMIT 1;

        IF v_expected_assignment_id IS NOT NULL THEN
            IF v_assign_id IS NULL
               OR v_assign_id IS DISTINCT FROM v_expected_assignment_id
               OR COALESCE(v_assign_type, 'primary') IS DISTINCT FROM v_expected_assignment_type
            THEN
                RAISE EXCEPTION 'KPI_ASSIGNMENT_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
            END IF;
            IF v_upd ? 'expected_assignment_updated_at' THEN
                IF v_assign_updated_at IS DISTINCT FROM NULLIF(v_upd->>'expected_assignment_updated_at', '')::timestamptz THEN
                    RAISE EXCEPTION 'KPI_ASSIGNMENT_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
                END IF;
            END IF;
            v_effective_assignment_type := v_assign_type;
        ELSE
            -- Caller observed no active assignment; fail closed if one was created/activated concurrently
            IF v_assign_id IS NOT NULL THEN
                RAISE EXCEPTION 'KPI_ASSIGNMENT_CONCURRENTLY_MODIFIED' USING ERRCODE = '40001';
            END IF;
            v_effective_assignment_type := v_expected_assignment_type;
        END IF;

        SELECT kp.code
        INTO v_assign_policy_code
        FROM public.kpi_policies kp
        WHERE kp.id = v_policy_id;

        -- 3. Lock and update target salary_records row with DB-locked authoritative values
        v_sr_id := NULL;
        v_sr_status := NULL;
        v_sr_secondary_details := NULL;

        SELECT id, status, kpi_secondary_details
        INTO v_sr_id, v_sr_status, v_sr_secondary_details
        FROM public.salary_records
        WHERE user_id = v_user_id
          AND month = p_month
          AND year = p_year
        FOR UPDATE;

        IF NOT FOUND THEN
            CONTINUE;
        END IF;

        IF COALESCE(lower(v_sr_status), '') IN ('paid', 'approved', 'locked') THEN
            RAISE EXCEPTION 'SALARY_RECORD_FINALIZED' USING ERRCODE = 'P0001';
        END IF;

        IF v_effective_assignment_type = 'primary' THEN
            UPDATE public.salary_records
            SET kpi_achievement = COALESCE(v_km_total_score, 0),
                kpi_primary_score = COALESCE(v_km_total_score, 0),
                kpi_primary_rank = v_km_rank,
                kpi_primary_bonus = COALESCE(v_km_bonus, 0),
                kpi_primary_penalty = COALESCE(v_km_penalty, 0),
                kpi_primary_commission_factor = v_effective_commission_factor,
                updated_at = v_now
            WHERE id = v_sr_id
              AND COALESCE(lower(status), '') NOT IN ('paid', 'approved', 'locked');
        ELSE
            SELECT COALESCE(
                jsonb_agg(item) FILTER (WHERE COALESCE(item->>'policy_id', '') <> v_policy_id::text),
                '[]'::jsonb
            )
            INTO v_filtered_secondary
            FROM jsonb_array_elements(
                CASE
                    WHEN v_sr_secondary_details IS NOT NULL AND jsonb_typeof(v_sr_secondary_details) = 'array'
                    THEN v_sr_secondary_details
                    ELSE '[]'::jsonb
                END
            ) AS item;

            v_next_secondary := v_filtered_secondary || jsonb_build_array(
                jsonb_build_object(
                    'policy_id', v_policy_id::text,
                    'policy_code', COALESCE(v_assign_policy_code, COALESCE(v_upd->>'policy_code', '')),
                    'score', COALESCE(v_km_total_score, 0),
                    'rank', v_km_rank,
                    'bonus', COALESCE(v_km_bonus, 0),
                    'penalty', COALESCE(v_km_penalty, 0),
                    'commission_factor', v_effective_commission_factor
                )
            );

            UPDATE public.salary_records
            SET kpi_secondary_details = v_next_secondary,
                updated_at = v_now
            WHERE id = v_sr_id
              AND COALESCE(lower(status), '') NOT IN ('paid', 'approved', 'locked');
        END IF;

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        IF v_row_count <> 1 THEN
            RAISE EXCEPTION 'SALARY_RECORD_UPDATE_FAILED' USING ERRCODE = 'P0001';
        END IF;

        v_updated_count := v_updated_count + 1;
    END LOOP;

    RETURN jsonb_build_object('updated_count', v_updated_count);
END;
$$;

-- Atomically create/replace one or many employee KPI assignments in a single PostgreSQL transaction under
-- the shared advisory lock (88202608, 0). Prevents any gap where KPI push observes no active assignment,
-- guarantees all-or-nothing semantics across bulk payloads (no hidden partial commits on later failure),
-- and rolls back old-primary deactivation automatically if any insert/sync fails.
CREATE OR REPLACE FUNCTION public.create_employee_kpi_assignments_batch_atomic(
    p_assignments jsonb,
    p_assigned_by uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now timestamptz := now();
    v_caller_role text;
    v_item jsonb;
    v_employee_id uuid;
    v_policy_id uuid;
    v_assignment_type text;
    v_compensation_bucket text;
    v_effective_date date;
    v_expected_policy_count integer;
    v_locked_policy_count integer;
    v_expected_employee_count integer;
    v_locked_employee_count integer;
    v_row_count integer;
    v_inserted jsonb;
    v_results jsonb := '[]'::jsonb;
BEGIN
    v_caller_role := COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        NULLIF(COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb->>'role', '')
    );
    IF v_caller_role IS DISTINCT FROM 'service_role'
       AND NOT (
           v_caller_role IS NULL
           AND EXISTS (
               SELECT 1
               FROM pg_catalog.pg_roles
               WHERE rolname = session_user
                 AND (rolsuper OR rolname = 'service_role')
           )
       )
    THEN
        RAISE EXCEPTION 'FORBIDDEN_CALLER_ROLE' USING ERRCODE = '42501';
    END IF;

    IF p_assignments IS NULL
       OR jsonb_typeof(p_assignments) <> 'array'
       OR jsonb_array_length(p_assignments) = 0
    THEN
        RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENTS_PAYLOAD' USING ERRCODE = '22023';
    END IF;

    -- Validate all items up-front before acquiring locks or mutating any rows
    FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(p_assignments) WITH ORDINALITY AS t(elem, ord)
        ORDER BY ord
    LOOP
        IF v_item IS NULL OR jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENTS_PAYLOAD' USING ERRCODE = '22023';
        END IF;
        IF NULLIF(btrim(COALESCE(v_item->>'employee_id', '')), '') IS NULL
           OR NULLIF(btrim(COALESCE(v_item->>'policy_id', '')), '') IS NULL
        THEN
            RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENTS_PAYLOAD' USING ERRCODE = '22023';
        END IF;
        v_assignment_type := v_item->>'assignment_type';
        IF v_assignment_type IS NULL OR v_assignment_type NOT IN ('primary', 'secondary') THEN
            RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENT_TYPE' USING ERRCODE = '22023';
        END IF;
        v_compensation_bucket := v_item->>'compensation_bucket';
        IF v_compensation_bucket IS NULL OR btrim(v_compensation_bucket) = '' THEN
            RAISE EXCEPTION 'INVALID_KPI_COMPENSATION_BUCKET' USING ERRCODE = '22023';
        END IF;
    END LOOP;

    -- Fail closed if employee_kpi_assignments is missing its origin-enabled synchronization trigger ('O' or 'A')
    IF to_regclass('public.employee_kpi_assignments') IS NULL THEN
        RAISE EXCEPTION 'KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING' USING ERRCODE = '55000';
    END IF;
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = to_regclass('public.employee_kpi_assignments')
          AND t.tgname = 'trg_kpi_assignments_payroll_sync'
          AND t.tgfoid = 'public.lock_kpi_assignments_for_payroll_sync()'::regprocedure
          AND NOT t.tgisinternal
          AND t.tgenabled IN ('O', 'A')
    ) THEN
        RAISE EXCEPTION 'KPI_ASSIGNMENT_SYNC_TRIGGER_MISSING' USING ERRCODE = '55000';
    END IF;

    -- Acquire shared advisory lock FIRST (re-entrant with trg_kpi_assignments_payroll_sync; serializes with KPI pushes)
    PERFORM pg_advisory_xact_lock(88202608, 0);

    -- Lock and verify all referenced active kpi_policies in deterministic order
    SELECT COUNT(DISTINCT (elem->>'policy_id')::uuid)
    INTO v_expected_policy_count
    FROM jsonb_array_elements(p_assignments) AS elem;

    PERFORM 1
    FROM public.kpi_policies kp
    WHERE kp.id IN (
        SELECT DISTINCT (elem->>'policy_id')::uuid
        FROM jsonb_array_elements(p_assignments) AS elem
    )
      AND kp.is_active = true
    ORDER BY kp.id
    FOR SHARE;

    GET DIAGNOSTICS v_locked_policy_count = ROW_COUNT;
    IF v_locked_policy_count <> v_expected_policy_count THEN
        RAISE EXCEPTION 'KPI_POLICY_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- Lock and verify all referenced users in deterministic order
    SELECT COUNT(DISTINCT (elem->>'employee_id')::uuid)
    INTO v_expected_employee_count
    FROM jsonb_array_elements(p_assignments) AS elem;

    PERFORM 1
    FROM public.users u
    WHERE u.id IN (
        SELECT DISTINCT (elem->>'employee_id')::uuid
        FROM jsonb_array_elements(p_assignments) AS elem
    )
    ORDER BY u.id
    FOR UPDATE;

    GET DIAGNOSTICS v_locked_employee_count = ROW_COUNT;
    IF v_locked_employee_count <> v_expected_employee_count THEN
        RAISE EXCEPTION 'KPI_EMPLOYEE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- Lock all existing assignments for all target employees in deterministic order before mutating
    PERFORM 1
    FROM public.employee_kpi_assignments a
    WHERE a.employee_id IN (
        SELECT DISTINCT (elem->>'employee_id')::uuid
        FROM jsonb_array_elements(p_assignments) AS elem
    )
    ORDER BY a.id
    FOR UPDATE;

    -- Apply every item in caller order inside the single transaction (all-or-nothing)
    FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(p_assignments) WITH ORDINALITY AS t(elem, ord)
        ORDER BY ord
    LOOP
        v_employee_id := (v_item->>'employee_id')::uuid;
        v_policy_id := (v_item->>'policy_id')::uuid;
        v_assignment_type := v_item->>'assignment_type';
        v_compensation_bucket := btrim(v_item->>'compensation_bucket');
        v_effective_date := COALESCE(NULLIF(btrim(COALESCE(v_item->>'effective_from', '')), '')::date, CURRENT_DATE);

        IF v_assignment_type = 'primary' THEN
            UPDATE public.employee_kpi_assignments
            SET is_active = false,
                effective_to = v_effective_date,
                updated_at = v_now
            WHERE employee_id = v_employee_id
              AND assignment_type = 'primary'
              AND is_active = true;
        END IF;

        INSERT INTO public.employee_kpi_assignments (
            employee_id,
            policy_id,
            assignment_type,
            compensation_bucket,
            effective_from,
            is_active,
            assigned_by
        ) VALUES (
            v_employee_id,
            v_policy_id,
            v_assignment_type,
            v_compensation_bucket,
            v_effective_date,
            true,
            p_assigned_by
        )
        RETURNING to_jsonb(public.employee_kpi_assignments.*) INTO v_inserted;

        IF v_assignment_type = 'primary' THEN
            UPDATE public.users
            SET kpi_policy_id = v_policy_id
            WHERE id = v_employee_id;

            GET DIAGNOSTICS v_row_count = ROW_COUNT;
            IF v_row_count <> 1 THEN
                RAISE EXCEPTION 'KPI_EMPLOYEE_NOT_FOUND' USING ERRCODE = 'P0002';
            END IF;
        END IF;

        v_results := v_results || jsonb_build_array(v_inserted);
    END LOOP;

    RETURN jsonb_build_object('results', v_results);
END;
$$;

-- Single-assignment convenience wrapper delegating to the atomic batch RPC
CREATE OR REPLACE FUNCTION public.create_employee_kpi_assignment_atomic(
    p_employee_id uuid,
    p_policy_id uuid,
    p_assignment_type text,
    p_compensation_bucket text,
    p_effective_from date DEFAULT CURRENT_DATE,
    p_assigned_by uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_batch_result jsonb;
BEGIN
    v_batch_result := public.create_employee_kpi_assignments_batch_atomic(
        jsonb_build_array(
            jsonb_build_object(
                'employee_id', p_employee_id,
                'policy_id', p_policy_id,
                'assignment_type', p_assignment_type,
                'compensation_bucket', p_compensation_bucket,
                'effective_from', COALESCE(p_effective_from, CURRENT_DATE)
            )
        ),
        p_assigned_by
    );
    RETURN jsonb_build_object('assignment', v_batch_result->'results'->0);
END;
$$;

REVOKE ALL ON FUNCTION public.commit_payroll_batch_records(uuid, integer, integer, text, text, boolean, uuid, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.commit_single_salary_record_with_advances(uuid, integer, integer, uuid, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.push_kpi_to_salary_records_atomic(integer, integer, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.commit_payroll_batch_records(uuid, integer, integer, text, text, boolean, uuid, jsonb, jsonb) FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.commit_single_salary_record_with_advances(uuid, integer, integer, uuid, jsonb, jsonb) FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.push_kpi_to_salary_records_atomic(integer, integer, jsonb) FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid) FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.commit_payroll_batch_records(uuid, integer, integer, text, text, boolean, uuid, jsonb, jsonb) FROM authenticated';
        EXECUTE 'REVOKE ALL ON FUNCTION public.commit_single_salary_record_with_advances(uuid, integer, integer, uuid, jsonb, jsonb) FROM authenticated';
        EXECUTE 'REVOKE ALL ON FUNCTION public.push_kpi_to_salary_records_atomic(integer, integer, jsonb) FROM authenticated';
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid) FROM authenticated';
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.commit_payroll_batch_records(uuid, integer, integer, text, text, boolean, uuid, jsonb, jsonb) TO service_role';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.commit_single_salary_record_with_advances(uuid, integer, integer, uuid, jsonb, jsonb) TO service_role';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.push_kpi_to_salary_records_atomic(integer, integer, jsonb) TO service_role';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid) TO service_role';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) TO service_role';
    END IF;
END;
$$;
