export type PendingKpiChange =
    | { type: 'set_primary'; employee_id: string; policy_id: string | null }
    | { type: 'add_secondary'; employee_id: string; policy_id: string; compensation_bucket?: string }
    | { type: 'remove_secondary'; assignment_id: string; employee_id: string };

export interface AtomicKpiAssignmentItem {
    employee_id: string;
    policy_id: string;
    assignment_type: 'primary' | 'secondary';
    compensation_bucket?: string;
}

export interface AtomicKpiAssignmentPayload {
    assignments: AtomicKpiAssignmentItem[];
    removals: string[];
}

export interface PersistedKpiAssignmentOperation {
    idempotencyKey: string;
    accountScope: string;
    ownerTabId: string;
    payload: AtomicKpiAssignmentPayload;
    pendingChanges: PendingKpiChange[];
    status: 'in_flight' | 'ambiguous_retry';
    createdAt: string;
    updatedAt: string;
}

export interface AccountOutboxEnvelope {
    version: 2;
    accountScope: string;
    revision: number;
    operations: Record<string, PersistedKpiAssignmentOperation>;
}

export interface KpiIdempotencyCheckResponse {
    found: boolean;
    status?: 'committed' | 'fenced';
    idempotencyKey?: string;
    requestHash?: string;
    responsePayload?: {
        results?: Array<Record<string, any>>;
        removed_ids?: string[];
    };
    createdAt?: string;
}

export interface KpiOperationFenceResponse {
    outcome: 'committed' | 'fenced';
    idempotencyKey: string;
    requestHash?: string;
    responsePayload?: {
        results?: Array<Record<string, any>>;
        removed_ids?: string[];
    };
    createdAt?: string;
}

export interface EmployeeAssignmentsLookupItem {
    id: string;
    assignments?: Array<{
        id: string;
        policy_id: string;
        assignment_type: 'primary' | 'secondary';
    }>;
}

export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export interface WebLockHandleLike {
    readonly name: string;
    readonly mode: 'exclusive' | 'shared';
}

export interface WebLockRequestOptions {
    mode?: 'exclusive' | 'shared';
    ifAvailable?: boolean;
}

export interface LockManagerLike {
    request<T>(
        name: string,
        options: WebLockRequestOptions,
        callback: (lock: WebLockHandleLike | null) => Promise<T> | T
    ): Promise<T>;
}

export interface TabPresenceHandle {
    readonly ready: Promise<void>;
    release: () => void;
}

/** A foreign operation was adopted; the caller may merge its intent into the current draft. */
export class AbandonedKpiOperationAdoptedError extends Error {
    readonly operation: PersistedKpiAssignmentOperation;
    constructor(operation: PersistedKpiAssignmentOperation) {
        super('Recovered the closed tab operation; review changes and save again.');
        this.operation = operation;
        this.name = 'AbandonedKpiOperationAdoptedError';
    }
}

/** Clear only the exact draft entries sent by a completed save. */
export function removeSavedKpiChanges(current: PendingKpiChange[], submitted: PendingKpiChange[]): PendingKpiChange[] {
    const saved = new Set(submitted);
    return current.filter(change => !saved.has(change));
}

export class DurableStorageUnavailableError extends Error {
    readonly code = 'DURABLE_STORAGE_UNAVAILABLE';
    constructor(
        message = 'Không thể truy cập bộ nhớ cục bộ (localStorage) để lưu trạng thái thao tác an toàn. Vui lòng bật lưu trữ trình duyệt và thử lại.'
    ) {
        super(message);
        this.name = 'DurableStorageUnavailableError';
    }
}

export class CrossTabLockUnavailableError extends Error {
    readonly code = 'CROSS_TAB_LOCK_UNAVAILABLE';
    constructor(
        message = 'Trình duyệt không hỗ trợ Web Locks API để đồng bộ an toàn giữa các tab (yêu cầu HTTPS/localhost trên trình duyệt hiện đại). Hệ thống từ chối lưu để tránh xung đột giữa nhiều tab.'
    ) {
        super(message);
        this.name = 'CrossTabLockUnavailableError';
    }
}

export class CrossTabOperationConflictError extends Error {
    readonly code = 'CROSS_TAB_OPERATION_CONFLICT';
    constructor(
        message = 'Một tab khác cùng tài khoản đang có thao tác lưu phân bổ KPI chưa hoàn tất. Vui lòng hoàn tất hoặc tải lại ở tab kia để tránh ghi đè.'
    ) {
        super(message);
        this.name = 'CrossTabOperationConflictError';
    }
}

export const KPI_OUTBOX_KEY_PREFIX = 'crm_kpi_assignment_outbox_v2:';
export const KPI_OUTBOX_LOCK_PREFIX = 'crm_kpi_assignment_outbox_lock_v2:';
export const KPI_TAB_PRESENCE_LOCK_PREFIX = 'crm_kpi_assignment_tab_alive_v2:';
export const KPI_TAB_ID_SESSION_KEY = 'crm_kpi_assignment_tab_id_v2';

const VALID_BUCKETS = new Set([
    'teamlead_sale',
    'teamlead_tech',
    'manager_store',
    'marketing',
    'sale_personal',
    'technician_personal',
    'general',
]);

