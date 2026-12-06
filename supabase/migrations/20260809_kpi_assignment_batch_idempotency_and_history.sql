-- Forward-only reliability upgrade migration (LOCAL PREPARATION ONLY — do not auto-apply to production):
-- Safe to run whether an earlier version of 20260808 was already deployed OR alongside a fresh 20260808 -> 20260809 run.
--
-- What this migration guarantees:
--   1) Idempotently ensures `public.lock_kpi_assignments_for_payroll_sync()` and trigger
--      `trg_kpi_assignments_payroll_sync` on `public.employee_kpi_assignments`.
--   2) Idempotently replaces legacy `uq_employee_policy_active UNIQUE (employee_id, policy_id, is_active)`
--      with active-only partial unique index `idx_uq_employee_policy_active (employee_id, policy_id) WHERE is_active = true`
--      (creating the partial index BEFORE dropping the old constraint/index so there is zero unprotected window).
--   3) Creates durable request idempotency table `public.kpi_assignment_idempotency_requests` (RLS enabled,
--      service_role only) storing `(idempotency_key, request_hash, assigned_by, response_payload, created_at)`.
--   4) Replaces any earlier 2-arg or 4-arg `create_employee_kpi_assignments_batch_atomic` overload cleanly
--      (preventing PostgREST PGRST203 overload ambiguity) with the 5-arg atomic & idempotent version:
--        `public.create_employee_kpi_assignments_batch_atomic(p_assignments jsonb DEFAULT '[]'::jsonb, p_assigned_by uuid DEFAULT NULL, p_idempotency_key text DEFAULT NULL, p_request_hash text DEFAULT NULL, p_removals jsonb DEFAULT '[]'::jsonb)`
--      which:
--        * Enforces positive service_role caller allowlist + SECURITY DEFINER + SET search_path = public, pg_temp
--        * Validates client intent up-front (duplicate primary per employee, duplicate (employee_id, policy_id),
--          valid optional compensation_bucket allowlist, valid removal UUIDs) BEFORE locking/mutating
--        * Verifies origin-enabled `trg_kpi_assignments_payroll_sync` (`tgenabled IN ('O', 'A')`)
--        * Acquires shared `pg_advisory_xact_lock(88202608, 0)` FIRST so concurrent retries serialize cleanly
--        * Performs durable idempotency lookup & replay BEFORE reading mutable `kpi_policies` or `users`, hashing
--          ONLY stable client intent (never mutable server-derived `compensation_bucket` from `kpi_policies.code`)
--        * Derives `compensation_bucket` from `kpi_policies.code` INSIDE PostgreSQL only for non-replayed writes
--        * Executes `p_removals` (idempotently deactivating target assignments) and `p_assignments` atomically
--          in ONE transaction, persisting `{ results, removed_ids }` into `kpi_assignment_idempotency_requests`
--   5) Updates single-item convenience wrapper `public.create_employee_kpi_assignment_atomic(...)` to delegate
--      to the 5-arg batch RPC.

CREATE OR REPLACE FUNCTION public.lock_kpi_assignments_for_payroll_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(88202608, 0);
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.lock_kpi_assignments_for_payroll_sync() FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.lock_kpi_assignments_for_payroll_sync() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.lock_kpi_assignments_for_payroll_sync() FROM authenticated';
    END IF;

    -- Fail loudly if required core tables do not exist
    IF to_regclass('public.employee_kpi_assignments') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.employee_kpi_assignments must exist before applying migration 20260809';
    END IF;
    IF to_regclass('public.kpi_policies') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.kpi_policies must exist before applying migration 20260809';
    END IF;
    IF to_regclass('public.users') IS NULL THEN
        RAISE EXCEPTION 'REQUIRED_TABLE_MISSING: public.users must exist before applying migration 20260809';
    END IF;

    -- Ensure origin-enabled statement-level sync trigger is present even if an older 20260808 ran earlier
    EXECUTE 'DROP TRIGGER IF EXISTS trg_kpi_assignments_payroll_sync ON public.employee_kpi_assignments';
    EXECUTE 'CREATE TRIGGER trg_kpi_assignments_payroll_sync BEFORE INSERT OR UPDATE OR DELETE ON public.employee_kpi_assignments FOR EACH STATEMENT EXECUTE FUNCTION public.lock_kpi_assignments_for_payroll_sync()';

    -- Ensure active-only partial unique index exists BEFORE dropping legacy uq_employee_policy_active
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS idx_uq_employee_policy_active ON public.employee_kpi_assignments (employee_id, policy_id) WHERE is_active = true';
    EXECUTE 'ALTER TABLE public.employee_kpi_assignments DROP CONSTRAINT IF EXISTS uq_employee_policy_active';
    EXECUTE 'DROP INDEX IF EXISTS public.uq_employee_policy_active';
