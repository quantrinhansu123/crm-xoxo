import test from 'node:test';
import assert from 'node:assert/strict';

import {
    acquireTabPresenceLock,
    AbandonedKpiOperationAdoptedError,
    removeSavedKpiChanges,
    type LockManagerLike,
    CrossTabOperationConflictError,
    DurableStorageUnavailableError,
    executeReconciledKpiAssignmentSave,
    getAccountOutboxStorageKey,
    getOperationsForAccount,
    reconcilePersistedKpiOperationOnMount,
    type AtomicKpiAssignmentPayload,
    type EmployeeAssignmentsLookupItem,
    type KpiIdempotencyCheckResponse,
    type KpiOperationFenceResponse,
    type PendingKpiChange,
    type StorageLike,
} from '../src/lib/kpiAssignmentOutbox.ts';

function createLocks(): LockManagerLike {
    const held = new Set<string>();
    return { async request(name, options, callback) {
        if (held.has(name)) {
            if (options.ifAvailable) return callback(null);
            throw new Error('unexpected queued lock');
        }
        held.add(name);
        try { return await callback({ name }); } finally { held.delete(name); }
    } };
}
const locks = createLocks();

function createMemoryStorage(): StorageLike {
    const map = new Map<string, string>();
    return {
        getItem(key) {
            return map.has(key) ? map.get(key)! : null;
        },
        setItem(key, value) {
            map.set(key, value);
        },
        removeItem(key) {
            map.delete(key);
        },
    };
}

const baseEmployees: EmployeeAssignmentsLookupItem[] = [
    {
        id: 'emp-1',
        assignments: [
            { id: 'asgn-old-prim-1', policy_id: 'pol-old', assignment_type: 'primary' },
            { id: 'asgn-old-sec-1', policy_id: 'pol-sec-old', assignment_type: 'secondary' },
        ],
    },
    {
        id: 'emp-2',
        assignments: [{ id: 'asgn-old-prim-2', policy_id: 'pol-2-old', assignment_type: 'primary' }],
    },
];

