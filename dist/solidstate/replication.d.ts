export function remoteFor(sync: any): any;
export function createReplication({ db, remote, emit, catchUpTimeoutMs, onIdle }: {
    db: any;
    remote: any;
    emit: any;
    catchUpTimeoutMs?: number;
    onIdle?: () => void;
}): {
    catchUp: () => Promise<boolean>;
    start: () => void;
    stop: () => void;
};
