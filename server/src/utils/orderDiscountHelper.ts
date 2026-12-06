export interface OrderDiscountSource {
    id?: string;
    subtotal?: number | null;
    discount?: number | null;
    discount_type?: string | null;
    discount_value?: number | null;
    total_amount?: number | null;
}

/**
 * Tính hệ số giữ lại sau giảm giá toàn hóa đơn (0..1) để phân bổ đều giảm giá
 * xuống tất cả dịch vụ/sản phẩm khi tính hoa hồng & lương cho KTV và Sale.
 */
export function getOrderDiscountMultiplier(order?: OrderDiscountSource | null): number {
    if (!order) return 1;

    const discountType = String(order.discount_type || '').toLowerCase();
    const discountValue = Number(order.discount_value) || 0;
    if (discountType === 'percent' && discountValue > 0) {
        const clampedPct = Math.min(100, Math.max(0, discountValue));
        return (100 - clampedPct) / 100;
    }

    const discountAmount = Number(order.discount) || 0;
    if (discountAmount <= 0) return 1;

    const subtotal = Number(order.subtotal) || 0;
    const totalAmount = Number(order.total_amount) || 0;
    const base = subtotal > 0 ? subtotal : totalAmount > 0 ? totalAmount + discountAmount : 0;
    if (base <= 0) return 1;

    const ratio = Math.min(1, Math.max(0, discountAmount / base));
    return 1 - ratio;
}

export function applyOrderDiscount(price: number | null | undefined, order?: OrderDiscountSource | null): number {
    const raw = Number(price) || 0;
    if (raw <= 0) return 0;
    const multiplier = getOrderDiscountMultiplier(order);
    if (multiplier >= 1) return raw;
    return Math.round(raw * multiplier);
}
