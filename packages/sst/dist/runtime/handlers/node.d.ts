import { RuntimeHandler } from "../handlers.js";
export declare const useNodeHandler: () => RuntimeHandler;
type SharedInstallRequest = {
    dependencies: Record<string, string>;
    architecture: "arm_64" | "x86_64" | undefined;
    forceSharp: boolean;
};
export declare function installSharedNodeModules(request: SharedInstallRequest): Promise<string>;
export {};
