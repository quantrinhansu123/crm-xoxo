import { useState } from 'react';
import { Loader2, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { orderItemsApi, orderProductsApi } from '@/lib/api';
import type { WorkflowKanbanGroup } from '../types';

interface ReturnToTechDialogProps {
    group: WorkflowKanbanGroup;
    onClose: () => void;
    onReturned: () => Promise<void>;
}

export function ReturnToTechDialog({ group, onClose, onReturned }: ReturnToTechDialogProps) {
    const [reason, setReason] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const item = group.product || group.services[0];

    const submit = async () => {
        if (!item?.id || submitting) return;
        setSubmitting(true);
        const api = group.product?.is_customer_item ? orderProductsApi : orderItemsApi;
        try {
            const response = await api.returnToTech(item.id, { reason: reason.trim() || undefined });
            toast.success(response.data?.message || 'Đã trả sản phẩm về phòng kỹ thuật cũ');
            onClose();
        } catch (error: any) {
            toast.error(error?.response?.data?.message || 'Không thể trả sản phẩm về phòng kỹ thuật');
            setSubmitting(false);
            return;
        }
        await onReturned();
    };

    return (
        <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
            <DialogContent className="sm:max-w-[440px]">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2 text-amber-800">
                        <RotateCcw className="h-5 w-5" /> Trả về phòng kỹ thuật cũ làm lại
                    </DialogTitle>
                    <DialogDescription>
                        Khi kỹ thuật làm lại xong, <strong>{item?.item_name || 'sản phẩm'}</strong> sẽ quay về bước Ảnh hoàn thiện.
                    </DialogDescription>
                </DialogHeader>
                <div className="space-y-2">
                    <Label htmlFor="return-to-tech-reason">Lý do / Yêu cầu làm lại</Label>
                    <Textarea id="return-to-tech-reason" value={reason} onChange={(event) => setReason(event.target.value)} disabled={submitting} />
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose} disabled={submitting}>Hủy</Button>
                    <Button onClick={() => void submit()} disabled={submitting || !item?.id}>
                        {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                        Xác nhận trả kỹ thuật
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
