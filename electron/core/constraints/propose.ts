import { parseConstraintRule, type ConstraintRule } from "../../../shared/constraints";
import { completeJson, type ProviderConfig, type ProviderTokenUsage } from "../agent/provider";
import { ulid } from "../ids/ulid";
import { validateRuleForProject } from "./store";

/**
 * Distill a user correction ("don't use X", "src/ui must not import the db
 * layer") into a draft constraint rule. The draft is only ever a proposal:
 * a human approves it before it can fail a build, so a bad distillation
 * costs a rejected proposal, never a wrong standing rule.
 *
 * Two paths: the configured provider model (best effort), and a small
 * heuristic for the common phrasings. When neither can produce a valid
 * rule the caller gets an explicit error — inventing a rule the user did
 * not ask for would be worse than none.
 */

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** First quoted/backticked token, else the first path/identifier-like token. */
function extractToken(text: string): string | null {
  const quoted = /["'`]([^"'`\n]{1,120})["'`]/.exec(text);
  if (quoted?.[1]?.trim()) return quoted[1].trim();
  const bare = /((?:\.{1,2}\/)?@?[A-Za-z0-9_][\w@./-]*)/.exec(text);
  const token = bare?.[1]?.replace(/[.,;:!?]+$/, "");
  return token && token.length >= 2 ? token : null;
}

function draftBase(name: string, source: string): Omit<ConstraintRule, "kind"> {
  return {
    id: ulid(),
    name: name.slice(0, 200),
    enabled: false,
    source,
    createdAt: new Date().toISOString(),
  } as Omit<ConstraintRule, "kind">;
}

/**
 * Heuristic distillation for common correction phrasings (zh + en).
 * Returns null when the text does not clearly name a forbiddable thing.
 */
export function heuristicConstraintDraft(
  correctionText: string,
  source: string,
): ConstraintRule | null {
  const text = correctionText.trim();
  if (!text) return null;

  // "src/ui 不能 import ../db" / "src/ui must not import db"
  const importBan =
    /([\w@./-]+)\s*(?:不能|不许|不要|禁止|must not|should not|never|may not)\s*(?:import|依赖|引用|引入|depend on)\s*(.+)/i.exec(
      text,
    );
  if (importBan?.[1] && importBan[2]) {
    const from = importBan[1].replace(/\/+$/, "");
    const to = extractToken(importBan[2]);
    if (to && from.includes("/")) {
      return {
        ...draftBase(`${from} must not import ${to}`, source),
        kind: "forbidden-import",
        from,
        to: escapeRegExp(to),
      } as ConstraintRule;
    }
  }

  // "不要在 src/ui 里用 lodash" / "don't use lodash in src/ui"
  const scopedBan =
    /(?:不要|别|禁止|不许|don't|do not|never)\s*(?:在\s*)?([\w@./-]+)\s*(?:里|中|in)\s*(?:用|使用|use)\s*(.+)/i.exec(
      text,
    ) ?? /(?:don't|do not|never)\s+use\s+(.+?)\s+in\s+([\w@./-]+)/i.exec(text);
  if (scopedBan) {
    const english = /^(?:don't|do not|never)\s+use/i.test(text);
    const scope = english ? scopedBan[2] : scopedBan[1];
    const token = extractToken(english ? (scopedBan[1] ?? "") : (scopedBan[2] ?? ""));
    if (scope && token && scope.includes("/")) {
      return {
        ...draftBase(`Do not use ${token} in ${scope}`, source),
        kind: "forbidden-pattern",
        pattern: escapeRegExp(token),
        paths: [scope.replace(/\/+$/, "")],
      } as ConstraintRule;
    }
  }

  // "不要用 X" / "禁用 X" / "don't use X" / "never use X"
  const ban =
    /(?:不要用|不要使用|别用|别使用|禁用|禁止使用|禁止用|不许用|不准用|don't use|do not use|never use|stop using|avoid using)\s*(.+)/i.exec(
      text,
    );
  if (ban?.[1]) {
    const token = extractToken(ban[1]);
    if (token) {
      const chinese = /[一-鿿]/.test(text);
      return {
        ...draftBase(chinese ? `禁用 ${token}` : `Do not use ${token}`, source),
        kind: "forbidden-pattern",
        pattern: escapeRegExp(token),
      } as ConstraintRule;
    }
  }
  return null;
}

const DRAFT_SYSTEM = `You convert a user's correction to a coding agent into ONE deterministic constraint rule draft for a project. Return JSON only, exactly one of:
{"name":"short rule name","kind":"forbidden-import","from":"project-relative path prefix of importing files","to":"regular expression matched against import specifiers"}
{"name":"short rule name","kind":"forbidden-pattern","pattern":"regular expression that must not appear","paths":["optional project-relative path prefixes"]}
{"name":"short rule name","kind":"command","command":"single-line project-relative shell command","expectExitCode":0}
Rules:
- Only encode what the correction actually says. Never invent a stricter rule.
- Prefer forbidden-import for dependency direction, forbidden-pattern for banned APIs/libraries/identifiers, command only when the correction names a check command.
- Paths must be project-relative (no leading /, no ..). Patterns are regular expressions; escape literal dots.
- If the correction cannot be expressed as one of these deterministic rules, return {"error":"why not"} instead of guessing.`;

/** Parse a model draft object into a validated rule, or throw with reason. */
export function parseModelConstraintDraft(
  value: Record<string, unknown>,
  source: string,
  root: string,
): ConstraintRule {
  if (typeof value.error === "string" && value.error.trim()) {
    throw new Error(value.error.trim());
  }
  const rule = parseConstraintRule({
    ...value,
    id: ulid(),
    enabled: false,
    source,
    createdAt: new Date().toISOString(),
  });
  if (!rule) {
    throw new Error("The model returned a constraint draft that is not a valid rule.");
  }
  const invalid = validateRuleForProject(root, rule);
  if (invalid) throw new Error(`The model returned an invalid constraint draft: ${invalid}`);
  return rule;
}

export interface DraftResult {
  rule: ConstraintRule;
  via: "model" | "heuristic";
}

/**
 * Draft a rule from a correction: model first when a provider is given,
 * heuristic fallback, explicit error when neither works.
 */
export async function draftConstraintRule(input: {
  root: string;
  correctionText: string;
  source: string;
  provider?: ProviderConfig | null;
  onUsage?: (usage: ProviderTokenUsage) => void;
}): Promise<DraftResult> {
  const text = input.correctionText.trim();
  if (!text) throw new Error("Correction text is required to draft a constraint.");
  let modelError: string | null = null;
  if (input.provider) {
    try {
      const json = await completeJson(input.provider, DRAFT_SYSTEM, text.slice(0, 4_000), {
        temperature: 0,
        maxTokens: 1_000,
        json: true,
        phase: "constraint-proposal",
        onUsage: input.onUsage,
      });
      return { rule: parseModelConstraintDraft(json, input.source, input.root), via: "model" };
    } catch (error) {
      modelError = error instanceof Error ? error.message : String(error);
    }
  }
  const heuristic = heuristicConstraintDraft(text, input.source);
  if (heuristic) {
    const invalid = validateRuleForProject(input.root, heuristic);
    if (!invalid) return { rule: heuristic, via: "heuristic" };
    modelError = modelError ?? invalid;
  }
  throw new Error(
    modelError
      ? `Could not draft a constraint rule from that correction: ${modelError}`
      : "Could not draft a constraint rule from that correction. Name the banned thing explicitly, e.g. “不要用 lodash” or “src/ui must not import ../db”.",
  );
}
