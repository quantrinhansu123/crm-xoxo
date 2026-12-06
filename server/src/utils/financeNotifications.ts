import { supabaseAdmin } from '../config/supabase.js';
import {
    areWebhookEndpointsEqual,
    createWebhookEventId,
    fireWebhook,
    isN8nWebhookConfigured,
    notifyCrmMaster,
} from './webhookNotifier.js';
import { enrichFinanceWebhookPayload } from './webhookPayloadAliases.js';

type Actor = {
    id: string;
    name: string;
    role: string;
};

type NotifyFinanceEventParams = {
    event: string;
    title: string;
    message: string;
    data: Record<string, any>;
    actor?: Actor;
    recipientRoles?: string[];
    recipientUserIds?: Array<string | null | undefined>;
};

async function getNotificationRecipients(
    roles: string[],
    userIds: Array<string | null | undefined> = []
): Promise<string[]> {
    const recipients = new Set<string>();

    userIds.filter(Boolean).forEach(userId => recipients.add(userId as string));

    const { data: users, error } = await supabaseAdmin
        .from('users')
        .select('id')
        .in('role', roles);

    if (error) {
        console.error('[FinanceNotifications] Error fetching recipients:', error);
        return Array.from(recipients);
    }

    (users || []).forEach(user => recipients.add(user.id));
    return Array.from(recipients);
}

export async function notifyFinanceEvent({
    event,
    title,
    message,
    data,
    actor,
    recipientRoles = ['admin', 'manager', 'accountant'],
    recipientUserIds = [],
}: NotifyFinanceEventParams): Promise<void> {
    const eventId =
        typeof data.event_id === 'string' && data.event_id.trim()
            ? data.event_id.trim()
            : data.transaction_id
                ? `${event}:${data.transaction_id}`
                : createWebhookEventId();

    const payload = enrichFinanceWebhookPayload(event, {
        ...data,
        event,
        event_id: eventId,
        actor_id: actor?.id,
        actor_name: actor?.name,
        actor_role: actor?.role,
        occurred_at: new Date().toISOString(),
    }, actor);

    if (event === 'payment_voucher.created') {
        // Phiếu chi dùng chung 1 event_id để downstream có thể chống trùng lặp.
        // Luôn gửi CRM Master (luồng Telegram chính); chỉ gửi thêm N8N_WEBHOOK_URL khi cấu hình và trỏ endpoint khác.
        const expensePayload = {
            ...payload,
            event_id: eventId,
            type: 'expense',
            transaction_type: 'expense',
        };
        notifyCrmMaster('payment_voucher.created', expensePayload);
        if (isN8nWebhookConfigured() && !areWebhookEndpointsEqual()) {
            fireWebhook(event, expensePayload);
        }
    } else {
        fireWebhook(event, payload);
    }

    try {
        const recipientIds = await getNotificationRecipients(recipientRoles, recipientUserIds);

        if (recipientIds.length === 0) {
            return;
        }

        const notifications = recipientIds.map(user_id => ({
            user_id,
            type: event,
            title,
            message,
            data: payload,
        }));

        const { error } = await supabaseAdmin
            .from('notifications')
            .insert(notifications);

        if (error) {
            console.error('[FinanceNotifications] Error creating notifications:', error);
        }
    } catch (error) {
        console.error('[FinanceNotifications] Unexpected notification error:', error);
    }
}
