import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConstraintFileDraft, ConstraintRule } from "../../../shared/constraints";
import { ulid } from "../ids/ulid";

/**
 * Invariant → property-test template draft.
 *
 * The cheapest path that actually runs: a standalone `.mjs` file under
 * `jin-invariants/`, executed by a standing command constraint
 * (`node jin-invariants/<slug>.property.mjs`). It does not depend on the
 * project's test-framework discovery rules, so it runs the same in the
 * isolated implementation workspace as on the user's machine. When the
 * project already depends on fast-check, the template uses it (real
 * shrinking, richer arbitraries); otherwise it is a zero-dependency seeded
 * sampler — deterministic across runs, no install required.
 *
 * The template is a scaffold, not a proof: prose invariants cannot be
 * compiled into checks automatically, so `checkInvariant` throws
 * "not implemented" until a human (or an approved implementation) fills it
 * in. The command therefore FAILS until completed — it never passes
 * vacuously, and enabling the rule makes that failure visible in every
 * implementation's deterministic checks until the property is real.
 *
 * Nothing here writes to disk. The draft travels inside a pending
 * constraint proposal; only user approval writes the file (see session
 * approveConstraintProposal). No TLA+/Lean: the property runs as ordinary
 * code in the existing check pipeline.
 */

export interface InvariantDraft {
  rule: ConstraintRule;
  fileDraft: ConstraintFileDraft;
  /** True when the template imports fast-check (project already has it). */
  usesFastCheck: boolean;
}

function slugFor(text: string): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 8);
  return ascii ? `${ascii}-${hash}` : `invariant-${hash}`;
}

export function projectHasFastCheck(root: string): boolean {
  const packagePath = join(root, "package.json");
  if (!existsSync(packagePath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(pkg.dependencies?.["fast-check"] ?? pkg.devDependencies?.["fast-check"]);
  } catch {
    return false;
  }
}

function templateContent(invariant: string, usesFastCheck: boolean): string {
  const header = [
    "// Property test drafted by Jin from an invariant description.",
    "//",
    `// Invariant: ${invariant.replace(/\s+/g, " ").slice(0, 300)}`,
    "//",
    "// TODO: implement checkInvariant(sample) so it returns true exactly when",
    "// the invariant holds for that sample (import the code under test above).",
    "// Until then this file throws and the standing constraint that runs it",
    "// fails — by design: an unimplemented property must never pass vacuously.",
    "",
  ].join("\n");
  if (usesFastCheck) {
    return `${header}import fc from "fast-check";

// TODO: narrow this arbitrary to the invariant's real input domain, e.g.
// fc.record({ ... }), fc.array(fc.string()), fc.integer({ min: 0 }).
const arbitrary = fc.anything();

function checkInvariant(_sample) {
  throw new Error("checkInvariant is not implemented yet — fill in the property");
}

fc.assert(
  fc.property(arbitrary, (sample) => checkInvariant(sample) === true),
  { numRuns: 200 },
);
console.log("invariant property holds (200 fast-check runs)");
`;
  }
  return `${header}// Zero-dependency seeded sampler (the project has no fast-check).
// Deterministic: the same seed produces the same samples on every run, so a
// failure reproduces exactly. Replace sampleInput with generators for the
// invariant's real input domain.

let state = 0x9e3779b9;
function random() {
  // mulberry32
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function sampleInput() {
  // TODO: generate one input from the invariant's domain using random().
  return Math.floor(random() * 1000);
}

function checkInvariant(_sample) {
  throw new Error("checkInvariant is not implemented yet — fill in the property");
}

const RUNS = 500;
for (let i = 0; i < RUNS; i += 1) {
  const sample = sampleInput();
  if (checkInvariant(sample) !== true) {
    throw new Error(
      \`invariant violated on run \${i} with sample \${JSON.stringify(sample)}\`,
    );
  }
}
console.log(\`invariant property holds (\${RUNS} seeded samples)\`);
`;
}

/**
 * Build the pending-proposal payload for an invariant description. Pure
 * except for reading package.json to pick the template flavour.
 */
export function draftInvariantTest(root: string, invariantText: string): InvariantDraft {
  const invariant = invariantText.trim().slice(0, 2_000);
  if (!invariant) throw new Error("An invariant description is required");
  const usesFastCheck = projectHasFastCheck(root);
  const path = `jin-invariants/${slugFor(invariant)}.property.mjs`;
  const rule: ConstraintRule = {
    id: ulid(),
    name: `invariant: ${invariant.replace(/\s+/g, " ").slice(0, 80)}`,
    enabled: false,
    source: "invariant",
    createdAt: new Date().toISOString(),
    kind: "command",
    command: `node ${path}`,
    expectExitCode: 0,
  };
  return {
    rule,
    fileDraft: { path, content: templateContent(invariant, usesFastCheck) },
    usesFastCheck,
  };
}
