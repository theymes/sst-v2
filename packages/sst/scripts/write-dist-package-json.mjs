import fs from "fs";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
delete pkg.publishConfig;
if (pkg.scripts) {
  delete pkg.scripts.prepare;
}
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/package.json", `${JSON.stringify(pkg, null, 2)}\n`);
fs.copyFileSync("README.md", "dist/README.md");
