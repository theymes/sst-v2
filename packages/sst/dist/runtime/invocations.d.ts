import { Events } from "../bus.js";
export declare const ACK_BUDGET_MS = 30000;
export type TrackedInvocation = Events["function.invoked"] & {
    receivedAt: number;
    deadlineAt: number;
};
export interface WorkerError {
    errorType: string;
    errorMessage: string;
    trace: string[];
}
export declare function workerError(message: string, errorType?: string, trace?: string[]): WorkerError;
export declare function hold(evt: Events["function.invoked"]): TrackedInvocation;
export declare function isHeld(invocation: TrackedInvocation): boolean;
export declare function expiryReason(invocation: TrackedInvocation): "Lambda deadline passed before the local handler started" | "Live lambda acknowledgement budget elapsed" | undefined;
export declare function currentGeneration(functionID: string): number;
export declare function discardPoll(functionID: string): void;
export declare function whenPollingAfter(functionID: string, generation: number): Promise<number>;
export declare function pull(functionID: string): Promise<TrackedInvocation>;
export declare function deliver(invocation: TrackedInvocation): boolean;
export declare function complete(requestID: string): TrackedInvocation | undefined;
export declare function failHeld(invocation: TrackedInvocation, error: WorkerError): void;
export declare function failInflight(invocation: TrackedInvocation, error: WorkerError): void;
export declare function failFunction(functionID: string, error: WorkerError): void;
export declare function watchFailure(functionID: string): {
    promise: Promise<never>;
    cancel(): void;
};
