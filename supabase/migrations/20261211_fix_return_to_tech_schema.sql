-- Update the two RPCs installed by 20260807 in place, preserving their grants.
DO $migration$
DECLARE
    signature regprocedure;
    source text;
    changed text;
    old_log constant text := $old$INSERT INTO public.order_after_sale_stage_log (
            order_id,
            from_stage,$old$;
    new_log constant text := $new$INSERT INTO public.order_after_sale_stage_log (
            order_id,
            entity_type,
            entity_id,
            from_stage,$new$;
BEGIN
    FOREACH signature IN ARRAY ARRAY[
        'public.return_order_product_to_tech(uuid,text,uuid)'::regprocedure,
        'public.return_order_item_to_tech(uuid,text,uuid)'::regprocedure
    ] LOOP
        source := pg_get_functiondef(signature);
        IF signature = 'public.return_order_product_to_tech(uuid,text,uuid)'::regprocedure THEN
            changed := replace(source,
                E'completed_at = NULL,\n            updated_at = v_now\n        WHERE id = v_svc.id;',
                E'completed_at = NULL\n        WHERE id = v_svc.id;');
            changed := replace(changed,
                E'v_product.order_id,\n            COALESCE(v_product.after_sale_stage,',
                E'v_product.order_id,\n            ''order_product'',\n            p_product_id,\n            COALESCE(v_product.after_sale_stage,');
            changed := replace(changed, E'SELECT id, item_name\n        FROM public.order_product_services',
                E'SELECT id, item_name, status\n        FROM public.order_product_services');
            changed := replace(changed, E'END IF;\n\n        UPDATE public.order_product_services',
                E'END IF;\n\n        CONTINUE WHEN v_step_id IS NULL AND v_svc.status IN (''completed'', ''cancelled'');\n\n        UPDATE public.order_product_services');
            IF strpos(changed, E'completed_at = NULL\n        WHERE id = v_svc.id;') = 0
               OR strpos(changed, E'v_product.order_id,\n            ''order_product'',\n            p_product_id,') = 0
               OR strpos(changed, 'SELECT id, item_name, status') = 0
               OR strpos(changed, 'CONTINUE WHEN v_step_id IS NULL AND v_svc.status') = 0 THEN
                RAISE EXCEPTION 'Unexpected product return-to-tech definition';
            END IF;
        ELSE
            changed := replace(source,
                E'completed_at = NULL,\n        updated_at = v_now\n    WHERE id = p_item_id',
                E'completed_at = NULL\n    WHERE id = p_item_id');
            changed := replace(changed,
                E'v_item.order_id,\n            COALESCE(v_item.after_sale_stage,',
                E'v_item.order_id,\n            ''order_item'',\n            p_item_id,\n            COALESCE(v_item.after_sale_stage,');
            IF strpos(changed, E'completed_at = NULL\n    WHERE id = p_item_id') = 0
               OR strpos(changed, E'v_item.order_id,\n            ''order_item'',\n            p_item_id,') = 0 THEN
                RAISE EXCEPTION 'Unexpected order item return-to-tech definition';
            END IF;
        END IF;
        changed := replace(changed, old_log, new_log);
        changed := replace(changed, '''returned_to_tech''', '''backward_move''');
        IF strpos(changed, new_log) = 0 OR strpos(changed, '''backward_move''') = 0 THEN
            RAISE EXCEPTION 'Unexpected return-to-tech audit statements for %', signature;
        END IF;
        IF changed <> source THEN
            EXECUTE changed;
        END IF;
    END LOOP;
END
$migration$;
