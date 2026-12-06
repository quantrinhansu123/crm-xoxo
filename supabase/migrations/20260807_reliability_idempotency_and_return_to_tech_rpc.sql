-- Reliability migration (LOCAL PREPARATION ONLY — do not auto-apply to production):
-- 1) Partial unique index for active transaction idempotency keys (prevents concurrent duplicate vouchers).
-- 2) Atomic, retry-safe PL/pgSQL RPCs for returning an After-Sale product/item back to its previous technical workflow room.
--    Security: SECURITY DEFINER with safe search_path (public, pg_temp), restricted exclusively to service_role
--    (revoked from PUBLIC, anon, authenticated) plus positive allowlist check requiring service_role
--    (or direct superuser/service_role DB session when no JWT claim is present).

CREATE UNIQUE INDEX IF NOT EXISTS ux_transactions_active_idempotency_key
ON public.transactions (
    type,
    COALESCE(order_id, '00000000-0000-0000-0000-000000000000'::uuid),
    btrim(metadata->>'idempotency_key')
)
WHERE status IS DISTINCT FROM 'cancelled'
  AND metadata IS NOT NULL
  AND jsonb_typeof(metadata) = 'object'
  AND btrim(COALESCE(metadata->>'idempotency_key', '')) <> '';

CREATE OR REPLACE FUNCTION public.return_order_product_to_tech(
    p_product_id uuid,
    p_reason text DEFAULT NULL,
    p_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now timestamptz := now();
    v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
    v_rework_note text;
    v_caller_role text;
    v_product record;
    v_svc record;
    v_active_step_id uuid;
    v_active_step_dept text;
    v_step_id uuid;
    v_step_name text;
    v_step_notes text;
    v_step_dept_name text;
    v_dept_name text;
    v_reopened_step_ids uuid[] := ARRAY[]::uuid[];
    v_reopened_dept_names text[] := ARRAY[]::text[];
    v_next_phase_stage text;
    v_updated_product jsonb;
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

    SELECT id, order_id, name, product_code, current_phase, after_sale_stage
    INTO v_product
    FROM public.order_products
    WHERE id = p_product_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_PRODUCT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- Retry/idempotency guard: if product is already back in technical workflow (not in after_sale),
    -- return its currently active workflow steps without reopening a second historical step or duplicating logs.
    IF v_product.current_phase = 'workflow' AND v_product.after_sale_stage IS NULL THEN
        SELECT
            COALESCE(array_agg(s.id ORDER BY s.step_order DESC), ARRAY[]::uuid[]),
            COALESCE(array_agg(DISTINCT COALESCE(d.name, s.step_name)) FILTER (WHERE COALESCE(d.name, s.step_name) IS NOT NULL), ARRAY[]::text[])
        INTO v_reopened_step_ids, v_reopened_dept_names
        FROM public.order_product_services ops
        JOIN public.order_item_steps s ON s.order_product_service_id = ops.id
        LEFT JOIN public.departments d ON d.id = s.department_id
        WHERE ops.order_product_id = p_product_id
          AND s.status IN ('assigned', 'in_progress');

        SELECT to_jsonb(op.*)
        INTO v_updated_product
        FROM public.order_products op
        WHERE op.id = p_product_id;

        RETURN jsonb_build_object(
            'product', v_updated_product,
            'reopened_step_ids', to_jsonb(v_reopened_step_ids),
            'department_names', to_jsonb(v_reopened_dept_names),
            'already_in_workflow', true
        );
    END IF;

    v_rework_note := '[Khách chưa ưng - làm lại]' || COALESCE(' ' || v_reason, '');

    FOR v_svc IN
        SELECT id, item_name
        FROM public.order_product_services
        WHERE order_product_id = p_product_id
        ORDER BY created_at ASC, id ASC
        FOR UPDATE
    LOOP
        v_active_step_id := NULL;
        v_active_step_dept := NULL;
        v_step_id := NULL;
        v_step_name := NULL;
        v_step_notes := NULL;
        v_step_dept_name := NULL;
        v_dept_name := NULL;

        -- Defense-in-depth: if this service already has an active step (assigned/in_progress),
        -- reuse it instead of reopening an older completed historical step.
        SELECT s.id, COALESCE(d.name, s.step_name)
        INTO v_active_step_id, v_active_step_dept
        FROM public.order_item_steps s
        LEFT JOIN public.departments d ON d.id = s.department_id
        WHERE s.order_product_service_id = v_svc.id
          AND s.status IN ('assigned', 'in_progress')
        ORDER BY s.step_order DESC
        LIMIT 1
        FOR UPDATE OF s;

        IF v_active_step_id IS NOT NULL THEN
            v_step_id := v_active_step_id;
            v_dept_name := v_active_step_dept;
            v_reopened_step_ids := array_append(v_reopened_step_ids, v_step_id);
            IF v_dept_name IS NOT NULL AND NOT (v_dept_name = ANY(v_reopened_dept_names)) THEN
                v_reopened_dept_names := array_append(v_reopened_dept_names, v_dept_name);
            END IF;
        ELSE
            SELECT s.id, s.step_name, s.notes, d.name
            INTO v_step_id, v_step_name, v_step_notes, v_step_dept_name
            FROM public.order_item_steps s
            LEFT JOIN public.departments d ON d.id = s.department_id
            WHERE s.order_product_service_id = v_svc.id
            ORDER BY
                CASE WHEN s.status = 'completed' THEN 0 ELSE 1 END ASC,
                s.completed_at DESC NULLS LAST,
                s.step_order DESC
            LIMIT 1
            FOR UPDATE OF s;

            IF v_step_id IS NOT NULL THEN
                v_dept_name := COALESCE(v_step_dept_name, v_step_name);
                v_reopened_step_ids := array_append(v_reopened_step_ids, v_step_id);
                IF v_dept_name IS NOT NULL AND NOT (v_dept_name = ANY(v_reopened_dept_names)) THEN
                    v_reopened_dept_names := array_append(v_reopened_dept_names, v_dept_name);
                END IF;

                UPDATE public.order_item_steps
                SET status = 'assigned',
                    completed_at = NULL,
                    notes = CASE
                        WHEN NULLIF(btrim(COALESCE(v_step_notes, '')), '') IS NOT NULL
                            THEN v_step_notes || E'\n' || v_rework_note
                        ELSE v_rework_note
                    END,
                    updated_at = v_now
                WHERE id = v_step_id;
            END IF;
        END IF;

        UPDATE public.order_product_services
        SET status = 'in_progress',
            current_phase = 'workflow',
            phase_stage = CASE WHEN v_step_id IS NOT NULL THEN 'room_active' ELSE 'waiting' END,
            completed_at = NULL,
            updated_at = v_now
        WHERE id = v_svc.id;

        INSERT INTO public.order_workflow_step_log (
            entity_id,
            order_item_step_id,
            action,
            step_name,
            notes,
            created_by
        ) VALUES (
            v_svc.id,
            v_step_id,
            'returned_to_tech',
            COALESCE(v_dept_name, 'Phòng kỹ thuật'),
            'Khách chưa ưng — trả lại phòng kỹ thuật cũ' || COALESCE(': ' || v_reason, ''),
            p_user_id
        );
    END LOOP;

    v_next_phase_stage := CASE WHEN COALESCE(array_length(v_reopened_step_ids, 1), 0) > 0 THEN 'room_active' ELSE 'waiting' END;

    UPDATE public.order_products
    SET status = 'processing',
        current_phase = 'workflow',
        phase_stage = v_next_phase_stage,
        after_sale_stage = NULL,
        completed_at = NULL,
        updated_at = v_now
    WHERE id = p_product_id
    RETURNING to_jsonb(public.order_products.*) INTO v_updated_product;

    IF v_product.order_id IS NOT NULL THEN
        UPDATE public.orders
        SET status = 'in_progress',
            updated_at = v_now
        WHERE id = v_product.order_id
          AND status IS DISTINCT FROM 'cancelled';

        INSERT INTO public.order_after_sale_stage_log (
            order_id,
            from_stage,
            to_stage,
            notes,
            created_by
        ) VALUES (
            v_product.order_id,
            COALESCE(v_product.after_sale_stage, 'after1'),
            'workflow',
            'Trả SP ' || COALESCE(v_product.name, v_product.product_code, '') || ' về phòng kỹ thuật cũ'
                || CASE WHEN COALESCE(array_length(v_reopened_dept_names, 1), 0) > 0 THEN ' (' || array_to_string(v_reopened_dept_names, ', ') || ')' ELSE '' END
                || COALESCE(': ' || v_reason, ''),
            p_user_id
        );

        -- Omit photos column so PostgreSQL applies the table default (works for both text[] and jsonb schemas)
        INSERT INTO public.order_item_status_log (
            order_id,
            entity_type,
            entity_id,
            from_status,
            to_status,
            reason,
            notes,
            created_by
        ) VALUES (
            v_product.order_id,
            'order_product',
            p_product_id,
            COALESCE(v_product.after_sale_stage, 'after_sale'),
            'processing',
            COALESCE(v_reason, 'Khách chưa ưng, yêu cầu hoàn thiện lại'),
            CASE WHEN COALESCE(array_length(v_reopened_dept_names, 1), 0) > 0
                THEN 'Trả lại phòng: ' || array_to_string(v_reopened_dept_names, ', ')
                ELSE 'Trả lại quy trình kỹ thuật'
            END,
            p_user_id
        );
    END IF;

    RETURN jsonb_build_object(
        'product', v_updated_product,
        'reopened_step_ids', to_jsonb(v_reopened_step_ids),
        'department_names', to_jsonb(v_reopened_dept_names),
        'already_in_workflow', false
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.return_order_item_to_tech(
    p_item_id uuid,
    p_reason text DEFAULT NULL,
    p_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now timestamptz := now();
    v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
    v_rework_note text;
    v_caller_role text;
    v_item record;
    v_active_step_id uuid := NULL;
    v_active_step_dept text := NULL;
    v_step_id uuid := NULL;
    v_step_name text := NULL;
    v_step_notes text := NULL;
    v_step_dept_name text := NULL;
    v_dept_name text := NULL;
    v_updated_item jsonb;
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

    SELECT id, order_id, item_name, current_phase, after_sale_stage
    INTO v_item
    FROM public.order_items
    WHERE id = p_item_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_ITEM_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- Retry/idempotency guard: if item is already in technical workflow (not in after_sale),
    -- return idempotently without reopening a second historical step or writing duplicate logs.
    IF v_item.current_phase = 'workflow' AND v_item.after_sale_stage IS NULL THEN
        SELECT COALESCE(d.name, s.step_name)
        INTO v_dept_name
        FROM public.order_item_steps s
        LEFT JOIN public.departments d ON d.id = s.department_id
        WHERE s.order_item_id = p_item_id
          AND s.status IN ('assigned', 'in_progress')
        ORDER BY s.step_order DESC
        LIMIT 1;

        SELECT to_jsonb(oi.*)
        INTO v_updated_item
        FROM public.order_items oi
        WHERE oi.id = p_item_id;

        RETURN jsonb_build_object(
            'item', v_updated_item,
            'department_name', v_dept_name,
            'already_in_workflow', true
        );
    END IF;

    v_rework_note := '[Khách chưa ưng - làm lại]' || COALESCE(' ' || v_reason, '');

    -- Defense-in-depth: reuse already active step instead of reopening a second historical completed step.
    SELECT s.id, COALESCE(d.name, s.step_name)
    INTO v_active_step_id, v_active_step_dept
    FROM public.order_item_steps s
    LEFT JOIN public.departments d ON d.id = s.department_id
    WHERE s.order_item_id = p_item_id
      AND s.status IN ('assigned', 'in_progress')
    ORDER BY s.step_order DESC
    LIMIT 1
    FOR UPDATE OF s;

    IF v_active_step_id IS NOT NULL THEN
        v_step_id := v_active_step_id;
        v_dept_name := v_active_step_dept;
    ELSE
        SELECT s.id, s.step_name, s.notes, d.name
        INTO v_step_id, v_step_name, v_step_notes, v_step_dept_name
        FROM public.order_item_steps s
        LEFT JOIN public.departments d ON d.id = s.department_id
        WHERE s.order_item_id = p_item_id
        ORDER BY
            CASE WHEN s.status = 'completed' THEN 0 ELSE 1 END ASC,
            s.completed_at DESC NULLS LAST,
            s.step_order DESC
        LIMIT 1
        FOR UPDATE OF s;

        IF v_step_id IS NOT NULL THEN
            v_dept_name := COALESCE(v_step_dept_name, v_step_name);
            UPDATE public.order_item_steps
            SET status = 'assigned',
                completed_at = NULL,
                notes = CASE
                    WHEN NULLIF(btrim(COALESCE(v_step_notes, '')), '') IS NOT NULL
                        THEN v_step_notes || E'\n' || v_rework_note
                    ELSE v_rework_note
                END,
                updated_at = v_now
            WHERE id = v_step_id;
        END IF;
    END IF;

    UPDATE public.order_items
    SET status = 'in_progress',
        current_phase = 'workflow',
        phase_stage = CASE WHEN v_step_id IS NOT NULL THEN 'room_active' ELSE 'waiting' END,
        after_sale_stage = NULL,
        completed_at = NULL,
        updated_at = v_now
    WHERE id = p_item_id
    RETURNING to_jsonb(public.order_items.*) INTO v_updated_item;

    IF v_item.order_id IS NOT NULL THEN
        UPDATE public.orders
        SET status = 'in_progress',
            updated_at = v_now
        WHERE id = v_item.order_id
          AND status IS DISTINCT FROM 'cancelled';

        INSERT INTO public.order_after_sale_stage_log (
            order_id,
            from_stage,
            to_stage,
            notes,
            created_by
        ) VALUES (
            v_item.order_id,
            COALESCE(v_item.after_sale_stage, 'after1'),
            'workflow',
            'Trả về phòng kỹ thuật cũ' || COALESCE(' (' || v_dept_name || ')', '') || COALESCE(': ' || v_reason, ''),
            p_user_id
        );
    END IF;

    INSERT INTO public.order_workflow_step_log (
        entity_id,
        order_item_step_id,
        action,
        step_name,
        notes,
        created_by
    ) VALUES (
        p_item_id,
        v_step_id,
        'returned_to_tech',
        COALESCE(v_dept_name, 'Phòng kỹ thuật'),
        'Khách chưa ưng — trả lại phòng kỹ thuật cũ' || COALESCE(': ' || v_reason, ''),
        p_user_id
    );

    RETURN jsonb_build_object(
        'item', v_updated_item,
        'department_name', v_dept_name,
        'already_in_workflow', false
    );
END;
$$;

-- Restrict EXECUTE strictly to service_role (never PUBLIC, anon, or authenticated)
REVOKE ALL ON FUNCTION public.return_order_product_to_tech(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.return_order_item_to_tech(uuid, text, uuid) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.return_order_product_to_tech(uuid, text, uuid) FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.return_order_item_to_tech(uuid, text, uuid) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.return_order_product_to_tech(uuid, text, uuid) FROM authenticated';
        EXECUTE 'REVOKE ALL ON FUNCTION public.return_order_item_to_tech(uuid, text, uuid) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.return_order_product_to_tech(uuid, text, uuid) TO service_role';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.return_order_item_to_tech(uuid, text, uuid) TO service_role';
    END IF;
END;
$$;