test('in-flight original op1 racing edited op2: server fencing prevents delayed op1 from overwriting op2, and if op1 won first only remaining delta runs', async () => {
    // Subcase A: Server fence wins BEFORE delayed op1 arrives -> op2 commits PolC -> delayed op1 is rejected with 409 FENCED!
    {
        const storage = createMemoryStorage();
        let seq = 0;
        const serverOps = new Map<string, { status: 'committed' | 'fenced'; responsePayload?: any }>();
        let serverPrimary = 'pol-old';
        let delayedOriginalRunner: (() => Promise<void>) | null = null;

        const submitToServer = async (payload: AtomicKpiAssignmentPayload, key: string) => {
            const existing = serverOps.get(key);
            if (existing?.status === 'fenced') {
                const err: any = new Error('KPI_ASSIGNMENT_OPERATION_FENCED');
                err.response = { status: 409 };
                throw err;
            }
            if (existing?.status === 'committed') {
                return { ...existing.responsePayload, replayed: true };
            }
            const first = payload.assignments[0];
            if (first) serverPrimary = first.policy_id;
            const responsePayload = {
                results: payload.assignments.map((a, idx) => ({ id: `asgn-${key}-${idx}`, ...a })),
                removed_ids: payload.removals,
            };
            serverOps.set(key, { status: 'committed', responsePayload });
            return { ...responsePayload, replayed: false };
        };

        const fenceOnServer = async (key: string): Promise<KpiOperationFenceResponse> => {
            const existing = serverOps.get(key);
            if (existing?.status === 'committed') {
                return { outcome: 'committed', idempotencyKey: key, responsePayload: existing.responsePayload };
            }
            serverOps.set(key, { status: 'fenced' });
            return { outcome: 'fenced', idempotencyKey: key };
        };

        // 1. User submits op1 (PolA), client times out while op1 is STILL in transit to server!
        await assert.rejects(
            () =>
                executeReconciledKpiAssignmentSave({
                    pendingChanges: [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }],
                    employeeAssignments: baseEmployees,
                    storage,
                    accountScope: 'user-1',
                    tabId: 'tab-1',
                    lockManager: locks,
                    generateId: () => `k-${++seq}`,
                    checkOperationStatus: async () => ({ found: false }),
                    fenceOrReconcileOperation: fenceOnServer,
                    submitAtomicBatch: async (payload, key) => {
                        // Capture delayed in-flight original to execute LATER after op2 commits!
                        delayedOriginalRunner = async () => {
                            await submitToServer(payload, key);
                        };
                        throw new Error('Client timeout while request still in flight');
                    },
                }),
            /Client timeout/
        );

        // 2. User edits Emp1 to PolC and clicks Save -> fences k-1 FIRST, then commits k-2 (PolC)!
        const editedRes = await executeReconciledKpiAssignmentSave({
            pendingChanges: [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-C' }],
            employeeAssignments: baseEmployees,
            storage,
            accountScope: 'user-1',
            tabId: 'tab-1',
                    lockManager: locks,
            generateId: () => `k-${++seq}`,
            checkOperationStatus: async () => ({ found: false }),
            fenceOrReconcileOperation: fenceOnServer,
            submitAtomicBatch: submitToServer,
        });
        assert.equal(editedRes.mode, 'fenced_and_committed');
        assert.equal(serverPrimary, 'pol-C');

        // 3. Now delayed in-flight original op1 (k-1 -> PolA) finally reaches server -> REJECTED with 409 FENCED!
        assert.ok(delayedOriginalRunner);
        await assert.rejects(delayedOriginalRunner, (err: any) => err?.response?.status === 409);
        assert.equal(serverPrimary, 'pol-C', 'Delayed in-flight original must NEVER overwrite newer edited commit');
    }

    // Subcase B: In-flight original op1 committed BEFORE fence -> fence returns committed -> ONLY delta runs (cancels removed secondary, never duplicates PolA)
    {
        const storage = createMemoryStorage();
        let seq = 0;
        const submitted: Array<{ key: string; payload: AtomicKpiAssignmentPayload }> = [];

        await assert.rejects(() =>
            executeReconciledKpiAssignmentSave({
                pendingChanges: [
                    { type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' },
                    { type: 'add_secondary', employee_id: 'emp-1', policy_id: 'pol-B' },
                ],
                employeeAssignments: baseEmployees,
                storage,
                accountScope: 'user-1',
                tabId: 'tab-1',
                    lockManager: locks,
                generateId: () => `k-${++seq}`,
                checkOperationStatus: async () => ({ found: false }),
                fenceOrReconcileOperation: async (key) => ({ outcome: 'fenced', idempotencyKey: key }),
                submitAtomicBatch: async (payload, key) => {
                    submitted.push({ key, payload });
                    throw new Error('Response lost after commit');
                },
            })
        );

        // User keeps Emp1 -> PolA, cancels PolB, and adds Emp2 -> PolC
        const deltaRes = await executeReconciledKpiAssignmentSave({
            pendingChanges: [
                { type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' },
                { type: 'set_primary', employee_id: 'emp-2', policy_id: 'pol-C' },
            ],
            employeeAssignments: baseEmployees,
            storage,
            accountScope: 'user-1',
            tabId: 'tab-1',
                    lockManager: locks,
            generateId: () => `k-${++seq}`,
            checkOperationStatus: async () => ({ found: false }),
            fenceOrReconcileOperation: async (key) => ({
                outcome: 'committed',
                idempotencyKey: key,
                responsePayload: {
                    results: [
                        { id: 'asgn-A', employee_id: 'emp-1', policy_id: 'pol-A', assignment_type: 'primary' },
                        { id: 'asgn-B', employee_id: 'emp-1', policy_id: 'pol-B', assignment_type: 'secondary' },
                    ],
                    removed_ids: [],
                },
            }),
            submitAtomicBatch: async (payload, key) => {
                submitted.push({ key, payload });
                return { results: [{ id: 'asgn-C' }], removed_ids: payload.removals, replayed: false };
            },
        });

        assert.equal(deltaRes.mode, 'reconciled_and_applied_delta');
        assert.deepEqual(submitted[1].payload, {
            assignments: [{ employee_id: 'emp-2', policy_id: 'pol-C', assignment_type: 'primary' }],
            removals: ['asgn-B'],
        });
        assert.equal(getOperationsForAccount(storage, 'user-1').length, 0);
    }
});

test('multi-user account scoping isolates pending operations across accounts and rejects blank accountScope', async () => {
    const storage = createMemoryStorage();
    assert.notEqual(getAccountOutboxStorageKey('user-A'), getAccountOutboxStorageKey('user-B'));

    // Blank accountScope fails closed with DurableStorageUnavailableError
    await assert.rejects(
        () =>
            executeReconciledKpiAssignmentSave({
                pendingChanges: [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }],
                employeeAssignments: baseEmployees,
                storage,
                accountScope: '   ',
                tabId: 'tab-1',
                    lockManager: locks,
                checkOperationStatus: async () => ({ found: false }),
                fenceOrReconcileOperation: async (key) => ({ outcome: 'fenced', idempotencyKey: key }),
                submitAtomicBatch: async () => ({ results: [] }),
            }),
        (err: any) => err instanceof DurableStorageUnavailableError
    );

    // User A leaves an unresolved operation in storage
    await assert.rejects(() =>
        executeReconciledKpiAssignmentSave({
            pendingChanges: [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }],
            employeeAssignments: baseEmployees,
            storage,
            accountScope: 'user-A',
            tabId: 'tab-1',
                    lockManager: locks,
            generateId: () => 'op-user-A',
            checkOperationStatus: async () => ({ found: false }),
            fenceOrReconcileOperation: async (key) => ({ outcome: 'fenced', idempotencyKey: key }),
            submitAtomicBatch: async () => {
                throw new Error('Network dropped for user A');
            },
        })
    );

    // User B logs in on the SAME browser & SAME tab -> saves cleanly without overwriting or touching User A's op!
    const userBRes = await executeReconciledKpiAssignmentSave({
        pendingChanges: [{ type: 'set_primary', employee_id: 'emp-2', policy_id: 'pol-B' }],
        employeeAssignments: baseEmployees,
        storage,
        accountScope: 'user-B',
        tabId: 'tab-1',
                    lockManager: locks,
        generateId: () => 'op-user-B',
        checkOperationStatus: async () => ({ found: false }),
        fenceOrReconcileOperation: async (key) => ({ outcome: 'fenced', idempotencyKey: key }),
        submitAtomicBatch: async () => ({ results: [{ id: 'asgn-B' }], removed_ids: [], replayed: false }),
    });
    assert.equal(userBRes.mode, 'committed');

    // User A's unresolved operation is STILL completely intact!
    const userAOps = getOperationsForAccount(storage, 'user-A');
    assert.equal(userAOps.length, 1);
    assert.equal(userAOps[0].idempotencyKey, 'op-user-A');
    assert.equal(getOperationsForAccount(storage, 'user-B').length, 0);
});

