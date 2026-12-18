export declare const PREBUILD_RECENCY_MS: number;
export type DevInvocations = Record<string, number>;
export declare function recentInvocationIds(records: DevInvocations, now: number, maxAge?: number): Set<string>;
export declare function pruneInvocations(records: DevInvocations, now: number, maxAge?: number): DevInvocations;
export declare function parseInvocations(text: string): DevInvocations;
export declare function recentInvokedFunctionIds(): Promise<Set<string>>;
export declare function noteDevInvocation(functionID: string): void;
