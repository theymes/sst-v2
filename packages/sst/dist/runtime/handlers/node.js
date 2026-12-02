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
// Lambda copies NODE_OPTIONS into the local worker. Node 26 rejects --tls-cipher-list there.
function nodeOptionsForWorker(nodeOptions) {
    const disallowed = /^(?:--tls-cipher-list(?:=.*)?|--use-openssl-ca)$/;
    const kept = nodeOptions
        .match(/(?:[^\s"]+|"[^"]*")+/g)
        ?.filter((part) => !disallowed.test(part));
    return kept?.join(" ") ?? "";
}
export const useNodeHandler = () => {
    const rebuildCache = {};
    process.on("exit", () => {
        for (const { ctx } of Object.values(rebuildCache)) {
            ctx.dispose();
        }
    });
    const project = useProject();
    const threads = new Map();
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
            new Promise(async () => {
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
            });
        },
        stopWorker: async (workerID) => {
            const worker = threads.get(workerID);
            await worker?.terminate();
        },
        build: async (input) => {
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
                .find((file) => {
                return fsSync.existsSync(file);
            });
            if (!file)
                return {
                    type: "error",
                    errors: [`Could not find file for handler "${input.props.handler}"`],
                };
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
            if (input.mode === "start") {
                const root = await findAbove(parsed.dir, "package.json");
                if (!root) {
                    return {
                        type: "error",
                        errors: [
                            `Could not find package.json for handler "${input.props.handler}"`,
                        ],
                    };
                }
                const dir = path.join(root, "node_modules");
                try {
                    await fs.symlink(path.resolve(dir), path.resolve(path.join(input.out, "node_modules")), "dir");
                }
                catch { }
            }
            // Rebuilt using existing esbuild context
            let ctx = rebuildCache[input.functionID]?.ctx;
            const forceExternal = [
                "sharp",
                "pg-native",
                ...(isESM || input.props.runtime !== "nodejs16.x" ? [] : ["aws-sdk"]),
            ];
            const { external, ...override } = nodejs.esbuild || {};
            if (!ctx) {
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
                    // always generate sourcemaps in local
                    // never generate sourcemaps if explicitly false
                    // otherwise generate sourcemaps
                    sourcemap: input.mode === "start"
                        ? "linked"
                        : nodejs.sourcemap === false
                            ? false
                            : true,
                    minify: nodejs.minify,
                    ...override,
                };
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
                }
                if (input.mode === "deploy") {
                    ctx.dispose();
                }
                logMemoryUsage(input.functionID, input.props.handler);
                return {
                    type: "success",
                    handler,
                    sourcemap: !nodejs.sourcemap
                        ? Object.keys(result.metafile?.outputs || {}).find((item) => item.endsWith(".map"))
                        : undefined,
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