test('Web Locks serialize reconciliation and recover an abandoned operation without losing intent', async () => {
    const storage = createMemoryStorage();
    const manager = createLocks();
    const presence = acquireTabPresenceLock(manager, 'user-1', 'tab-1');
    await presence.ready;
    const changes: PendingKpiChange[] = [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }];
    await assert.rejects(() => executeReconciledKpiAssignmentSave({
        pendingChanges: changes, employeeAssignments: baseEmployees, storage, lockManager: manager,
        accountScope: 'user-1', tabId: 'tab-1', generateId: () => 'old-key',
        checkOperationStatus: async () => ({ found: false }),
        fenceOrReconcileOperation: async key => ({ outcome: 'fenced', idempotencyKey: key }),
        submitAtomicBatch: async () => { throw new Error('timeout'); },
    }), /timeout/);
    const live = await reconcilePersistedKpiOperationOnMount({ storage, lockManager: manager,
        accountScope: 'user-1', tabId: 'tab-2', checkOperationStatus: async () => ({ found: false }) });
    assert.equal(live.status, 'foreign_tab_pending');
    presence.release();
    await new Promise(resolve => setTimeout(resolve, 0));
    const recovered = await reconcilePersistedKpiOperationOnMount({ storage, lockManager: manager,
        accountScope: 'user-1', tabId: 'tab-2', checkOperationStatus: async () => ({ found: false }) });
    assert.equal(recovered.status, 'adopted_abandoned');
    assert.deepEqual(recovered.ownOperation?.pendingChanges, changes);
    assert.equal(recovered.ownOperation?.idempotencyKey, 'old-key');
});

test('held account lock blocks concurrent reconciliation and long requests', async () => {
    const storage = createMemoryStorage();
    const manager = createLocks();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const waiting = new Promise<void>(r => { release = r; });
    const first = executeReconciledKpiAssignmentSave({
        pendingChanges: [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }],
        employeeAssignments: baseEmployees, storage, lockManager: manager, accountScope: 'user-1', tabId: 'tab-1',
        checkOperationStatus: async () => ({ found: false }),
        fenceOrReconcileOperation: async key => ({ outcome: 'fenced', idempotencyKey: key }),
        submitAtomicBatch: async () => { entered(); await waiting; return { results: [] }; },
    });
    await started;
    const concurrent = await reconcilePersistedKpiOperationOnMount({ storage, lockManager: manager,
        accountScope: 'user-1', tabId: 'tab-2', checkOperationStatus: async () => ({ found: false }) });
    assert.equal(concurrent.status, 'foreign_tab_active');
    assert.equal(getOperationsForAccount(storage, 'user-1').length, 1);
    release(); await first;
});