export function normalizeAccountScope(accountScope: string | null | undefined): string {
    const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
    if (!trimmed) {
        throw new DurableStorageUnavailableError(
            'Không xác định được tài khoản đăng nhập để cách ly bộ nhớ thao tác KPI. Vui lòng đăng nhập lại.'
        );
    }
    return trimmed;
}

export function getAccountOutboxStorageKey(accountScope: string): string {
    return `${KPI_OUTBOX_KEY_PREFIX}${encodeURIComponent(normalizeAccountScope(accountScope))}`;
}

export function getAccountOutboxLockName(accountScope: string): string {
    return `${KPI_OUTBOX_LOCK_PREFIX}${encodeURIComponent(normalizeAccountScope(accountScope))}`;
}

export function getTabPresenceLockName(accountScope: string, tabId: string): string {
    const cleanTab = typeof tabId === 'string' ? tabId.trim() : '';
    if (!cleanTab) {
        throw new CrossTabLockUnavailableError('Thiếu định danh tab (tabId) để đồng bộ đa tab.');
    }
    return `${KPI_TAB_PRESENCE_LOCK_PREFIX}${encodeURIComponent(normalizeAccountScope(accountScope))}:${encodeURIComponent(cleanTab)}`;
}

export function getBrowserLocalStorage(): StorageLike | null {
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            return window.localStorage;
        }
    } catch {
        return null;
    }
    return null;
}

export function getBrowserLockManager(): LockManagerLike | null {
    try {
        if (
            typeof navigator !== 'undefined' &&
            navigator.locks &&
            typeof navigator.locks.request === 'function'
        ) {
            return navigator.locks as unknown as LockManagerLike;
        }
    } catch {
        return null;
    }
    return null;
}

export function assertLockManagerAvailable(lockManager: LockManagerLike | null | undefined): LockManagerLike {
    if (!lockManager || typeof lockManager.request !== 'function') {
        throw new CrossTabLockUnavailableError();
    }
    return lockManager;
}

export function getOrCreateBrowserTabId(sessionStore?: StorageLike | null): string {
    const store =
        sessionStore !== undefined
            ? sessionStore
            : (() => {
                  try {
                      return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
                  } catch {
                      return null;
                  }
              })();
    if (store) {
        try {
            const existing = store.getItem(KPI_TAB_ID_SESSION_KEY);
            if (existing && existing.trim()) return existing.trim();
            const created = generateKpiOperationId();
            store.setItem(KPI_TAB_ID_SESSION_KEY, created);
            return created;
        } catch {
            // Fall through to in-memory tab ID
        }
    }
    return generateKpiOperationId();
}

