import type { Metafile } from "esbuild";
export declare const DEV_BUILD_CACHE_FILE = ".sst-dev-build.json";
export interface FileStamp {
    mtimeNs: string;
    size: number;
}
export interface DevBuildCache {
    key: string;
    handler: string;
    sourcemap?: string;
    metafile: Metafile;
    files: Record<string, FileStamp>;
}
export declare function devBuildCacheKey(identity: unknown): string;
export declare function stableStringify(value: unknown): string;
export declare function containsFunction(value: unknown): boolean;
export declare function fingerprintMatches(recorded: Record<string, FileStamp>, current: Record<string, FileStamp>): boolean;
export declare function metafilePaths(files: Record<string, unknown>, root: string): string[];
export declare function stampFiles(files: readonly string[], read: (file: string) => Promise<FileStamp | null>): Promise<Record<string, FileStamp> | undefined>;
export declare function parseTsconfigExtends(source: string): string[];
export declare function resolveTsconfigExtends(fromFile: string, spec: string): string | undefined;
export declare function collectTsconfigFiles(entryDir: string, projectRoot: string, explicit: string | undefined): Promise<string[]>;
export declare function isDevBuildCache(value: unknown): value is DevBuildCache;
export declare function readDevBuildCache(file: string): Promise<DevBuildCache | undefined>;
