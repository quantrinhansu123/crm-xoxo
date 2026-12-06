import { useState, useEffect, useRef } from 'react';
import { Save, Search, UserCheck, Loader2, Users, X, PlusCircle, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useAuth } from '@/contexts/AuthContext';
import { useKPI } from '@/hooks/useKPI';
import type { EmployeeWithAssignments } from '@/hooks/useKPI';
import {
    executeReconciledKpiAssignmentSave,
    AbandonedKpiOperationAdoptedError,
    removeSavedKpiChanges,
    acquireTabPresenceLock,
    getBrowserLockManager,
    getAccountOutboxStorageKey,
    getBrowserLocalStorage,
    getOperationsForAccount,
    getOrCreateBrowserTabId,
    mergePendingChangesPreservingIntent,
    reconcilePersistedKpiOperationOnMount,
    type PendingKpiChange,
} from '@/lib/kpiAssignmentOutbox';

function policyMatchesEmployee(policy: any, employeeRole: string): boolean {
    const role = String(employeeRole || '').toLowerCase();
    const policyRole = String(policy.role || '').toLowerCase();
    const policyCode = String(policy.code || '').toUpperCase();

    if (policyRole === 'all' || policyRole === role) return true;
    if (role === 'technician') return policyRole.includes('tech') || policyRole.includes('ky') || policyCode.includes('KYTHUAT') || policyCode.includes('TECH');
    if (role === 'sale') return policyRole.includes('sale') || policyCode.includes('SALE');
    if (role === 'manager') return policyRole.includes('manager') || policyRole.includes('quan') || policyCode.includes('QUAN') || policyCode.includes('MANAGER');
    return false;
}

export function KPIAssignmentsTab() {
    const { user } = useAuth();
    const accountScope = user?.id || '';
    return <KPIAssignmentsForAccount key={accountScope} accountScope={accountScope} />;
}

