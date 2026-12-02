import fs from "fs";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
delete pkg.publishConfig;
if (pkg.scripts) {
  delete pkg.scripts.prepare;
}

function stripDistPrefix(value) {
  if (typeof value !== "string") {
    return value;
  }
  return value.replace(/^\.\/dist\//, "./").replace(/^dist\//, "");
}

if (typeof pkg.main === "string") {
  pkg.main = stripDistPrefix(pkg.main);
}
if (pkg.bin !== null && typeof pkg.bin === "object") {
  for (const key of Object.keys(pkg.bin)) {
    pkg.bin[key] = stripDistPrefix(pkg.bin[key]);
  }
}
if (pkg.exports !== null && typeof pkg.exports === "object") {
  for (const key of Object.keys(pkg.exports)) {
    pkg.exports[key] = stripDistPrefix(pkg.exports[key]);
  }
}
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/package.json", `${JSON.stringify(pkg, null, 2)}\n`);
fs.copyFileSync("README.md", "dist/README.md");