export function generateKpiOperationId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `kpi-assign-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Hold a browser-managed exclusive Web Lock proving this tab is alive.
 * Automatically released by the browser engine immediately if the tab closes or crashes (no TTL races).
 */
export function acquireTabPresenceLock(
    lockManager: LockManagerLike | null | undefined,
    accountScope: string,
    tabId: string
): TabPresenceHandle {
    const locks = assertLockManagerAvailable(lockManager);
    const lockName = getTabPresenceLockName(accountScope, tabId);
    let releaseLock!: () => void;
    let released = false;
    const holdPromise = new Promise<void>((resolve) => {
        releaseLock = resolve;
    });

    let resolveReady!: () => void;
    let rejectReady!: (err: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });

    void locks
        .request(lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
            if (!lock) throw new CrossTabOperationConflictError('Tab identity is already in use.');
            resolveReady();
            await holdPromise;
        })
        .catch((err) => {
            rejectReady(err);
        });

    return {
        ready,
        release: () => {
            if (!released) {
                released = true;
                releaseLock();
            }
        },
    };
}

/**
 * Probe whether another tab's presence Web Lock is still held (atomic browser-engine liveness check).
 * Returns `true` if the owner tab is still alive, `false` if the owner tab has closed/crashed/unmounted.
 */
export async function isTabPresenceAlive(
    lockManager: LockManagerLike,
    accountScope: string,
    tabId: string
): Promise<boolean> {
    const lockName = getTabPresenceLockName(accountScope, tabId);
    const acquiredImmediately = await lockManager.request(
        lockName,
        { mode: 'exclusive', ifAvailable: true },
        async (lock) => Boolean(lock)
    );
    return !acquiredImmediately;
}

/**
 * Actively verify durable browser storage is writable and readable (fail closed when disabled/full/blocked).
 */
export function assertDurableStorageAvailable(storage: StorageLike | null): StorageLike {
    if (!storage) {
        throw new DurableStorageUnavailableError();
    }
    const probeKey = `${KPI_OUTBOX_KEY_PREFIX}__probe__`;
    const probeVal = `ok_${Date.now()}`;
    try {
        storage.setItem(probeKey, probeVal);
        const readBack = storage.getItem(probeKey);
        storage.removeItem(probeKey);
        if (readBack !== probeVal) {
            throw new DurableStorageUnavailableError();
        }
        return storage;
    } catch (err) {
        if (err instanceof DurableStorageUnavailableError) throw err;
        throw new DurableStorageUnavailableError(
            'Bộ nhớ cục bộ trình duyệt (localStorage) không khả dụng hoặc đã đầy — từ chối gửi thay đổi KPI để tránh mất đồng bộ khi lỗi mạng.'
        );
    }
}

export function loadAccountOutboxEnvelope(
    storage: StorageLike | null,
    accountScope: string
): AccountOutboxEnvelope {
    const scope = normalizeAccountScope(accountScope);
    const verified = assertDurableStorageAvailable(storage);
    const key = getAccountOutboxStorageKey(scope);
    let raw: string | null;
    try {
        raw = verified.getItem(key);
    } catch {
        throw new DurableStorageUnavailableError();
    }
    if (!raw) {
        return { version: 2, accountScope: scope, revision: 0, operations: {} };
    }
    try {
        const parsed = JSON.parse(raw);
        if (
            parsed &&
            parsed.version === 2 &&
            parsed.accountScope === scope &&
            typeof parsed.revision === 'number' &&
            parsed.operations &&
            typeof parsed.operations === 'object' &&
            !Array.isArray(parsed.operations)
        ) {
            return parsed as AccountOutboxEnvelope;
        }
    } catch {
        // Corrupt payload -> fail closed rather than silently discarding unknown pending ops
    }
    throw new DurableStorageUnavailableError(
        'Dữ liệu bộ đệm thao tác KPI cục bộ bị hỏng — vui lòng tải lại trang hoặc kiểm tra trạng thái KPI trước khi lưu tiếp.'
    );
}

export function saveAccountOutboxEnvelope(
    storage: StorageLike | null,
    accountScope: string,
    envelope: AccountOutboxEnvelope
): AccountOutboxEnvelope {
    const scope = normalizeAccountScope(accountScope);
    const verified = assertDurableStorageAvailable(storage);
    const key = getAccountOutboxStorageKey(scope);
    const nextEnvelope: AccountOutboxEnvelope = {
        version: 2,
        accountScope: scope,
        revision: envelope.revision + 1,
        operations: envelope.operations,
    };

    const hasOps = Object.keys(nextEnvelope.operations).length > 0;
    try {
        if (!hasOps) {
            verified.removeItem(key);
            if (verified.getItem(key) !== null) {
                throw new DurableStorageUnavailableError();
            }
            return nextEnvelope;
        }
        const serialized = JSON.stringify(nextEnvelope);
        verified.setItem(key, serialized);
        const readBack = verified.getItem(key);
        if (readBack !== serialized) {
            throw new DurableStorageUnavailableError();
        }
        return nextEnvelope;
    } catch (err) {
        if (err instanceof DurableStorageUnavailableError) throw err;
        throw new DurableStorageUnavailableError(
            'Không thể ghi trạng thái thao tác KPI vào bộ nhớ cục bộ (localStorage). Từ chối gửi yêu cầu để đảm bảo an toàn khi thử lại.'
        );
    }
}

export function getOperationsForAccount(
    storage: StorageLike | null,
    accountScope: string
): PersistedKpiAssignmentOperation[] {
    const env = loadAccountOutboxEnvelope(storage, accountScope);
    return Object.values(env.operations);
}

/**
 * Execute an exclusive cross-tab critical section for `accountScope` backed by Web Locks API.
 * Never relies on non-atomic `localStorage` leases or wall-clock TTLs: the lock remains held for the
 * entire async callback duration (even for long requests) and is released automatically if the tab crashes.
 */
async function withAccountOutboxLock<T>(
    lockManager: LockManagerLike | null | undefined,
    accountScope: string,
    options: { ifAvailable: boolean },
    fn: () => Promise<T>
): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const locks = assertLockManagerAvailable(lockManager);
    const lockName = getAccountOutboxLockName(accountScope);
    return locks.request(
        lockName,
        { mode: 'exclusive', ifAvailable: options.ifAvailable },
        async (lock) => {
            if (!lock) {
                return { acquired: false } as const;
            }
            const value = await fn();
            return { acquired: true, value } as const;
        }
    );
}

/**
 * Build a single atomic `{ assignments, removals }` payload expressing pure client intent
 * (omitting any server-derived `compensation_bucket` so policy code edits never cause false conflicts).
 */
export function buildAtomicPayloadFromPendingChanges(
    pendingChanges: PendingKpiChange[],
    employeeAssignments: EmployeeAssignmentsLookupItem[],
    committedResultsOverride: Array<Record<string, any>> = []
): AtomicKpiAssignmentPayload {
    const assignments: AtomicKpiAssignmentItem[] = [];
    const removalSet = new Set<string>();
    const removals: string[] = [];

    const addRemoval = (id: string | null | undefined) => {
        if (!id || typeof id !== 'string') return;
        const trimmed = id.trim();
        if (trimmed && !removalSet.has(trimmed)) {
            removalSet.add(trimmed);
            removals.push(trimmed);
        }
    };

    for (const change of pendingChanges) {
        if (change.type === 'set_primary') {
            if (change.policy_id !== null) {
                assignments.push({
                    employee_id: change.employee_id,
                    policy_id: change.policy_id,
                    assignment_type: 'primary',
                });
            } else {
                const committedPrimary = committedResultsOverride.find(
                    (r) => r.employee_id === change.employee_id && r.assignment_type === 'primary' && r.id
                );
                if (committedPrimary?.id) {
                    addRemoval(String(committedPrimary.id));
                } else {
                    const emp = employeeAssignments.find((e) => e.id === change.employee_id);
                    const existingPrimary = emp?.assignments?.find((a) => a.assignment_type === 'primary');
                    if (existingPrimary?.id) {
                        addRemoval(existingPrimary.id);
                    }
                }
            }
        } else if (change.type === 'add_secondary') {
            const explicitBucket =
                change.compensation_bucket && VALID_BUCKETS.has(change.compensation_bucket)
                    ? change.compensation_bucket
                    : undefined;
            assignments.push({
                employee_id: change.employee_id,
                policy_id: change.policy_id,
                assignment_type: 'secondary',
                ...(explicitBucket ? { compensation_bucket: explicitBucket } : {}),
            });
        } else if (change.type === 'remove_secondary') {
            addRemoval(change.assignment_id);
        }
    }

    return { assignments, removals };
}

export function areAtomicPayloadsEqual(a: AtomicKpiAssignmentPayload, b: AtomicKpiAssignmentPayload): boolean {
    if (a.assignments.length !== b.assignments.length || a.removals.length !== b.removals.length) {
        return false;
    }
    for (let i = 0; i < a.removals.length; i++) {
        if (a.removals[i] !== b.removals[i]) return false;
    }
    for (let i = 0; i < a.assignments.length; i++) {
        const ai = a.assignments[i];
        const bi = b.assignments[i];
        if (
            ai.employee_id !== bi.employee_id ||
            ai.policy_id !== bi.policy_id ||
            ai.assignment_type !== bi.assignment_type ||
            (ai.compensation_bucket || null) !== (bi.compensation_bucket || null)
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Merge abandoned pending changes from a closed tab with the current tab's pending changes
 * without losing user intent (current tab's explicit primary choice wins on the same employee;
 * non-conflicting primary, secondary additions, and removals from both are preserved without duplicates).
 */
export function mergePendingChangesPreservingIntent(
    abandonedChanges: PendingKpiChange[],
    currentChanges: PendingKpiChange[]
): PendingKpiChange[] {
    const primaryByEmp = new Map<string, string | null>();
    const secondaryByKey = new Map<string, { type: 'add_secondary'; employee_id: string; policy_id: string; compensation_bucket?: string }>();
    const removalsById = new Map<string, { type: 'remove_secondary'; assignment_id: string; employee_id: string }>();

    const applyList = (list: PendingKpiChange[]) => {
        for (const c of list) {
            if (c.type === 'set_primary') {
                primaryByEmp.set(c.employee_id, c.policy_id);
            } else if (c.type === 'add_secondary') {
                secondaryByKey.set(`${c.employee_id}:${c.policy_id}`, c);
            } else if (c.type === 'remove_secondary') {
                removalsById.set(c.assignment_id, c);
            }
        }
    };

    applyList(abandonedChanges);
    applyList(currentChanges);

    const merged: PendingKpiChange[] = [];
    for (const [employee_id, policy_id] of primaryByEmp.entries()) {
        merged.push({ type: 'set_primary', employee_id, policy_id });
    }
    for (const sec of secondaryByKey.values()) {
        // Avoid duplicate (employee_id, policy_id) if the current tab promoted the same policy to primary
        if (primaryByEmp.get(sec.employee_id) === sec.policy_id) {
            continue;
        }
        merged.push(sec);
    }
    for (const rem of removalsById.values()) {
        merged.push(rem);
    }
    return merged;
}

/**
 * Given a previously persisted operation `committedOp` verified as `'committed'` on the server,
 * compute the exact remaining delta needed to satisfy the user's current edited `currentPendingChanges`
 * without re-applying any already-committed assignment and while preserving user cancellations/overrides.
 */
export function computeRemainingChangesAfterCommittedOp(
    currentPendingChanges: PendingKpiChange[],
    committedOp: PersistedKpiAssignmentOperation,
    committedResults: Array<Record<string, any>> = []
): { remainingChanges: PendingKpiChange[]; additionalRemovals: string[] } {
    const remainingChanges: PendingKpiChange[] = [];
    const additionalRemovals: string[] = [];

    const committedPrimaryByEmp = new Map<string, string | null>();
    const committedSecondaryKeys = new Set<string>();
    const committedRemovalIds = new Set<string>(committedOp.payload.removals || []);

    for (const c of committedOp.pendingChanges) {
        if (c.type === 'set_primary') {
            committedPrimaryByEmp.set(c.employee_id, c.policy_id);
        } else if (c.type === 'add_secondary') {
            committedSecondaryKeys.add(`${c.employee_id}:${c.policy_id}`);
        } else if (c.type === 'remove_secondary') {
            committedRemovalIds.add(c.assignment_id);
        }
    }

    const currentSecondaryKeys = new Set<string>();
    for (const c of currentPendingChanges) {
        if (c.type === 'add_secondary') {
            currentSecondaryKeys.add(`${c.employee_id}:${c.policy_id}`);
        }
    }

    for (const c of currentPendingChanges) {
        if (c.type === 'set_primary') {
            if (committedPrimaryByEmp.has(c.employee_id) && committedPrimaryByEmp.get(c.employee_id) === c.policy_id) {
                continue;
            }
            remainingChanges.push(c);
        } else if (c.type === 'add_secondary') {
            if (committedSecondaryKeys.has(`${c.employee_id}:${c.policy_id}`)) {
                continue;
            }
            remainingChanges.push(c);
        } else if (c.type === 'remove_secondary') {
            if (committedRemovalIds.has(c.assignment_id)) {
                continue;
            }
            remainingChanges.push(c);
        }
    }

    for (const c of committedOp.pendingChanges) {
        if (c.type === 'add_secondary' && !currentSecondaryKeys.has(`${c.employee_id}:${c.policy_id}`)) {
            const createdRow = committedResults.find(
                (r) =>
                    r.employee_id === c.employee_id &&
                    r.policy_id === c.policy_id &&
                    r.assignment_type === 'secondary' &&
                    r.id
            );
            if (createdRow?.id) {
                additionalRemovals.push(String(createdRow.id));
            }
        }
    }

    return { remainingChanges, additionalRemovals };
}

export function isDefinitiveClientRejection(err: any): boolean {
    const status = Number(err?.response?.status ?? err?.statusCode ?? err?.status ?? 0);
    if (!Number.isFinite(status) || status === 0) return false;
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export interface ReconcileOnMountResult {
    status:
        | 'none'
        | 'already_committed'
        | 'restored'
        | 'adopted_abandoned'
        | 'foreign_tab_pending'
        | 'foreign_tab_active'
        | 'coordination_unavailable';
    ownOperation?: PersistedKpiAssignmentOperation;
    foreignOperationsCount: number;
    committedResults: Array<Record<string, any>>;
    committedRemovedIds: string[];
    errorMessage?: string;
}

/**
 * Reconcile persisted operations for `accountScope` on mount while holding the exclusive per-account
 * Web Lock throughout the ENTIRE read -> server check -> adopt/prune -> write cycle (eliminating
 * stale-envelope overwrites). Automatically detects closed/abandoned foreign tabs via Web Lock
 * presence probing and adopts their unresolved operation into the current tab without losing intent.
 */
export async function reconcilePersistedKpiOperationOnMount(deps: {
    storage: StorageLike | null;
    lockManager: LockManagerLike | null;
    accountScope: string;
    tabId: string;
    nowMs?: () => number;
    checkOperationStatus: (idempotencyKey: string) => Promise<KpiIdempotencyCheckResponse>;
}): Promise<ReconcileOnMountResult> {
    const nowFn = deps.nowMs || (() => Date.now());
    let scope: string;
    let verifiedStorage: StorageLike;
    let verifiedLocks: LockManagerLike;

    try {
        scope = normalizeAccountScope(deps.accountScope);
        verifiedStorage = assertDurableStorageAvailable(deps.storage);
        verifiedLocks = assertLockManagerAvailable(deps.lockManager);
    } catch (err: any) {
        return {
            status: 'coordination_unavailable',
            foreignOperationsCount: 0,
            committedResults: [],
            committedRemovedIds: [],
            errorMessage: err?.message || 'Bộ nhớ hoặc cơ chế đồng bộ đa tab không khả dụng.',
        };
    }

    const locked = await withAccountOutboxLock(verifiedLocks, scope, { ifAvailable: true }, async () => {
        let envelope: AccountOutboxEnvelope;
        try {
            envelope = loadAccountOutboxEnvelope(verifiedStorage, scope);
        } catch (err: any) {
            return {
                status: 'coordination_unavailable' as const,
                foreignOperationsCount: 0,
                committedResults: [],
                committedRemovedIds: [],
                errorMessage: err?.message || 'Dữ liệu bộ đệm thao tác KPI cục bộ bị hỏng.',
            };
        }

        const ops = Object.values(envelope.operations);
        if (ops.length === 0) {
            return {
                status: 'none' as const,
                foreignOperationsCount: 0,
                committedResults: [],
                committedRemovedIds: [],
            };
        }

        const nextOps: Record<string, PersistedKpiAssignmentOperation> = { ...envelope.operations };
        let mutated = false;
        let committedAny = false;
        let adoptedAbandoned = false;
        const committedResults: Array<Record<string, any>> = [];
        const committedRemovedIds: string[] = [];
        let ownPendingOp: PersistedKpiAssignmentOperation | undefined;
        let liveForeignPendingCount = 0;

        for (const op of ops) {
            try {
                const status = await deps.checkOperationStatus(op.idempotencyKey);
                if (status.found) {
                    delete nextOps[op.idempotencyKey];
                    mutated = true;
                    if (status.status !== 'fenced') {
                        committedAny = true;
                        if (Array.isArray(status.responsePayload?.results)) {
                            committedResults.push(...status.responsePayload.results);
                        }
                        if (Array.isArray(status.responsePayload?.removed_ids)) {
                            committedRemovedIds.push(...status.responsePayload.removed_ids);
                        }
                    }
                    continue;
                }
            } catch {
                // Keep operation intact when server status check is unreachable
            }

            const isOwn = op.ownerTabId === deps.tabId;
            if (isOwn) {
                const updatedOwn: PersistedKpiAssignmentOperation = {
                    ...op,
                    status: 'ambiguous_retry',
                    updatedAt: new Date(nowFn()).toISOString(),
                };
                nextOps[op.idempotencyKey] = updatedOwn;
                mutated = true;
                ownPendingOp = updatedOwn;
                continue;
            }

            // Foreign operation: probe owner tab presence Web Lock (browser-authoritative liveness!)
            const ownerAlive = await isTabPresenceAlive(verifiedLocks, scope, op.ownerTabId);
            if (!ownerAlive && !ownPendingOp) {
                // Owner tab is provably closed/crashed -> safely adopt into this tab preserving exact key & pendingChanges!
                const adoptedOp: PersistedKpiAssignmentOperation = {
                    ...op,
                    ownerTabId: deps.tabId,
                    status: 'ambiguous_retry',
                    updatedAt: new Date(nowFn()).toISOString(),
                };
                nextOps[op.idempotencyKey] = adoptedOp;
                mutated = true;
                ownPendingOp = adoptedOp;
                adoptedAbandoned = true;
            } else {
                liveForeignPendingCount++;
            }
        }

        if (mutated) {
            try {
                saveAccountOutboxEnvelope(verifiedStorage, scope, {
                    ...envelope,
                    operations: nextOps,
                });
            } catch (err: any) {
                return {
                    status: 'coordination_unavailable' as const,
                    foreignOperationsCount: liveForeignPendingCount,
                    committedResults,
                    committedRemovedIds,
                    errorMessage: err?.message,
                };
            }
        }

        if (ownPendingOp) {
            return {
                status: adoptedAbandoned ? ('adopted_abandoned' as const) : ('restored' as const),
                ownOperation: ownPendingOp,
                foreignOperationsCount: liveForeignPendingCount,
                committedResults,
                committedRemovedIds,
            };
        }

        if (liveForeignPendingCount > 0) {
            return {
                status: 'foreign_tab_pending' as const,
                foreignOperationsCount: liveForeignPendingCount,
                committedResults,
                committedRemovedIds,
            };
        }

        if (committedAny) {
            return {
                status: 'already_committed' as const,
                foreignOperationsCount: 0,
                committedResults,
                committedRemovedIds,
            };
        }

        return {
            status: 'none' as const,
            foreignOperationsCount: 0,
            committedResults: [],
            committedRemovedIds: [],
        };
    });

    if (!locked.acquired) {
        return {
            status: 'foreign_tab_active',
            foreignOperationsCount: 1,
            committedResults: [],
            committedRemovedIds: [],
        };
    }

    return locked.value;
}

/**
 * Explicitly discard and linearly fence the current tab's unresolved/adopted operation on the server
 * while holding the exclusive per-account Web Lock. Returns whether the operation had actually
 * already committed before fencing so the UI can refresh accurately.
 */
export async function discardAndFenceOwnPendingOperation(deps: {
    storage: StorageLike | null;
    lockManager: LockManagerLike | null;
    accountScope: string;
    tabId: string;
    fenceOrReconcileOperation: (idempotencyKey: string) => Promise<KpiOperationFenceResponse>;
}): Promise<{ outcome: 'none' | 'fenced' | 'already_committed' }> {
    const scope = normalizeAccountScope(deps.accountScope);
    const verifiedStorage = assertDurableStorageAvailable(deps.storage);
    const verifiedLocks = assertLockManagerAvailable(deps.lockManager);

    const locked = await withAccountOutboxLock(verifiedLocks, scope, { ifAvailable: true }, async () => {
        const envelope = loadAccountOutboxEnvelope(verifiedStorage, scope);
        const ownOp = Object.values(envelope.operations).find((op) => op.ownerTabId === deps.tabId);
        if (!ownOp) {
            return { outcome: 'none' as const };
        }

        const fenceRes = await deps.fenceOrReconcileOperation(ownOp.idempotencyKey);
        const nextOps = { ...envelope.operations };
        delete nextOps[ownOp.idempotencyKey];
        saveAccountOutboxEnvelope(verifiedStorage, scope, {
            ...envelope,
            operations: nextOps,
        });

        return {
            outcome: fenceRes.outcome === 'committed' ? ('already_committed' as const) : ('fenced' as const),
        };
    });

    if (!locked.acquired) {
        throw new CrossTabOperationConflictError(
            'Một tab khác cùng tài khoản đang thực hiện lưu/đối soát phân bổ KPI. Vui lòng chờ hoàn tất.'
        );
    }

    return locked.value;
}

export interface ReconciledSaveResult {
    mode:
        | 'noop'
        | 'committed'
        | 'replayed_or_committed'
        | 'fenced_and_committed'
        | 'reconciled_already_applied'
        | 'reconciled_and_applied_delta'
        | 'recovered_abandoned_and_committed';
    replayed: boolean;
    created: number;
    removed: number;
    recoveredAbandonedCount?: number;
}

/**
 * Execute an atomic, linearly fenced, Web-Lock-serialized KPI assignment save for `accountScope`.
 * - Holds the exclusive per-account Web Lock across the ENTIRE async workflow (no TTL expiry on long requests).
 * - Fails closed if Web Locks or durable `localStorage` is unavailable.
 * - Never overwrites live foreign-tab operations (`CrossTabOperationConflictError`).
 * - Safely recovers closed/abandoned foreign-tab operations via linearizable server fencing while preserving
 *   non-overridden user intent so an abandoned tab never blocks the account forever.
 */
export async function executeReconciledKpiAssignmentSave(deps: {
    pendingChanges: PendingKpiChange[];
    employeeAssignments: EmployeeAssignmentsLookupItem[];
    storage: StorageLike | null;
    lockManager: LockManagerLike | null;
    accountScope: string;
    tabId: string;
    nowMs?: () => number;
    generateId?: () => string;
    checkOperationStatus: (idempotencyKey: string) => Promise<KpiIdempotencyCheckResponse>;
    fenceOrReconcileOperation: (idempotencyKey: string) => Promise<KpiOperationFenceResponse>;
    submitAtomicBatch: (
        payload: AtomicKpiAssignmentPayload,
        idempotencyKey: string
    ) => Promise<{ results?: Array<Record<string, any>>; removed_ids?: string[]; replayed?: boolean }>;
}): Promise<ReconciledSaveResult> {
    const scope = normalizeAccountScope(deps.accountScope);
    const verifiedStorage = assertDurableStorageAvailable(deps.storage);
    const verifiedLocks = assertLockManagerAvailable(deps.lockManager);
    const nowFn = deps.nowMs || (() => Date.now());
    const generateId = deps.generateId || generateKpiOperationId;

    const locked = await withAccountOutboxLock<ReconciledSaveResult>(verifiedLocks, scope, { ifAvailable: true }, async () => {
        let envelope = loadAccountOutboxEnvelope(verifiedStorage, scope);
        let workingPendingChanges = [...deps.pendingChanges];
        let recoveredAbandonedCount = 0;

        // Adopt an abandoned operation without dropping its persisted intent. The user must
        // reload to restore it before retrying or fencing it; never silently merge it with
        // a different tab's current edits.
        const foreignOp = Object.values(envelope.operations).find((op) => op.ownerTabId !== deps.tabId);
        if (foreignOp) {
            if (await isTabPresenceAlive(verifiedLocks, scope, foreignOp.ownerTabId)) {
                throw new CrossTabOperationConflictError('Another tab has an unresolved KPI operation.');
            }
            if (Object.values(envelope.operations).some((op) => op.ownerTabId === deps.tabId)) {
                throw new CrossTabOperationConflictError('Resolve the current operation before recovering another tab.');
            }
            envelope = saveAccountOutboxEnvelope(verifiedStorage, scope, {
                ...envelope,
                operations: { ...envelope.operations, [foreignOp.idempotencyKey]: { ...foreignOp, ownerTabId: deps.tabId } },
            });
            throw new AbandonedKpiOperationAdoptedError(envelope.operations[foreignOp.idempotencyKey]);
        }

        const committedOverrideResults: Array<Record<string, any>> = [];
        const desiredPayload = buildAtomicPayloadFromPendingChanges(
            workingPendingChanges,
            deps.employeeAssignments,
            committedOverrideResults
        );

        const ownOps = Object.values(envelope.operations).filter((op) => op.ownerTabId === deps.tabId);
        const existingOwnOp = ownOps.length > 0 ? ownOps[0] : null;

        const persistOpAndSubmit = async (
            op: PersistedKpiAssignmentOperation,
            replaceKey: string | null,
            successMode: ReconciledSaveResult['mode']
        ): Promise<ReconciledSaveResult> => {
            const opsBefore = { ...envelope.operations };
            if (replaceKey && replaceKey !== op.idempotencyKey) {
                delete opsBefore[replaceKey];
            }
            opsBefore[op.idempotencyKey] = op;
            envelope = saveAccountOutboxEnvelope(verifiedStorage, scope, {
                ...envelope,
                operations: opsBefore,
            });

            try {
                const res = await deps.submitAtomicBatch(op.payload, op.idempotencyKey);
                const latest = loadAccountOutboxEnvelope(verifiedStorage, scope);
                const opsAfter = { ...latest.operations };
                delete opsAfter[op.idempotencyKey];
                envelope = saveAccountOutboxEnvelope(verifiedStorage, scope, {
                    ...latest,
                    operations: opsAfter,
                });
                return {
                    mode: successMode,
                    replayed: Boolean(res?.replayed),
                    created: Array.isArray(res?.results) ? res.results.length : 0,
                    removed: Array.isArray(res?.removed_ids) ? res.removed_ids.length : 0,
                    recoveredAbandonedCount,
                };
            } catch (err) {
                const latest = loadAccountOutboxEnvelope(verifiedStorage, scope);
                const opsAfter = { ...latest.operations };
                if (isDefinitiveClientRejection(err)) {
                    delete opsAfter[op.idempotencyKey];
                } else {
                    opsAfter[op.idempotencyKey] = {
                        ...op,
                        status: 'ambiguous_retry',
                        updatedAt: new Date(nowFn()).toISOString(),
                    };
                }
                envelope = saveAccountOutboxEnvelope(verifiedStorage, scope, {
                    ...latest,
                    operations: opsAfter,
                });
                throw err;
            }
        };

        if (existingOwnOp) {
            if (areAtomicPayloadsEqual(existingOwnOp.payload, desiredPayload)) {
                return await persistOpAndSubmit(
                    {
                        ...existingOwnOp,
                        status: 'in_flight',
                        updatedAt: new Date(nowFn()).toISOString(),
                    },
                    null,
                    'replayed_or_committed'
                );
            }

            // Linearizable server fencing BEFORE submitting edited payload
            const fenceRes = await deps.fenceOrReconcileOperation(existingOwnOp.idempotencyKey);

            if (fenceRes.outcome === 'fenced') {
                if (desiredPayload.assignments.length === 0 && desiredPayload.removals.length === 0) {
                    const opsClean = { ...envelope.operations };
                    delete opsClean[existingOwnOp.idempotencyKey];
                    envelope = saveAccountOutboxEnvelope(verifiedStorage, scope, {
                        ...envelope,
                        operations: opsClean,
                    });
                    return { mode: 'noop', replayed: false, created: 0, removed: 0, recoveredAbandonedCount };
                }

                const nowIso = new Date(nowFn()).toISOString();
                const freshOp: PersistedKpiAssignmentOperation = {
                    idempotencyKey: generateId(),
                    accountScope: scope,
                    ownerTabId: deps.tabId,
                    payload: desiredPayload,
                    pendingChanges: workingPendingChanges,
                    status: 'in_flight',
                    createdAt: nowIso,
                    updatedAt: nowIso,
                };
                return await persistOpAndSubmit(freshOp, existingOwnOp.idempotencyKey, 'fenced_and_committed');
            }

            const committedResults = fenceRes.responsePayload?.results || [];
            const { remainingChanges, additionalRemovals } = computeRemainingChangesAfterCommittedOp(
                workingPendingChanges,
                existingOwnOp,
                committedResults
            );
            const rawDeltaPayload = buildAtomicPayloadFromPendingChanges(
                remainingChanges,
                deps.employeeAssignments,
                [...committedOverrideResults, ...committedResults]
            );
            const mergedRemovals = Array.from(new Set([...rawDeltaPayload.removals, ...additionalRemovals]));
            const deltaPayload: AtomicKpiAssignmentPayload = {
                assignments: rawDeltaPayload.assignments,
                removals: mergedRemovals,
            };

            if (deltaPayload.assignments.length === 0 && deltaPayload.removals.length === 0) {
                const opsClean = { ...envelope.operations };
                delete opsClean[existingOwnOp.idempotencyKey];
                envelope = saveAccountOutboxEnvelope(verifiedStorage, scope, {
                    ...envelope,
                    operations: opsClean,
                });
                return {
                    mode: 'reconciled_already_applied',
                    replayed: true,
                    created: committedResults.length,
                    removed: fenceRes.responsePayload?.removed_ids?.length || 0,
                    recoveredAbandonedCount,
                };
            }

            const nowIso = new Date(nowFn()).toISOString();
            const deltaOp: PersistedKpiAssignmentOperation = {
                idempotencyKey: generateId(),
                accountScope: scope,
                ownerTabId: deps.tabId,
                payload: deltaPayload,
                pendingChanges: remainingChanges,
                status: 'in_flight',
                createdAt: nowIso,
                updatedAt: nowIso,
            };
            return await persistOpAndSubmit(
                deltaOp,
                existingOwnOp.idempotencyKey,
                'reconciled_and_applied_delta'
            );
        }

        if (desiredPayload.assignments.length === 0 && desiredPayload.removals.length === 0) {
            return {
                mode: recoveredAbandonedCount > 0 ? 'reconciled_already_applied' : 'noop',
                replayed: recoveredAbandonedCount > 0,
                created: 0,
                removed: 0,
                recoveredAbandonedCount,
            };
        }

        const nowIso = new Date(nowFn()).toISOString();
        const newOp: PersistedKpiAssignmentOperation = {
            idempotencyKey: generateId(),
            accountScope: scope,
            ownerTabId: deps.tabId,
            payload: desiredPayload,
            pendingChanges: workingPendingChanges,
            status: 'in_flight',
            createdAt: nowIso,
            updatedAt: nowIso,
        };
        return await persistOpAndSubmit(
            newOp,
            null,
            recoveredAbandonedCount > 0 ? 'recovered_abandoned_and_committed' : 'committed'
        );
    });

    if (!locked.acquired) {
        throw new CrossTabOperationConflictError(
            'Một tab khác cùng tài khoản đang thực hiện lưu/đối soát phân bổ KPI. Vui lòng chờ tab kia hoàn tất rồi tải lại.'
        );
    }

    return locked.value;
}
