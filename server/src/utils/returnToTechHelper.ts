import { ApiError } from '../middleware/errorHandler.js';
import { supabaseAdmin } from '../config/supabase.js';

export interface SupabaseMutationResult {
    error?: { message?: string | null; code?: string | null } | null;
}

export interface NamedSupabaseStep {
    label: string;
    run: () => Promise<SupabaseMutationResult | void>;
}

export async function restoreReworkedItemToAfterSale(
    entityType: 'order_product' | 'order_item',
    entityId: string,
    orderId: string,
    userId: string | null,
): Promise<void> {
    const { data: lastMove, error: logError } = await supabaseAdmin
        .from('order_after_sale_stage_log')
        .select('to_stage')
        .eq('order_id', orderId)
        .eq('entity_type', entityType)
        .eq('entity_id', entityId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
    if (logError) throw new ApiError('Không thể đọc lịch sử trả kỹ thuật: ' + logError.message, 500);
    if (lastMove?.to_stage !== 'workflow') return;

    if (entityType === 'order_product') {
        const { data: remaining, error } = await supabaseAdmin
            .from('order_product_services')
            .select('id')
            .eq('order_product_id', entityId)
            .not('status', 'in', '(completed,cancelled)')
            .limit(1);
        if (error) throw new ApiError('Không thể kiểm tra dịch vụ đang làm lại: ' + error.message, 500);
        if (remaining?.length) return;
    }

    const table = entityType === 'order_product' ? 'order_products' : 'order_items';
    const { data: updated, error } = await supabaseAdmin
        .from(table)
        .update({
            status: 'completed',
            current_phase: 'after_sale',
            phase_stage: 'after1',
            after_sale_stage: 'after1',
            completed_at: new Date().toISOString(),
        })
        .eq('id', entityId)
        .eq('current_phase', 'workflow')
        .is('after_sale_stage', null)
        .select('id')
        .maybeSingle();
    if (error) throw new ApiError('Không thể chuyển hạng mục đã làm lại về Ảnh hoàn thiện: ' + error.message, 500);
    if (!updated) return;

    const { error: auditError } = await supabaseAdmin.from('order_after_sale_stage_log').insert({
        order_id: orderId,
        entity_type: entityType,
        entity_id: entityId,
        from_stage: 'workflow',
        to_stage: 'after1',
        notes: 'Kỹ thuật đã hoàn thành làm lại',
        created_by: userId,
    });
    if (auditError) console.error('[return-to-tech] Unable to record return to After Sale:', auditError.message);
}

/**
 * Only fall back from atomic SQL RPC when the function itself is not deployed yet.
 * Never mask internal SQL/table/constraint errors inside an existing RPC.
 */
export function isMissingReturnToTechRpcError(
    rpcErr: { code?: string | null; message?: string | null } | null | undefined,
    functionName: 'return_order_product_to_tech' | 'return_order_item_to_tech'
): boolean {
    if (!rpcErr) return false;
    const msg = String(rpcErr.message || '');
    if (rpcErr.code === 'PGRST202' || rpcErr.code === '42883') return true;
    if (msg.includes('Could not find the function')) return true;
    const fnMissingRegex = new RegExp(`function\\s+[^\\n]*${functionName}[^\\n]*does not exist`, 'i');
    return fnMissingRegex.test(msg);
}

/**
 * Execute compensating rollback steps in sequence and collect every Supabase error or exception.
 */
export async function runCompensatingRollback(
    context: string,
    steps: NamedSupabaseStep[]
): Promise<string[]> {
    const errors: string[] = [];
    for (const step of steps) {
        try {
            const result = await step.run();
            if (result && result.error) {
                const detail = `${step.label}: ${result.error.message || result.error.code || 'unknown error'}`;
                errors.push(detail);
                console.error(`[${context}] Rollback error (${detail})`);
            }
        } catch (err: any) {
            const detail = `${step.label}: ${err?.message || String(err)}`;
            errors.push(detail);
            console.error(`[${context}] Rollback exception (${detail})`);
        }
    }
    return errors;
}

/**
 * Combine the triggering mutation error with any compensating rollback failures so partial state is never hidden.
 */
export function wrapMutationWithRollbackErrors(
    context: string,
    mutationErr: unknown,
    rollbackErrors: string[]
): unknown {
    if (rollbackErrors.length === 0) return mutationErr;
    console.error(`[${context}] CRITICAL: Compensating rollback incomplete:`, rollbackErrors);
    const baseMsg = mutationErr instanceof Error ? mutationErr.message : String(mutationErr);
    const statusCode = mutationErr instanceof ApiError ? mutationErr.statusCode : 500;
    return new ApiError(
        `${baseMsg} (Cảnh báo: hoàn tác tự động gặp lỗi cục bộ: ${rollbackErrors.join('; ')})`,
        statusCode
    );
}

/**
 * Execute post-mutation audit log writes, inspecting every returned Supabase error and exception.
 */
export async function runCheckedAuditWrites(
    context: string,
    writes: NamedSupabaseStep[]
): Promise<string[]> {
    const warnings: string[] = [];
    for (const write of writes) {
        try {
            const result = await write.run();
            if (result && result.error) {
                const detail = `${write.label}: ${result.error.message || result.error.code || 'unknown error'}`;
                warnings.push(detail);
                console.error(`[${context}] Audit write error (${detail})`);
            }
        } catch (err: any) {
            const detail = `${write.label}: ${err?.message || String(err)}`;
            warnings.push(detail);
            console.error(`[${context}] Audit write exception (${detail})`);
        }
    }
    return warnings;
}
