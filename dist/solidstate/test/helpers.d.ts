export function memoryDb(): any;
export function events(): {
    emit: (name: any, detail: any) => number;
    seen: any[];
    named: (name: any) => any[];
};
export function twoPods(): {
    nk: {
        fetch: (input: any, init?: {}) => Promise<Response>;
        files: Map<any, any>;
        log: any[];
        requests: (method: any, match: any) => any[];
        webId: string;
        origin: string;
        storage: string;
        profileUrl: string;
        touch: (url: any, body: any) => void;
        remove: (url: any) => void;
        failNext: (method: any, status: any, times: number, match: any, headers?: {}) => number;
        before: (method: any, match: any, fn: any) => number;
        forbid: (url: any, status?: number) => Map<any, any>;
    };
    ruth: {
        fetch: (input: any, init?: {}) => Promise<Response>;
        files: Map<any, any>;
        log: any[];
        requests: (method: any, match: any) => any[];
        webId: string;
        origin: string;
        storage: string;
        profileUrl: string;
        touch: (url: any, body: any) => void;
        remove: (url: any) => void;
        failNext: (method: any, status: any, times: number, match: any, headers?: {}) => number;
        before: (method: any, match: any, fn: any) => number;
        forbid: (url: any, status?: number) => Map<any, any>;
    };
    session: {
        info: {
            webId: string;
        };
        fetch: (url: any, init: any) => Promise<Response>;
    };
};
