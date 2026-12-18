import os from "os";
import path from "path";
import fs from "fs/promises";
import { exec } from "child_process";
import fsSync from "fs";
import { useProject } from "../../project.js";
import esbuild from "esbuild";
import url from "url";
import { Worker } from "worker_threads";
import { useRuntimeWorkers } from "../workers.js";
import { Colors } from "../../cli/colors.js";
import { Logger } from "../../logger.js";
import { findAbove } from "../../util/fs.js";
import { DEV_BUILD_CACHE_FILE, collectTsconfigFiles, containsFunction, devBuildCacheKey, fingerprintMatches, metafilePaths, readDevBuildCache, stampFiles, } from "./nodeDevBuildCache.js";
// Lambda copies NODE_OPTIONS into the local worker. Node 26 rejects --tls-cipher-list there.
function nodeOptionsForWorker(nodeOptions) {
    const disallowed = /^(?:--tls-cipher-list(?:=.*)?|--use-openssl-ca)$/;
    const kept = nodeOptions
        .match(/(?:[^\s"]+|"[^"]*")+/g)
        ?.filter((part) => !disallowed.test(part));
    return kept?.join(" ") ?? "";
}
function bundleSourcemap(nodejs, metafile) {
    return !nodejs.sourcemap
        ? Object.keys(metafile?.outputs || {}).find((item) => item.endsWith(".map"))
        : undefined;
}
export const useNodeHandler = () => {
    const rebuildCache = {};
    process.on("exit", () => {
        for (const { ctx } of Object.values(rebuildCache)) {
            ctx?.dispose();
        }
    });
    const project = useProject();
    const threads = new Map();
    const stampCache = new Map();
    function stampFrom(stat) {
        const mtimeNs = stat.mtimeNs;
        return {
            mtimeNs: mtimeNs === undefined ? String(stat.mtimeMs) : mtimeNs.toString(),
            size: stat.size,
        };
    }
    function stampOf(file) {
        const existing = stampCache.get(file);
        if (existing)
            return existing;
        const pending = fs.stat(file).then((stat) => stampFrom(stat), () => null);
        stampCache.set(file, pending);
        return pending;
    }
    function stampFresh(file) {
        const pending = fs.stat(file).then((stat) => {
            const stamp = stampFrom(stat);
            stampCache.set(file, Promise.resolve(stamp));
            return stamp;
        }, () => {
            stampCache.set(file, Promise.resolve(null));
            return null;
        });
        stampCache.set(file, pending);
        return pending;
    }
    function planNodeBuild(input) {
        const parsed = path.parse(input.props.handler);
        const file = [
            ".ts",
            ".tsx",
            ".mts",
            ".cts",
            ".js",
            ".jsx",
            ".mjs",
            ".cjs",
        ]
            .map((ext) => path.join(parsed.dir, parsed.name + ext))
            .find((candidate) => fsSync.existsSync(candidate));
        if (!file) {
            return {
                ok: false,
                error: {
                    type: "error",
                    errors: [`Could not find file for handler "${input.props.handler}"`],
                },
            };
        }
        const nodejs = input.props.nodejs || {};
        const isESM = (nodejs.format || "esm") === "esm";
        const relative = path.relative(project.paths.root, path.resolve(parsed.dir));
        const extension = isESM ? ".mjs" : ".cjs";
        const target = path.join(input.out, !relative.startsWith("..") && !path.isAbsolute(input.props.handler)
            ? relative
            : "", 
        // Lambda handler can only contain 1 dot separating the file name and function name
        parsed.name.replace(".", "-") + extension);
        const handler = path
            .relative(input.out, target.replace(extension, parsed.ext))
            .split(path.sep)
            .join(path.posix.sep);
        const forceExternal = [
            "sharp",
            "pg-native",
            ...(isESM || input.props.runtime !== "nodejs16.x" ? [] : ["aws-sdk"]),
        ];
        const { external, ...override } = nodejs.esbuild || {};
        const options = {
            entryPoints: [file],
            platform: "node",
            external: [
                ...forceExternal,
                ...(nodejs.install || []),
                ...(external || []),
            ],
            loader: nodejs.loader,
            keepNames: true,
            bundle: true,
            logLevel: "silent",
            splitting: nodejs.splitting,
            metafile: true,
            outExtension: nodejs.splitting ? { ".js": ".mjs" } : undefined,
            ...(isESM
                ? {
                    format: "esm",
                    target: "esnext",
                    mainFields: ["module", "main"],
                    banner: {
                        js: [
                            `import { createRequire as topLevelCreateRequire } from 'module';`,
                            `const require = topLevelCreateRequire(import.meta.url);`,
                            `import { fileURLToPath as topLevelFileUrlToPath, URL as topLevelURL } from "url"`,
                            `const __dirname = topLevelFileUrlToPath(new topLevelURL(".", import.meta.url))`,
                            nodejs.banner || "",
                        ].join("\n"),
                    },
                }
                : {
                    format: "cjs",
                    target: "node14",
                    banner: nodejs.banner
                        ? {
                            js: nodejs.banner,
                        }
                        : undefined,
                }),
            outfile: !nodejs.splitting ? target : undefined,
            outdir: nodejs.splitting ? path.dirname(target) : undefined,
            sourcemap: input.mode === "start"
                ? "linked"
                : nodejs.sourcemap === false
                    ? false
                    : true,
            minify: nodejs.minify,
            ...override,
        };
        const cacheIdentity = input.mode === "start" &&
            !input.props.hooks?.beforeBuild &&
            !input.props.hooks?.afterBuild &&
            !containsFunction(options)
            ? {
                esbuild: esbuild.version,
                runtime: input.props.runtime ?? null,
                handler: input.props.handler ?? null,
                copyFiles: input.props.copyFiles ?? [],
                options,
            }
            : null;
        return {
            ok: true,
            file,
            parsed,
            target,
            handler,
            nodejs,
            options,
            cacheIdentity,
            forceExternal,
            external,
        };
    }
    async function linkPackageNodeModules(entryDir, out, handler) {
        const root = await findAbove(entryDir, "package.json");
        if (!root) {
            return {
                type: "error",
                errors: [`Could not find package.json for handler "${handler}"`],
            };
        }
        try {
            await fs.symlink(path.resolve(path.join(root, "node_modules")), path.resolve(path.join(out, "node_modules")), "dir");
        }
        catch { }
        return undefined;
    }
    async function rememberDevBuild(input, plan, result) {
        if (!plan.cacheIdentity || !result.metafile)
            return;
        const tsconfig = await collectTsconfigFiles(plan.parsed.dir, project.paths.root, typeof plan.options.tsconfig === "string" ? plan.options.tsconfig : undefined);
        const files = [
            ...metafilePaths(result.metafile.inputs, process.cwd()),
            ...metafilePaths(result.metafile.outputs, process.cwd()),
            ...tsconfig,
        ];
        const stamps = await stampFiles(files, stampFresh);
        if (!stamps)
            return;
        const sourcemap = bundleSourcemap(plan.nodejs, result.metafile);
        await fs.writeFile(path.join(input.out, DEV_BUILD_CACHE_FILE), JSON.stringify({
            key: devBuildCacheKey(plan.cacheIdentity),
            handler: plan.handler,
            sourcemap,
            metafile: result.metafile,
            files: stamps,
        }));
    }
    return {
        shouldBuild: (input) => {
            const cache = rebuildCache[input.functionID];
            if (!cache)
                return false;
            const relative = path
                .relative(project.paths.root, input.file)
                .split(path.sep)
                .join(path.posix.sep);
            return Boolean(cache.result.metafile?.inputs[relative]);
        },
        canHandle: (input) => input.startsWith("nodejs"),
        startWorker: async (input) => {
            const workers = await useRuntimeWorkers();
            const environment = {
                ...input.environment,
                IS_LOCAL: "true",
            };
            if (typeof environment.NODE_OPTIONS === "string") {
                const nodeOptions = nodeOptionsForWorker(environment.NODE_OPTIONS);
                if (nodeOptions) {
                    environment.NODE_OPTIONS = nodeOptions;
                }
                else {
                    delete environment.NODE_OPTIONS;
                }
            }
            const worker = new Worker(url.fileURLToPath(new URL("../../support/nodejs-runtime/index.mjs", import.meta.url)), {
                env: environment,
                execArgv: ["--enable-source-maps"],
                workerData: input,
                stderr: true,
                stdin: true,
                stdout: true,
            });
            worker.stdout.on("data", (data) => {
                workers.stdout(input.workerID, data.toString());
            });
            worker.stderr.on("data", (data) => {
                workers.stdout(input.workerID, data.toString());
            });
            worker.on("exit", () => workers.exited(input.workerID));
            threads.set(input.workerID, worker);
        },
        stopWorker: async (workerID) => {
            const worker = threads.get(workerID);
            if (!worker)
                return;
            threads.delete(workerID);
            await worker.terminate();
        },
        forgetReuseStats() {
            stampCache.clear();
        },
        reuse: async (input) => {
            if (input.mode !== "start")
                return;
            const plan = planNodeBuild(input);
            if (!plan.ok || !plan.cacheIdentity)
                return;
            const saved = await readDevBuildCache(path.join(input.out, DEV_BUILD_CACHE_FILE));
            if (!saved)
                return;
            if (saved.key !== devBuildCacheKey(plan.cacheIdentity))
                return;
            if (saved.handler !== plan.handler)
                return;
            const current = await stampFiles(Object.keys(saved.files), stampOf);
            if (!current || !fingerprintMatches(saved.files, current))
                return;
            const linked = await linkPackageNodeModules(plan.parsed.dir, input.out, input.props.handler);
            if (linked)
                return;
            rebuildCache[input.functionID] = {
                result: {
                    errors: [],
                    warnings: [],
                    outputFiles: [],
                    mangleCache: undefined,
                    metafile: saved.metafile,
                },
            };
            return {
                type: "success",
                handler: saved.handler,
                sourcemap: saved.sourcemap,
            };
        },
        build: async (input) => {
            const plan = planNodeBuild(input);
            if (!plan.ok)
                return plan.error;
            const { handler, nodejs, options, forceExternal, external, parsed } = plan;
            if (input.mode === "start") {
                const linked = await linkPackageNodeModules(parsed.dir, input.out, input.props.handler);
                if (linked)
                    return linked;
            }
            // Rebuilt using existing esbuild context
            let ctx = rebuildCache[input.functionID]?.ctx;
            if (!ctx) {
                ctx = await esbuild.context(options);
            }
            try {
                const result = await ctx.rebuild();
                // Install node_modules
                const installPackages = [
                    ...(nodejs.install || []),
                    ...forceExternal
                        .filter((pkg) => pkg !== "aws-sdk")
                        .filter((pkg) => !external?.includes(pkg))
                        .filter((pkg) => Object.values(result.metafile?.inputs || {}).some(({ imports }) => imports.some(({ path }) => path === pkg))),
                ];
                // TODO bubble up the warnings
                const warnings = [];
                Object.entries(result.metafile?.inputs || {}).forEach(([inputPath, { imports }]) => imports
                    .filter(({ path }) => path.includes("sst/constructs"))
                    .forEach(({ path }) => {
                    warnings.push(`You are importing from "${path}" in "${inputPath}". Did you mean to import from "sst/node"?`);
                }));
                if (input.mode === "deploy" && installPackages.length > 0) {
                    const src = await findAbove(parsed.dir, "package.json");
                    if (!src) {
                        return {
                            type: "error",
                            errors: [
                                `Could not find package.json for handler "${input.props.handler}"`,
                            ],
                        };
                    }
                    const json = JSON.parse(await fs
                        .readFile(path.join(src, "package.json"))
                        .then((x) => x.toString()));
                    const dependencies = Object.fromEntries(installPackages.map((pkg) => [pkg, json.dependencies?.[pkg] || "*"]));
                    await fs.writeFile(path.join(input.out, "package.json"), JSON.stringify({ dependencies }));
                    const cacheDir = await installSharedNodeModules({
                        dependencies,
                        architecture: input.props.architecture,
                        forceSharp: installPackages.includes("sharp"),
                    });
                    await fs.cp(path.join(cacheDir, "node_modules"), path.join(input.out, "node_modules"), { recursive: true, dereference: true });
                }
                // Cache esbuild result and context for rebuild
                if (input.mode === "start") {
                    rebuildCache[input.functionID] = { ctx, result };
                    try {
                        await rememberDevBuild(input, plan, result);
                    }
                    catch (err) {
                        Logger.debug("Failed to write dev build cache", input.functionID, err);
                    }
                }
                if (input.mode === "deploy") {
                    ctx.dispose();
                }
                logMemoryUsage(input.functionID, input.props.handler);
                return {
                    type: "success",
                    handler,
                    sourcemap: bundleSourcemap(nodejs, result.metafile),
                };
            }
            catch (ex) {
                const result = ex;
                if ("errors" in result) {
                    return {
                        type: "error",
                        errors: result.errors.flatMap((x) => [
                            Colors.bold(x.text),
                            x.location?.file || "",
                            Colors.dim(x.location?.line, "│", x.location?.lineText),
                        ]),
                    };
                }
                return {
                    type: "error",
                    errors: [ex.toString()],
                };
            }
        },
    };
};
const sharedInstalls = new Map();
export function installSharedNodeModules(request) {
    const key = sharedInstallKey(request);
    const existing = sharedInstalls.get(key);
    if (existing) {
        return existing;
    }
    const pending = createSharedInstall(request).catch((error) => {
        if (sharedInstalls.get(key) === pending) {
            sharedInstalls.delete(key);
        }
        throw error;
    });
    sharedInstalls.set(key, pending);
    return pending;
}
function sharedInstallKey(request) {
    const dependencies = Object.fromEntries(Object.entries(request.dependencies).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
    return JSON.stringify({
        dependencies,
        architecture: request.architecture === "arm_64" ? "arm_64" : "x86_64",
        forceSharp: request.forceSharp,
    });
}
async function createSharedInstall(request) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sst-install-"));
    try {
        Logger.debug("Installing node_modules once", Object.keys(request.dependencies).join(", "));
        await fs.writeFile(path.join(directory, "package.json"), JSON.stringify({ dependencies: request.dependencies }));
        const architecture = request.architecture === "arm_64" ? "arm64" : "x64";
        const cmd = [
            "npm install",
            "--omit=dev",
            "--omit=optional",
            "--force",
            "--platform=linux",
            `--arch=${architecture}`,
            // support npm versions 10 and above
            "--os=linux",
            `--cpu=${architecture}`,
        ];
        if (request.forceSharp) {
            /**
             * TODO: This is a workaround for issues that sharp v0.33.0 has
             * with cross platform builds. This can be removed once sharp
             * releases a new version with the fix.
             */
            cmd.push("--force sharp@0.32.6");
        }
        await new Promise((resolve, reject) => {
            exec(cmd.join(" "), { cwd: directory }, (error) => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve();
            });
        });
        return directory;
    }
    catch (error) {
        await fs.rm(directory, { recursive: true, force: true });
        throw error;
    }
}
function logMemoryUsage(functionID, handler) {
    const printInMB = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;
    const used = process.memoryUsage();
    for (const key in used) {
        // @ts-ignore
        used[key] = printInMB(used[key]);
    }
    Logger.debug({
        functionID,
        handler,
        freeMemory: printInMB(os.freemem()),
        totalMemory: printInMB(os.totalmem()),
        ...used,
    });
}