function KPIAssignmentsForAccount({ accountScope }: { accountScope: string }) {
    const tabIdRef = useRef<string>(getOrCreateBrowserTabId());
    const accountActiveRef = useRef(true);
    useEffect(() => {
        accountActiveRef.current = true;
        return () => { accountActiveRef.current = false; };
    }, []);

    const {
        employeeAssignments,
        availablePolicies,
        fetchEmployeeAssignments,
        getAssignmentOperationStatus,
        fenceAssignmentOperation,
        batchAssignPolicies,
        loading,
    } = useKPI();

    const [searchTerm, setSearchTerm] = useState('');
    const [roleFilter, setRoleFilter] = useState('all');
    const [pendingChanges, setPendingChanges] = useState<PendingKpiChange[]>([]);
    const [addingSecondaryFor, setAddingSecondaryFor] = useState<string | null>(null);
    const [selectedSecondaryPolicy, setSelectedSecondaryPolicy] = useState<string>('');
    const [saving, setSaving] = useState(false);
    const [initializing, setInitializing] = useState(true);
    const savingRef = useRef(false);
    const [hasUnresolvedOutbox, setHasUnresolvedOutbox] = useState<boolean>(false);
    const [foreignTabPendingCount, setForeignTabPendingCount] = useState<number>(0);
    const [storageError, setStorageError] = useState<string | null>(null);

    const refreshOutboxIndicators = () => {
        if (!accountScope) {
            setHasUnresolvedOutbox(false);
            setForeignTabPendingCount(0);
            return;
        }
        try {
            const ops = getOperationsForAccount(getBrowserLocalStorage(), accountScope);
            setStorageError(null);
            setHasUnresolvedOutbox(ops.some((op) => op.ownerTabId === tabIdRef.current));
            setForeignTabPendingCount(ops.filter((op) => op.ownerTabId !== tabIdRef.current).length);
        } catch (err: any) {
            setStorageError(err?.message || 'Bộ nhớ cục bộ trình duyệt không khả dụng.');
        }
    };

    useEffect(() => {
        let cancelled = false;
        let presence: ReturnType<typeof acquireTabPresenceLock> | null = null;
        try {
            if (accountScope) presence = acquireTabPresenceLock(getBrowserLockManager(), accountScope, tabIdRef.current);
        } catch (err: any) {
            setStorageError(err?.message || "Cross-tab coordination is unavailable");
        }
        const init = async () => {
            if (accountScope && !presence) return;
            if (presence) {
                try { await presence.ready; } catch (err: any) { if (!cancelled) setStorageError(err?.message || "Cross-tab coordination is unavailable"); return; }
            }
            if (accountScope) {
                const reconciled = await reconcilePersistedKpiOperationOnMount({
                    storage: getBrowserLocalStorage(),
                    lockManager: getBrowserLockManager(),
                    accountScope,
                    tabId: tabIdRef.current,
                    checkOperationStatus: getAssignmentOperationStatus,
                });
                if (cancelled) return;

                if (reconciled.status === 'coordination_unavailable') {
                    setStorageError(reconciled.errorMessage || 'Bộ nhớ cục bộ trình duyệt không khả dụng.');
                } else {
                    setStorageError(null);
                    setForeignTabPendingCount(reconciled.foreignOperationsCount);
                    if (reconciled.status === 'already_committed') {
                        setHasUnresolvedOutbox(false);
                        setPendingChanges([]);
                        toast.success('Đã tự động đồng bộ thay đổi KPI đã được lưu từ phiên trước');
                    } else if ((reconciled.status === 'restored' || reconciled.status === 'adopted_abandoned') && reconciled.ownOperation) {
                        setHasUnresolvedOutbox(true);
                        setPendingChanges(reconciled.ownOperation.pendingChanges);
                    } else if (reconciled.status === 'foreign_tab_pending') {
                        setHasUnresolvedOutbox(false);
                    } else {
                        setHasUnresolvedOutbox(false);
                    }
                }
            }

            await fetchEmployeeAssignments();
        };

        void init().finally(() => { if (!cancelled) setInitializing(false); });
        return () => {
            cancelled = true;
            presence?.release();
        };
    }, [accountScope, fetchEmployeeAssignments, getAssignmentOperationStatus]);

    // Coordinate across browser tabs for the same authenticated account
    useEffect(() => {
        if (!accountScope || typeof window === 'undefined') return;
        const storageKey = getAccountOutboxStorageKey(accountScope);
        const onStorage = (event: StorageEvent) => {
            if (event.key !== storageKey) return;
            refreshOutboxIndicators();
            void fetchEmployeeAssignments();
        };
        window.addEventListener('storage', onStorage);
        return () => window.removeEventListener('storage', onStorage);
    }, [accountScope, fetchEmployeeAssignments]);

    const handlePrimaryChange = (employeeId: string, policyId: string) => {
        if (savingRef.current || initializing) return;
        setPendingChanges(prev => [
            ...prev.filter(c => !(c.type === 'set_primary' && c.employee_id === employeeId)),
            { type: 'set_primary', employee_id: employeeId, policy_id: policyId === 'none' ? null : policyId },
        ]);
    };

    const handleAddSecondary = (employeeId: string) => {
        if (savingRef.current || initializing) return;
        if (!selectedSecondaryPolicy) return;
        // Record stable client intent only; compensation_bucket is derived inside the RPC on non-replayed writes
        setPendingChanges(prev => {
            if (prev.some(c => c.type === 'add_secondary' && c.employee_id === employeeId && c.policy_id === selectedSecondaryPolicy)) {
                return prev;
            }
            return [
                ...prev,
                { type: 'add_secondary', employee_id: employeeId, policy_id: selectedSecondaryPolicy },
            ];
        });
        setAddingSecondaryFor(null);
        setSelectedSecondaryPolicy('');
    };

    const handleRemoveSecondary = (assignmentId: string, employeeId: string) => {
        if (savingRef.current || initializing) return;
        setPendingChanges(prev => {
            if (prev.some(c => c.type === 'remove_secondary' && c.assignment_id === assignmentId)) {
                return prev;
            }
            return [
                ...prev,
                { type: 'remove_secondary', assignment_id: assignmentId, employee_id: employeeId },
            ];
        });
    };

    const handleSave = async () => {
        if (savingRef.current || initializing) return;
        savingRef.current = true;
        const submittedChanges = pendingChanges;
        setSaving(true);
        try {
            const outcome = await executeReconciledKpiAssignmentSave({
                pendingChanges,
                employeeAssignments,
                storage: getBrowserLocalStorage(),
                lockManager: getBrowserLockManager(),
                accountScope,
                tabId: tabIdRef.current,
                checkOperationStatus: key => {
                    if (!accountActiveRef.current) throw new Error('Account changed during KPI reconciliation');
                    return getAssignmentOperationStatus(key);
                },
                fenceOrReconcileOperation: key => {
                    if (!accountActiveRef.current) throw new Error('Account changed during KPI reconciliation');
                    return fenceAssignmentOperation(key);
                },
                submitAtomicBatch: async (payload, idempotencyKey) => {
                    if (!accountActiveRef.current) throw new Error('Account changed during KPI reconciliation');
                    const data = await batchAssignPolicies(
                        payload.assignments,
                        idempotencyKey,
                        payload.removals,
                        { silentToast: true }
                    );
                    return (data || {}) as { results?: Array<Record<string, any>>; removed_ids?: string[]; replayed?: boolean };
                },
            });

            refreshOutboxIndicators();
            setPendingChanges(current => removeSavedKpiChanges(current, submittedChanges));
            await fetchEmployeeAssignments();

            if (outcome.mode === 'reconciled_already_applied') {
                toast.success('Thay đổi KPI từ phiên trước đã được lưu — đã đồng bộ lại danh sách');
            } else if (outcome.mode !== 'noop') {
                const parts: string[] = [];
                if (outcome.created > 0) parts.push(`đã gán ${outcome.created} KPI`);
                if (outcome.removed > 0) parts.push(`đã gỡ ${outcome.removed} KPI`);
                toast.success(parts.length > 0 ? parts.join(', ') : 'Đã lưu thay đổi KPI');
            }
        } catch (err: any) {
            if (err instanceof AbandonedKpiOperationAdoptedError) {
                setPendingChanges(current => mergePendingChangesPreservingIntent(err.operation.pendingChanges, current));
            }
            refreshOutboxIndicators();
            toast.error(err?.response?.data?.message || err?.message || 'Lỗi khi lưu thay đổi chính sách KPI');
        } finally {
            savingRef.current = false;
            setSaving(false);
        }
    };

    const filteredEmployees = employeeAssignments.filter((emp: EmployeeWithAssignments) => {
        const matchesSearch =
            emp.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
            emp.email.toLowerCase().includes(searchTerm.toLowerCase());
        const matchesRole = roleFilter === 'all' || emp.role === roleFilter;
        return matchesSearch && matchesRole;
    });

    const getPrimaryPolicyId = (emp: EmployeeWithAssignments): string => {
        const pendingPrimary = pendingChanges.find(c => c.type === 'set_primary' && c.employee_id === emp.id) as { type: 'set_primary'; employee_id: string; policy_id: string | null } | undefined;
        if (pendingPrimary !== undefined) {
            return pendingPrimary.policy_id ?? 'none';
        }
        const primaryAssignment = emp.assignments?.find(a => a.assignment_type === 'primary');
        if (primaryAssignment) return primaryAssignment.policy_id;
        return emp.kpi_policy_id ?? 'none';
    };

    const getPrimaryPolicyName = (emp: EmployeeWithAssignments): string | null => {
        const primaryAssignment = emp.assignments?.find(a => a.assignment_type === 'primary');
        if (primaryAssignment?.policy?.name) return primaryAssignment.policy.name;
        if (emp.kpi_policy?.name) return emp.kpi_policy.name;
        return null;
    };

    const getSecondaryAssignments = (emp: EmployeeWithAssignments) => {
        const removed = new Set(
            (pendingChanges.filter(c => c.type === 'remove_secondary') as Array<{ type: 'remove_secondary'; assignment_id: string; employee_id: string }>)
                .filter(c => c.employee_id === emp.id)
                .map(c => c.assignment_id),
        );
        const existing = (emp.assignments ?? []).filter(a => a.assignment_type === 'secondary' && !removed.has(a.id));
        const pending = (pendingChanges.filter(c => c.type === 'add_secondary' && c.employee_id === emp.id) as Array<{ type: 'add_secondary'; employee_id: string; policy_id: string }>).map(c => {
            const policy = availablePolicies.find((p: any) => p.id === c.policy_id);
            return {
                id: `pending-${c.policy_id}`,
                policy_id: c.policy_id,
                assignment_type: 'secondary' as const,
                isPending: true,
                policy: policy ? { id: policy.id, code: policy.code, name: policy.name, role: policy.role } : undefined,
            };
        });
        return [...existing, ...pending];
    };

    const hasPendingPrimaryChange = (empId: string) =>
        pendingChanges.some(c => c.type === 'set_primary' && c.employee_id === empId);

    return (
        <div className="space-y-4">
            <Card>
                <CardHeader>
                    <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                        <div>
                            <CardTitle className="flex items-center gap-2">
                                <UserCheck className="h-5 w-4" />
                                Gán chính sách KPI
                            </CardTitle>
                            <CardDescription>
                                Thiết lập chính sách KPI chính và phụ cho từng nhân viên để hệ thống tự động tính điểm hàng tháng
                            </CardDescription>
                        </div>
                        <Button
                            disabled={Boolean(storageError) || !accountScope || (pendingChanges.length === 0 && !hasUnresolvedOutbox) || saving || initializing}
                            onClick={handleSave}
                            className="w-full md:w-auto"
                        >
                            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                            {pendingChanges.length > 0
                                ? `Lưu (${pendingChanges.length}) thay đổi`
                                : hasUnresolvedOutbox
                                  ? 'Đối soát & đồng bộ lại'
                                  : 'Lưu thay đổi'}
                        </Button>
                    </div>
                    {storageError && (
                        <div className="mt-3 flex items-center gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-900">
                            <AlertTriangle className="h-4 w-4 shrink-0 text-red-600" />
                            <span>{storageError}</span>
                        </div>
                    )}
                    {!storageError && foreignTabPendingCount > 0 && (
                        <div className="mt-3 flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                            <span>
                                Có {foreignTabPendingCount} thao tác lưu KPI chưa hoàn tất ở tab khác của tài khoản này. Vui lòng hoàn tất ở tab kia hoặc tải lại để tránh xung đột.
                            </span>
                        </div>
                    )}
                    {!storageError && hasUnresolvedOutbox && (
                        <div className="mt-3 flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                            <span>
                                Phiên lưu trước bị gián đoạn (chưa nhận được phản hồi). Nhấn Lưu để tự động đối soát/đóng băng thao tác cũ trên máy chủ và áp dụng đúng phần thay đổi còn lại mà không lưu trùng.
                            </span>
                        </div>
                    )}
                </CardHeader>
                <CardContent>
                    <div className="flex flex-col md:flex-row gap-4 mb-6">
                        <div className="relative flex-1">
                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                            <Input
                                placeholder="Tìm theo tên hoặc email..."
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                className="pl-9"
                            />
                        </div>
                        <Select value={roleFilter} onValueChange={setRoleFilter}>
                            <SelectTrigger className="w-full md:w-[200px]">
                                <Users className="mr-2 h-4 w-4 opacity-50" />
                                <SelectValue placeholder="Lọc theo Role" />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="all">Tất cả Role</SelectItem>
                                <SelectItem value="sale">Sale</SelectItem>
                                <SelectItem value="technician">Kỹ thuật</SelectItem>
                                <SelectItem value="manager">Quản lý</SelectItem>
                                <SelectItem value="accountant">Kế toán</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>

                    <div className="border rounded-md overflow-x-auto">
                        <table className="w-full text-sm">
                            <thead className="bg-muted/50 border-b">
                                <tr>
                                    <th className="text-left p-3 font-medium">Nhân viên</th>
                                    <th className="text-left p-3 font-medium">Phòng ban / Role</th>
                                    <th className="text-left p-3 font-medium w-[240px]">KPI Chính</th>
                                    <th className="text-left p-3 font-medium w-[400px]">KPI Phụ</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y">
                                {loading && filteredEmployees.length === 0 ? (
                                    <tr>
                                        <td colSpan={4} className="p-8 text-center text-muted-foreground">
                                            <Loader2 className="h-6 w-6 animate-spin mx-auto mb-2" />
                                            Đang tải danh sách...
                                        </td>
                                    </tr>
                                ) : filteredEmployees.length === 0 ? (
                                    <tr>
                                        <td colSpan={4} className="p-8 text-center text-muted-foreground">
                                            Không tìm thấy nhân viên nào
                                        </td>
                                    </tr>
                                ) : (
                                    filteredEmployees.map((emp: EmployeeWithAssignments) => {
                                        const currentPrimaryId = getPrimaryPolicyId(emp);
                                        const secondaryAssignments = getSecondaryAssignments(emp);
                                        const assignedSecondaryIds = new Set(secondaryAssignments.map(a => a.policy_id));
                                        const availableSecondaryPolicies = availablePolicies.filter((p: any) =>
                                            (policyMatchesEmployee(p, emp.role) || String(p.role || '').toLowerCase() === 'manager') &&
                                            p.id !== currentPrimaryId &&
                                            !assignedSecondaryIds.has(p.id),
                                        );
                                        const primaryName = getPrimaryPolicyName(emp);

                                        return (
                                            <tr key={emp.id} className="hover:bg-muted/30 transition-colors align-top">
                                                <td className="p-3">
                                                    <div className="font-medium text-foreground">{emp.name}</div>
                                                    <div className="text-xs text-muted-foreground">{emp.email}</div>
                                                </td>
                                                <td className="p-3">
                                                    <div className="flex flex-col gap-1">
                                                        <Badge variant="outline" className="w-fit text-[10px] uppercase">
                                                            {emp.role}
                                                        </Badge>
                                                        <span className="text-xs text-muted-foreground">{emp.department || 'Chưa rõ'}</span>
                                                    </div>
                                                </td>
                                                <td className="p-3">
                                                    <Select
                                                        disabled={saving || initializing}
                                                        value={currentPrimaryId}
                                                        onValueChange={(val) => handlePrimaryChange(emp.id, val)}
                                                    >
                                                        <SelectTrigger className={hasPendingPrimaryChange(emp.id) ? 'border-amber-500 ring-1 ring-amber-500' : ''}>
                                                            <SelectValue placeholder="Chọn chính sách...">
                                                                {currentPrimaryId === 'none'
                                                                    ? '-- Không gán --'
                                                                    : (primaryName ?? availablePolicies.find((p: any) => p.id === currentPrimaryId)?.name ?? 'Chọn chính sách...')}
                                                            </SelectValue>
                                                        </SelectTrigger>
                                                        <SelectContent>
                                                            <SelectItem value="none">-- Không gán --</SelectItem>
                                                            {availablePolicies
                                                                .filter((p: any) => policyMatchesEmployee(p, emp.role))
                                                                .map((policy: any) => (
                                                                    <SelectItem key={policy.id} value={policy.id}>
                                                                        {policy.name} ({policy.code})
                                                                    </SelectItem>
                                                                ))}
                                                        </SelectContent>
                                                    </Select>
                                                </td>
                                                <td className="p-3 min-w-[400px]">
                                                    <div className="flex flex-wrap gap-1 mb-2">
                                                        {secondaryAssignments.map(sa => (
                                                            <span
                                                                key={sa.id}
                                                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200"
                                                            >
                                                                {sa.policy?.name ?? sa.policy_id}
                                                                <button
                                                                    type="button"
                                                                    disabled={saving || initializing}
                                                                    onClick={() => {
                                                                        if (savingRef.current || initializing) return;
                                                                        if (sa.id.startsWith('pending-')) {
                                                                            setPendingChanges(prev =>
                                                                                prev.filter(c => !(c.type === 'add_secondary' && c.employee_id === emp.id && c.policy_id === sa.policy_id)),
                                                                            );
                                                                        } else {
                                                                            handleRemoveSecondary(sa.id, emp.id);
                                                                        }
                                                                    }}
                                                                    className="ml-0.5 hover:text-blue-600 dark:hover:text-blue-300 cursor-pointer"
                                                                    aria-label="Xóa KPI phụ"
                                                                >
                                                                    <X className="h-3 w-3" />
                                                                </button>
                                                            </span>
                                                        ))}
                                                    </div>

                                                    {addingSecondaryFor === emp.id ? (
                                                        <div className="flex flex-wrap items-center gap-2 w-full justify-start">
                                                            <Select
                                                                disabled={saving || initializing}
                                                                value={selectedSecondaryPolicy}
                                                                onValueChange={setSelectedSecondaryPolicy}
                                                            >
                                                                <SelectTrigger className="h-8 text-xs w-[180px]">
                                                                    <SelectValue placeholder="Chọn KPI phụ..." />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    {availableSecondaryPolicies.length === 0 ? (
                                                                        <SelectItem value="__empty__" disabled>
                                                                            Không còn chính sách nào
                                                                        </SelectItem>
                                                                    ) : (
                                                                        availableSecondaryPolicies.map((p: any) => (
                                                                            <SelectItem key={p.id} value={p.id}>
                                                                                {p.name} ({p.code})
                                                                            </SelectItem>
                                                                        ))
                                                                    )}
                                                                </SelectContent>
                                                            </Select>
                                                            <Button
                                                                size="sm"
                                                                className="h-8 text-xs"
                                                                onClick={() => handleAddSecondary(emp.id)}
                                                                disabled={saving || initializing || !selectedSecondaryPolicy || selectedSecondaryPolicy === '__empty__'}
                                                            >
                                                                Thêm
                                                            </Button>
                                                            <Button
                                                                size="sm"
                                                                variant="ghost"
                                                                disabled={saving || initializing}
                                                                className="h-8 text-xs"
                                                                onClick={() => {
                                                                    setAddingSecondaryFor(null);
                                                                    setSelectedSecondaryPolicy('');
                                                                }}
                                                            >
                                                                Hủy
                                                            </Button>
                                                        </div>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            disabled={saving || initializing}
                                                            onClick={() => {
                                                                setAddingSecondaryFor(emp.id);
                                                                setSelectedSecondaryPolicy('');
                                                            }}
                                                            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                                                        >
                                                            <PlusCircle className="h-3.5 w-3.5" />
                                                            Thêm KPI phụ
                                                        </button>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>
                </CardContent>
            </Card>
        </div>
    );
}