END;
$$;

CREATE TABLE IF NOT EXISTS public.kpi_assignment_idempotency_requests (
    idempotency_key text PRIMARY KEY,
    request_hash text NOT NULL,
    assigned_by uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
    response_payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kpi_assignment_idempotency_created_at
    ON public.kpi_assignment_idempotency_requests (created_at);

ALTER TABLE public.kpi_assignment_idempotency_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.kpi_assignment_idempotency_requests FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON TABLE public.kpi_assignment_idempotency_requests FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON TABLE public.kpi_assignment_idempotency_requests FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.kpi_assignment_idempotency_requests TO service_role';
    END IF;
END;
$$;

-- Drop earlier 2-arg and 4-arg overloads cleanly so PostgREST never encounters PGRST203 overload ambiguity
DROP FUNCTION IF EXISTS public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid);
DROP FUNCTION IF EXISTS public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid, text, text);

CREATE OR REPLACE FUNCTION public.create_employee_kpi_assignments_batch_atomic(
    p_assignments jsonb DEFAULT '[]'::jsonb,
    p_assigned_by uuid DEFAULT NULL,
    p_idempotency_key text DEFAULT NULL,
    p_request_hash text DEFAULT NULL,
    p_removals jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now timestamptz := now();
    v_caller_role text;
    v_idempotency_key text;
    v_request_hash text;
    v_existing_request_hash text;
    v_existing_response_payload jsonb;
    v_assignments_arr jsonb := COALESCE(p_assignments, '[]'::jsonb);
    v_removals_arr jsonb := COALESCE(p_removals, '[]'::jsonb);
    v_item jsonb;
    v_removal_elem jsonb;
    v_removal_id uuid;
    v_employee_id uuid;
    v_policy_id uuid;
    v_assignment_type text;
    v_explicit_bucket text;
    v_effective_bucket text;
    v_policy_code text;
    v_explicit_effective_from text;
    v_effective_date date;
    v_seen_primary_employees uuid[] := ARRAY[]::uuid[];
    v_seen_employee_policies text[] := ARRAY[]::text[];
    v_seen_removal_ids uuid[] := ARRAY[]::uuid[];
    v_pair_key text;
    v_canonical_items jsonb := '[]'::jsonb;
    v_canonical_removals jsonb := '[]'::jsonb;
    v_expected_policy_count integer := 0;
    v_locked_policy_count integer := 0;
    v_expected_removal_count integer := 0;
    v_locked_removal_count integer := 0;
    v_expected_employee_count integer := 0;
    v_locked_employee_count integer := 0;
    v_rem_emp_id uuid;
    v_rem_pol_id uuid;
    v_rem_type text;
    v_rem_active boolean;
    v_row_count integer;
    v_inserted jsonb;
    v_results jsonb := '[]'::jsonb;
    v_removed_ids jsonb := '[]'::jsonb;
BEGIN
    -- Positive service_role allowlist (or direct superuser/service_role DB session without JWT claim)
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

    IF jsonb_typeof(v_assignments_arr) <> 'array'
       OR jsonb_typeof(v_removals_arr) <> 'array'
       OR (jsonb_array_length(v_assignments_arr) = 0 AND jsonb_array_length(v_removals_arr) = 0)
    THEN
        RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENTS_PAYLOAD' USING ERRCODE = '22023';
    END IF;

    v_idempotency_key := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    IF v_idempotency_key IS NOT NULL AND char_length(v_idempotency_key) > 255 THEN
        RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENT_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
    END IF;

    -- Validate EVERY assignment item up-front (fields, types, duplicate primary per employee, duplicate pair)
    -- preserving stable client intent (NULL when compensation_bucket or effective_from was not supplied).
    FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(v_assignments_arr) WITH ORDINALITY AS t(elem, ord)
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

        v_employee_id := btrim(v_item->>'employee_id')::uuid;
        v_policy_id := btrim(v_item->>'policy_id')::uuid;
        v_assignment_type := v_item->>'assignment_type';
        IF v_assignment_type IS NULL OR v_assignment_type NOT IN ('primary', 'secondary') THEN
            RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENT_TYPE' USING ERRCODE = '22023';
        END IF;

        v_explicit_bucket := NULLIF(btrim(COALESCE(v_item->>'compensation_bucket', '')), '');
        IF v_explicit_bucket IS NOT NULL
           AND v_explicit_bucket NOT IN (
               'teamlead_sale',
               'teamlead_tech',
               'manager_store',
               'marketing',
               'sale_personal',
               'technician_personal',
               'general'
           )
        THEN
            RAISE EXCEPTION 'INVALID_KPI_COMPENSATION_BUCKET' USING ERRCODE = '22023';
        END IF;

        v_explicit_effective_from := NULLIF(btrim(COALESCE(v_item->>'effective_from', '')), '');
        IF v_explicit_effective_from IS NOT NULL THEN
            v_effective_date := v_explicit_effective_from::date;
            v_explicit_effective_from := to_char(v_effective_date, 'YYYY-MM-DD');
        END IF;

        IF v_assignment_type = 'primary' THEN
            IF v_employee_id = ANY(v_seen_primary_employees) THEN
                RAISE EXCEPTION 'DUPLICATE_PRIMARY_IN_KPI_ASSIGNMENT_BATCH' USING ERRCODE = '22023';
            END IF;
            v_seen_primary_employees := array_append(v_seen_primary_employees, v_employee_id);
        END IF;

        v_pair_key := v_employee_id::text || ':' || v_policy_id::text;
        IF v_pair_key = ANY(v_seen_employee_policies) THEN
            RAISE EXCEPTION 'DUPLICATE_POLICY_IN_KPI_ASSIGNMENT_BATCH' USING ERRCODE = '22023';
        END IF;
        v_seen_employee_policies := array_append(v_seen_employee_policies, v_pair_key);

        v_canonical_items := v_canonical_items || jsonb_build_array(
            jsonb_build_object(
                'employee_id', v_employee_id::text,
                'policy_id', v_policy_id::text,
                'assignment_type', v_assignment_type,
                'compensation_bucket', v_explicit_bucket,
                'effective_from', v_explicit_effective_from
            )
        );
    END LOOP;

    -- Validate EVERY removal UUID up-front (deduplicating cleanly in caller order)
    FOR v_removal_elem IN
        SELECT elem
        FROM jsonb_array_elements(v_removals_arr) WITH ORDINALITY AS t(elem, ord)
        ORDER BY ord
    LOOP
        IF v_removal_elem IS NULL OR jsonb_typeof(v_removal_elem) <> 'string' THEN
            RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENTS_PAYLOAD' USING ERRCODE = '22023';
        END IF;
        IF NULLIF(btrim(v_removal_elem #>> '{}'), '') IS NULL THEN
            RAISE EXCEPTION 'INVALID_KPI_ASSIGNMENTS_PAYLOAD' USING ERRCODE = '22023';
        END IF;
        v_removal_id := btrim(v_removal_elem #>> '{}')::uuid;
        IF NOT (v_removal_id = ANY(v_seen_removal_ids)) THEN
            v_seen_removal_ids := array_append(v_seen_removal_ids, v_removal_id);
            v_canonical_removals := v_canonical_removals || jsonb_build_array(v_removal_id::text);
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

    IF v_idempotency_key IS NOT NULL AND to_regclass('public.kpi_assignment_idempotency_requests') IS NULL THEN
        RAISE EXCEPTION 'KPI_ASSIGNMENT_IDEMPOTENCY_TABLE_MISSING' USING ERRCODE = '55000';
    END IF;

    -- Acquire shared advisory lock FIRST so concurrent retries with the same idempotency_key serialize
    -- cleanly (and remain serialized with KPI pushes and payroll commits without deadlocks).
    PERFORM pg_advisory_xact_lock(88202608, 0);

    -- Durable request idempotency lookup & payload conflict detection BEFORE reading mutable kpi_policies/users.
    -- Because v_request_hash is computed purely from stable client intent (never mutable kpi_policies.code),
    -- policy renames, deactivations, or deletions between commit and retry never trigger false 409/404 errors.
    IF v_idempotency_key IS NOT NULL THEN
        v_request_hash := COALESCE(
            NULLIF(btrim(COALESCE(p_request_hash, '')), ''),
            encode(
                pg_catalog.sha256(
                    convert_to(
                        jsonb_build_object(
                            'assigned_by', COALESCE(p_assigned_by::text, ''),
                            'assignments', v_canonical_items,
                            'removals', v_canonical_removals
                        )::text,
                        'UTF8'
                    )
                ),
                'hex'
            )
        );

        SELECT r.request_hash, r.response_payload
        INTO v_existing_request_hash, v_existing_response_payload
        FROM public.kpi_assignment_idempotency_requests r
        WHERE r.idempotency_key = v_idempotency_key
        FOR UPDATE;

        IF FOUND THEN
            IF v_existing_request_hash IS DISTINCT FROM v_request_hash THEN
                RAISE EXCEPTION 'KPI_ASSIGNMENT_IDEMPOTENCY_CONFLICT' USING ERRCODE = 'P0001';
            END IF;
            RETURN v_existing_response_payload || jsonb_build_object('replayed', true);
        END IF;
    END IF;

    -- Non-replayed write path: lock & verify all referenced active kpi_policies in deterministic order
    IF jsonb_array_length(v_canonical_items) > 0 THEN
        SELECT COUNT(DISTINCT (elem->>'policy_id')::uuid)
        INTO v_expected_policy_count
        FROM jsonb_array_elements(v_canonical_items) AS elem;

        PERFORM 1
        FROM public.kpi_policies kp
        WHERE kp.id IN (
            SELECT DISTINCT (elem->>'policy_id')::uuid
            FROM jsonb_array_elements(v_canonical_items) AS elem
        )
          AND kp.is_active = true
        ORDER BY kp.id
        FOR SHARE;

        GET DIAGNOSTICS v_locked_policy_count = ROW_COUNT;
        IF v_locked_policy_count <> v_expected_policy_count THEN
            RAISE EXCEPTION 'KPI_POLICY_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
    END IF;

    -- Strict monotonic lock hierarchy: advisory_lock -> idempotency -> kpi_policies -> users -> employee_kpi_assignments
    -- Lock & verify all target users referenced by assignments in deterministic order
    IF jsonb_array_length(v_canonical_items) > 0 THEN
        SELECT COUNT(DISTINCT (elem->>'employee_id')::uuid)
        INTO v_expected_employee_count
        FROM jsonb_array_elements(v_canonical_items) AS elem;

        PERFORM 1
        FROM public.users u
        WHERE u.id IN (
            SELECT DISTINCT (elem->>'employee_id')::uuid
            FROM jsonb_array_elements(v_canonical_items) AS elem
        )
        ORDER BY u.id
        FOR UPDATE;

        GET DIAGNOSTICS v_locked_employee_count = ROW_COUNT;
        IF v_locked_employee_count <> v_expected_employee_count THEN
            RAISE EXCEPTION 'KPI_EMPLOYEE_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
    END IF;

    -- Also lock users referenced by removals (deterministic order) before locking employee_kpi_assignments
    IF array_length(v_seen_removal_ids, 1) IS NOT NULL THEN
        PERFORM 1
        FROM public.users u
        WHERE u.id IN (
            SELECT DISTINCT a.employee_id
            FROM public.employee_kpi_assignments a
            WHERE a.id = ANY(v_seen_removal_ids)
        )
        ORDER BY u.id
        FOR UPDATE;
    END IF;

    -- Lock all target removal rows and all existing assignments for all target employees in one deterministic pass
    PERFORM 1
    FROM public.employee_kpi_assignments a
    WHERE a.id = ANY(v_seen_removal_ids)
       OR a.employee_id IN (
            SELECT DISTINCT (elem->>'employee_id')::uuid
            FROM jsonb_array_elements(v_canonical_items) AS elem
            UNION
            SELECT DISTINCT r.employee_id
            FROM public.employee_kpi_assignments r
            WHERE r.id = ANY(v_seen_removal_ids)
        )
    ORDER BY a.id
    FOR UPDATE;

    -- Verify every requested removal assignment ID actually exists (now under FOR UPDATE lock)
    IF array_length(v_seen_removal_ids, 1) IS NOT NULL THEN
        v_expected_removal_count := array_length(v_seen_removal_ids, 1);

        SELECT COUNT(*)
        INTO v_locked_removal_count
        FROM public.employee_kpi_assignments a
        WHERE a.id = ANY(v_seen_removal_ids);

        IF v_locked_removal_count <> v_expected_removal_count THEN
            RAISE EXCEPTION 'KPI_ASSIGNMENT_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
    END IF;

    -- Phase A: Apply removals FIRST (idempotent if already deactivated — never blocks remaining changes)
    IF array_length(v_seen_removal_ids, 1) IS NOT NULL THEN
        FOREACH v_removal_id IN ARRAY v_seen_removal_ids
        LOOP
            SELECT a.employee_id, a.policy_id, a.assignment_type, a.is_active
            INTO v_rem_emp_id, v_rem_pol_id, v_rem_type, v_rem_active
            FROM public.employee_kpi_assignments a
            WHERE a.id = v_removal_id;

            IF v_rem_active THEN
                UPDATE public.employee_kpi_assignments
                SET is_active = false,
                    effective_to = CURRENT_DATE,
                    updated_at = v_now
                WHERE id = v_removal_id;

                IF v_rem_type = 'primary' THEN
                    UPDATE public.users
                    SET kpi_policy_id = NULL
                    WHERE id = v_rem_emp_id
                      AND kpi_policy_id = v_rem_pol_id;
                END IF;
            END IF;

            v_removed_ids := v_removed_ids || jsonb_build_array(v_removal_id::text);
        END LOOP;
    END IF;

    -- Phase B: Apply assignments SECOND inside the exact same transaction (all-or-nothing)
    FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(v_canonical_items) WITH ORDINALITY AS t(elem, ord)
        ORDER BY ord
    LOOP
        v_employee_id := (v_item->>'employee_id')::uuid;
        v_policy_id := (v_item->>'policy_id')::uuid;
        v_assignment_type := v_item->>'assignment_type';
        v_explicit_bucket := NULLIF(v_item->>'compensation_bucket', '');
        v_effective_date := COALESCE(NULLIF(v_item->>'effective_from', '')::date, CURRENT_DATE);

        IF v_explicit_bucket IS NOT NULL THEN
            v_effective_bucket := v_explicit_bucket;
        ELSE
            SELECT COALESCE(kp.code, '')
            INTO v_policy_code
            FROM public.kpi_policies kp
            WHERE kp.id = v_policy_id;

            v_effective_bucket := CASE
                WHEN v_policy_code LIKE '%TEAMLEAD_SALE%' THEN 'teamlead_sale'
                WHEN v_policy_code LIKE '%LEAD_KYTHUAT%' THEN 'teamlead_tech'
                WHEN v_policy_code LIKE '%QUANLY%' THEN 'manager_store'
                WHEN v_policy_code LIKE '%MARKETING%' THEN 'marketing'
                WHEN v_policy_code LIKE '%SALE%' THEN 'sale_personal'
                WHEN v_policy_code LIKE '%KYTHUAT%' THEN 'technician_personal'
                ELSE 'general'
            END;
        END IF;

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
            v_effective_bucket,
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

    IF v_idempotency_key IS NOT NULL THEN
        INSERT INTO public.kpi_assignment_idempotency_requests (
            idempotency_key,
            request_hash,
            assigned_by,
            response_payload
        ) VALUES (
            v_idempotency_key,
            v_request_hash,
            p_assigned_by,
            jsonb_build_object('results', v_results, 'removed_ids', v_removed_ids)
        );
    END IF;

    RETURN jsonb_build_object('results', v_results, 'removed_ids', v_removed_ids, 'replayed', false);
END;
$$;

-- Single-assignment convenience wrapper delegating to the 5-arg idempotent batch RPC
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
        p_assigned_by,
        NULL,
        NULL,
        '[]'::jsonb
    );
    RETURN jsonb_build_object('assignment', v_batch_result->'results'->0);
END;
$$;

REVOKE ALL ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid, text, text, jsonb) FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid, text, text, jsonb) FROM authenticated';
        EXECUTE 'REVOKE ALL ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.create_employee_kpi_assignments_batch_atomic(jsonb, uuid, text, text, jsonb) TO service_role';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.create_employee_kpi_assignment_atomic(uuid, uuid, text, text, date, uuid) TO service_role';
    END IF;
END;
$$;