test('durable storage failure (null, quota/security error, silent drop, corrupt JSON) fails closed BEFORE sending any HTTP mutation', async () => {
    let submitCalls = 0;

    const brokenStorages: Array<StorageLike | null> = [
        null,
        {
            getItem() { return null; },
            setItem() { throw new Error('QuotaExceededError'); },
            removeItem() {},
        },
        {
            getItem() { return null; },
            setItem() { /* silently drops writes */ },
            removeItem() {},
        },
    ];

    for (const broken of brokenStorages) {
        await assert.rejects(
            () =>
                executeReconciledKpiAssignmentSave({
                    pendingChanges: [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }],
                    employeeAssignments: baseEmployees,
                    storage: broken,
                    accountScope: 'user-1',
                    tabId: 'tab-1',
                    lockManager: locks,
                    checkOperationStatus: async () => ({ found: false }),
                    fenceOrReconcileOperation: async (key) => ({ outcome: 'fenced', idempotencyKey: key }),
                    submitAtomicBatch: async () => {
                        submitCalls++;
                        return { results: [] };
                    },
                }),
            (err: any) => err instanceof DurableStorageUnavailableError
        );

        const mountRes = await reconcilePersistedKpiOperationOnMount({
            storage: broken,
            accountScope: 'user-1',
            tabId: 'tab-1',
                    lockManager: locks,
            checkOperationStatus: async () => ({ found: false }),
        });
        assert.equal(mountRes.status, 'coordination_unavailable');
    }

    // Corrupt persisted envelope fails closed rather than silently erasing unknown pending operations
    const corruptStorage = createMemoryStorage();
    corruptStorage.setItem(getAccountOutboxStorageKey('user-1'), '{corrupt-json');
    const mountCorrupt = await reconcilePersistedKpiOperationOnMount({
        storage: corruptStorage,
        accountScope: 'user-1',
        tabId: 'tab-1',
                    lockManager: locks,
        checkOperationStatus: async () => ({ found: false }),
    });
    assert.equal(mountCorrupt.status, 'coordination_unavailable');
    assert.equal(submitCalls, 0, 'Must NEVER send HTTP mutations when durable storage is unavailable or corrupt');
});

test('missing Web Locks fails closed before submitting', async () => {
    let submitted = false;
    await assert.rejects(() => executeReconciledKpiAssignmentSave({
        pendingChanges: [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }],
        employeeAssignments: baseEmployees, storage: createMemoryStorage(), lockManager: null,
        accountScope: 'user-1', tabId: 'tab-1', checkOperationStatus: async () => ({ found: false }),
        fenceOrReconcileOperation: async key => ({ outcome: 'fenced', idempotencyKey: key }),
        submitAtomicBatch: async () => { submitted = true; return {}; },
    }), /Web Locks/);
    assert.equal(submitted, false);
});

test('save adopts an abandoned foreign operation without dropping its key or intent', async () => {
    const storage = createMemoryStorage();
    const manager = createLocks();
    const changes: PendingKpiChange[] = [{ type: 'set_primary', employee_id: 'emp-1', policy_id: 'pol-A' }];
    await assert.rejects(() => executeReconciledKpiAssignmentSave({
        pendingChanges: changes, employeeAssignments: baseEmployees, storage, lockManager: manager,
        accountScope: 'user-1', tabId: 'dead-tab', generateId: () => 'old-key',
        checkOperationStatus: async () => ({ found: false }),
        fenceOrReconcileOperation: async key => ({ outcome: 'fenced', idempotencyKey: key }),
        submitAtomicBatch: async () => { throw new Error('timeout'); },
    }), /timeout/);
    let sent = false;
    await assert.rejects(() => executeReconciledKpiAssignmentSave({
        pendingChanges: [], employeeAssignments: baseEmployees, storage, lockManager: manager,
        accountScope: 'user-1', tabId: 'new-tab', checkOperationStatus: async () => ({ found: false }),
        fenceOrReconcileOperation: async key => ({ outcome: 'fenced', idempotencyKey: key }),
        submitAtomicBatch: async () => { sent = true; return {}; },
    }), AbandonedKpiOperationAdoptedError);
    const [op] = getOperationsForAccount(storage, 'user-1');
    assert.equal(op.ownerTabId, 'new-tab');
    assert.equal(op.idempotencyKey, 'old-key');
    assert.deepEqual(op.pendingChanges, changes);
    assert.equal(sent, false);
});

test('completed saves clear only submitted draft entries', () => {
    const original: PendingKpiChange = { type: 'set_primary', employee_id: 'emp-1', policy_id: 'A' };
    const later: PendingKpiChange = { type: 'set_primary', employee_id: 'emp-1', policy_id: 'B' };
    assert.deepEqual(removeSavedKpiChanges([original, later], [original]), [later]);
    assert.deepEqual(removeSavedKpiChanges([later], [original]), [later]);
});

test('account views are keyed and only explicit adoption merges recovered intent', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../src/components/kpi/KPIAssignmentsTab.tsx', import.meta.url), 'utf8');
    assert.match(source, /<KPIAssignmentsForAccount key=\{accountScope\} accountScope=\{accountScope\}/);
    assert.match(source, /if \(err instanceof AbandonedKpiOperationAdoptedError\)/);
    assert.match(source, /disabled=\{saving \|\| initializing\}/);
    assert.match(source, /if \(savingRef\.current \|\| initializing\) return/);
});
