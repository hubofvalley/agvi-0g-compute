import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(root, "rust", "usage-analytics-rs");
const manifest = join(crate, "Cargo.toml");
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? join(crate, "target"));
const env = { ...process.env, CARGO_TARGET_DIR: target };

execFileSync("cargo", ["build", "--manifest-path", manifest, "--release"], {
  cwd: root,
  env,
  stdio: "inherit",
});

const candidates = process.platform === "win32"
  ? ["usage_analytics_rs.dll", "libusage_analytics_rs.dll"]
  : process.platform === "darwin"
    ? ["libusage_analytics_rs.dylib"]
    : ["libusage_analytics_rs.so"];
const source = candidates
  .map((name) => join(target, "release", name))
  .find((path) => existsSync(path));
if (!source) {
  throw new Error("cargo build succeeded but no native library was found in " + join(target, "release"));
}

const platformDir = process.platform + "-" + process.arch;
const outputDir = join(root, "dist", "native", platformDir);
const output = join(outputDir, "usage-analytics-rs.node");
mkdirSync(outputDir, { recursive: true });
copyFileSync(source, output);
console.log("built " + output + " from " + source);
