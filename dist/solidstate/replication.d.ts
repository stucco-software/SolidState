export function remoteFor(sync: any): any;
export function createReplication({ db, remote, emit, catchUpTimeoutMs, onPulled }: {
    db: any;
    remote: any;
    emit: any;
    catchUpTimeoutMs?: number;
    onPulled?: () => void;
}): {
    catchUp: () => Promise<boolean>;
    start: () => void;
    stop: () => void;
};
