export function readProjection(db: any, id: any): Promise<any>;
export function writeProjection(db: any, id: any, fields: any): Promise<void>;
export function forAnotherTarget(record: any, containerUrl: any, untargeted?: any): boolean;
export function dropProjection(db: any, id: any, { target }?: {}): Promise<void>;
export function droppedElsewhere(db: any, id: any, containerUrl: any, untargeted?: any): Promise<boolean>;
export function untargetedContainer(db: any, containerUrl: any): Promise<any>;
export function listProjections(db: any): Promise<any>;
export function behind(db: any, id: any, record: any, rev: any): Promise<boolean>;
