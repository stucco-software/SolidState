export function createProjector({ db, pod, containerUrl, context, emit, retryBaseMs, podOnly, pullNode, gate, untargeted, waitForReplication, }: {
    db: any;
    pod: any;
    containerUrl: any;
    context: any;
    emit?: () => void;
    retryBaseMs?: number;
    podOnly?: boolean;
    pullNode?: () => Promise<void>;
    gate?: {
        pausedUntil: number;
    };
    untargeted?: any;
    waitForReplication?: boolean;
}): {
    projectDoc: (doc: any) => Promise<"deleted" | "skipped" | "held" | "conflicted" | "unchanged" | "pulled" | "outside-change" | "behind" | "requeued" | "projected">;
    projectAll: () => Promise<void>;
    start: () => Promise<void>;
    stop: () => void;
    idle: () => Promise<void>;
    enqueue: (id: any) => Promise<void>;
    pendingRetries: () => number;
    run: (fn: any) => Promise<void>;
    hold: (ids: any) => void;
    release: (ids: any) => void;
    caughtUp: () => void;
    defer: (ids: any) => void;
    heldCount: () => number;
};
