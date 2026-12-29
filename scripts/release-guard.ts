/**
 * Release guard entry (D21 + audit H10).
 *   vpx ./scripts/release-guard.ts --dir release/0.3.0
 *     [--platforms mac,win,linux] [--write-checksums] [--strict]
 *     [--require-preexisting-checksums]
 *
 * H10 fixes over the core guard, enforced here at the pipeline entry:
 * - Platforms default to mac,win,linux: omitting --platforms used to
 *   skip updater-metadata checks entirely.
 * - latest*.yml is verified by CONTENT, not presence: every files[]
 *   entry must exist in the dir with matching size and sha512
 *   (base64), and version must be present. Presence-only was
 *   self-certification.
 * - --write-checksums in the same run that verifies them is
 *   self-referential: it is labelled as such, and publish must run
 *   with --require-preexisting-checksums (checksums produced by the
 *   build job, verified against the downloaded artifacts) so the
 *   verification can actually fail.
 * - Strict mode also via JIN_RELEASE_STRICT=1 (CI sets it once signing
 *   credentials exist; until then CI passes --strict explicitly only
 *   where the user has provisioned certificates — see release.yml).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  formatReleaseGuard,
  runReleaseGuard,
  writeChecksums,
} from "../electron/core/release/release-guard";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const value = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const dir = resolve(value("--dir") ?? join(root, "release"));
const wroteChecksums = args.includes("--write-checksums");
if (args.includes("--combine-checksums")) {
  // Publish step: per-platform SHA256SUMS-<platform> files were written
  // by the three build jobs and travelled with the artifacts. Verify
  // every entry against the downloaded files FIRST, then write the
  // combined SHA256SUMS the core guard (and the release) uses. Writing
  // combined checksums from unverified entries would be self-certifying.
  const combined = new Map<string, string>();
  for (const platform of ["mac", "win", "linux"]) {
    const path = join(dir, `SHA256SUMS-${platform}`);
    if (!existsSync(path)) {
      console.error(
        `release guard FAIL: ${path} missing; build job for ${platform} did not produce checksums`,
      );
      process.exit(1);
    }
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const match = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
      if (!match) continue;
      const [, expected, name] = match;
      const target = join(dir, basename(name!));
      if (!existsSync(target)) {
        console.error(`release guard FAIL: SHA256SUMS-${platform} lists missing file ${name}`);
        process.exit(1);
      }
      const actual = createHash("sha256").update(readFileSync(target)).digest("hex");
      if (actual !== expected!.toLowerCase()) {
        console.error(
          `release guard FAIL: checksum mismatch for ${name} (from ${platform} build job)`,
        );
        process.exit(1);
      }
      combined.set(basename(name!), actual);
    }
  }
  writeFileSync(
    join(dir, "SHA256SUMS"),
    [...combined.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, hash]) => `${hash}  ${name}`)
      .join("\n") + "\n",
    "utf8",
  );
  console.log(
    `combined SHA256SUMS written from verified per-platform checksums (${combined.size} artifacts)`,
  );
}
const checksumsExistedBefore = existsSync(join(dir, "SHA256SUMS"));
if (args.includes("--require-preexisting-checksums") && !checksumsExistedBefore) {
  console.error(
    "release guard FAIL: SHA256SUMS did not exist before this run; " +
      "publish verification must check checksums produced by the build job, not write its own",
  );
  process.exit(1);
}
if (wroteChecksums) {
  console.log(`wrote ${writeChecksums(dir)}`);
  console.log(
    "note: checksums were written by THIS run, so verifying them now is self-referential; " +
      "the publish step must re-verify with --require-preexisting-checksums",
  );
}
const config: unknown = parse(
  readFileSync(join(root, "electron-builder.json5"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
);
const requested = (value("--platforms") ?? "mac,win,linux").split(",").filter(Boolean);
const platforms = requested.filter((p): p is "mac" | "win" | "linux" =>
  ["mac", "win", "linux"].includes(p),
);
if (platforms.length !== requested.length || platforms.length === 0) {
  console.error(`release guard FAIL: invalid --platforms "${requested.join(",")}" (mac,win,linux)`);
  process.exit(1);
}
const strict = args.includes("--strict") || process.env.JIN_RELEASE_STRICT === "1";
const report = runReleaseGuard({
  dir,
  builderConfig: config,
  env: process.env,
  strict,
  platforms,
});
console.log(formatReleaseGuard(report));

// latest*.yml content verification (not presence-only).
const ymlFor = { mac: "latest-mac.yml", win: "latest.yml", linux: "latest-linux.yml" } as const;
let latestOk = true;
for (const platform of platforms) {
  const ymlPath = join(dir, ymlFor[platform]);
  if (!existsSync(ymlPath)) continue; // core guard already errors
  try {
    const doc = parse(readFileSync(ymlPath, "utf8")) as {
      version?: unknown;
      files?: Array<{ url?: unknown; sha512?: unknown; size?: unknown }>;
    };
    if (typeof doc.version !== "string" || !doc.version) {
      console.error(`[ERR ] ${ymlFor[platform]}: missing version`);
      latestOk = false;
    }
    if (!Array.isArray(doc.files) || doc.files.length === 0) {
      console.error(`[ERR ] ${ymlFor[platform]}: no files[] entries; updater would find nothing`);
      latestOk = false;
      continue;
    }
    for (const file of doc.files) {
      const name = typeof file.url === "string" ? basename(file.url) : "";
      const target = join(dir, name);
      if (!name || !existsSync(target)) {
        console.error(
          `[ERR ] ${ymlFor[platform]}: referenced file ${String(file.url)} not in ${dir}`,
        );
        latestOk = false;
        continue;
      }
      if (typeof file.size === "number" && statSync(target).size !== file.size) {
        console.error(
          `[ERR ] ${ymlFor[platform]}: ${name} size ${statSync(target).size} != yml ${file.size}`,
        );
        latestOk = false;
      }
      if (typeof file.sha512 === "string" && file.sha512) {
        const actual = createHash("sha512").update(readFileSync(target)).digest("base64");
        if (actual !== file.sha512) {
          console.error(`[ERR ] ${ymlFor[platform]}: ${name} sha512 does not match the artifact`);
          latestOk = false;
        }
      } else {
        console.error(`[ERR ] ${ymlFor[platform]}: ${name} has no sha512 in updater metadata`);
        latestOk = false;
      }
    }
    if (latestOk) console.log(`[ok  ] ${ymlFor[platform]} content verifies against artifacts`);
  } catch (error) {
    console.error(
      `[ERR ] ${ymlFor[platform]}: unparseable updater metadata: ${error instanceof Error ? error.message : String(error)}`,
    );
    latestOk = false;
  }
}
process.exit(report.ok && latestOk ? 0 : 1);
