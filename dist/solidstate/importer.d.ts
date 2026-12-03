export function importContainer({ db, pod, containerUrl, context, emit, outside, untargeted, leftover, }: {
    db: any;
    pod: any;
    containerUrl: any;
    context: any;
    emit?: () => void;
    outside: any;
    untargeted?: any;
    leftover?: (id: any, url: any) => any;
}): Promise<{
    added: number;
}>;
export function recheckOutside({ db, pod, containerUrl, context, ids, emit, untargeted }: {
    db: any;
    pod: any;
    containerUrl: any;
    context: any;
    ids: any;
    emit?: () => void;
    untargeted?: any;
}): Promise<void>;
