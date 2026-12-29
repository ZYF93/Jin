/**
 * Cross-project user profile (41-item C group, item 37).
 *
 * Three user-level (not project-level) stores in one JSON file under the
 * app userData directory:
 * - user constraints: standing ConstraintRules enforced in every project
 *   (project rules win on id collision);
 * - learned preferences: distilled from corrections, but only as PENDING
 *   proposals — a preference shapes prompts only after the user confirms
 *   it, exactly like project constraint proposals;
 * - cross-project index: architecture METADATA per project (node names,
 *   kinds, responsibilities, constraint names). Code is never shared by
 *   default; a project must explicitly opt in (`shareCode`) before even
 *   file paths / symbol names enter the index, and file contents never do.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  parseConstraintRule,
  validateConstraintRule,
  type ConstraintRule,
} from "../../../shared/constraints";
import { ulid } from "../ids/ulid";

export interface LearnedPreference {
  id: string;
  text: string;
  status: "pending" | "confirmed" | "rejected";
  /** Correction texts this was distilled from (evidence, capped). */
  evidence: string[];
  observations: number;
  createdAt: string;
  updatedAt: string;
}

export interface CrossProjectEntry {
  root: string;
  name: string;
  updatedAt: string;
  /** Opt-in: include file paths + symbol names. Default false. */
  shareCode: boolean;
  /** Opt-in: record this project's metadata at all. Default false (M23). */
  optedIn?: boolean;
  nodes: Array<{
    name: string;
    level: string;
    kind: string;
    responsibility: string;
    /** Only present when shareCode is on. */
    file?: string;
    symbol?: string;
  }>;
  constraintNames: string[];
}

export interface UserProfileFile {
  version: 1;
  constraints: ConstraintRule[];
  preferences: LearnedPreference[];
  projects: CrossProjectEntry[];
}

const EMPTY: UserProfileFile = { version: 1, constraints: [], preferences: [], projects: [] };

export function userProfilePath(userDataDir: string): string {
  return join(userDataDir, "user-profile.json");
}

export class UserProfileStore {
  private readonly path: string;
  private cache: UserProfileFile | null = null;
  /** Corrupt file: preserved, mutations refuse rather than overwrite. */
  private corruptError: string | null = null;

  constructor(userDataDir: string) {
    this.path = userProfilePath(userDataDir);
  }

  load(): UserProfileFile {
    if (this.cache) return this.cache;
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch {
      this.cache = structuredClone(EMPTY);
      return this.cache;
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const constraints = (Array.isArray(parsed.constraints) ? parsed.constraints : [])
        .map(parseConstraintRule)
        .filter((rule): rule is ConstraintRule => rule !== null);
      const preferences = (Array.isArray(parsed.preferences) ? parsed.preferences : []).filter(
        (item): item is LearnedPreference =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as LearnedPreference).id === "string" &&
          typeof (item as LearnedPreference).text === "string",
      );
      const projects = (Array.isArray(parsed.projects) ? parsed.projects : [])
        .filter(
          (item): item is CrossProjectEntry =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as CrossProjectEntry).root === "string" &&
            Array.isArray((item as CrossProjectEntry).nodes),
        )
        // Re-validate on load (M23): shareCode=false strips any file/symbol
        // that snuck into the file; malformed node fields are dropped.
        .map((project) => ({
          ...project,
          shareCode: project.shareCode === true,
          // Legacy entries with shareCode on were an explicit opt-in.
          optedIn: project.optedIn === true || project.shareCode === true,
          name: typeof project.name === "string" ? project.name.slice(0, 200) : "",
          constraintNames: (Array.isArray(project.constraintNames) ? project.constraintNames : [])
            .filter((n): n is string => typeof n === "string")
            .slice(0, 100),
          nodes: project.nodes
            .filter(
              (node) =>
                typeof node === "object" &&
                node !== null &&
                typeof node.name === "string" &&
                typeof node.responsibility === "string",
            )
            .slice(0, 2_000)
            .map((node) =>
              project.shareCode === true
                ? node
                : {
                    name: node.name,
                    level: typeof node.level === "string" ? node.level : "",
                    kind: typeof node.kind === "string" ? node.kind : "",
                    responsibility: node.responsibility,
                  },
            ),
        }));
      this.cache = { version: 1, constraints, preferences, projects };
    } catch (error) {
      this.corruptError =
        `user-profile.json is corrupt (${error instanceof Error ? error.message : String(error)}); ` +
        "cross-project constraints/preferences are not applied until it is fixed.";
      this.cache = structuredClone(EMPTY);
    }
    return this.cache;
  }

  error(): string | null {
    this.load();
    return this.corruptError;
  }

  private mutate<T>(fn: (file: UserProfileFile) => T): T {
    const file = this.load();
    if (this.corruptError) throw new Error(this.corruptError);
    const result = fn(file);
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.${ulid()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, "utf8");
      renameSync(temp, this.path);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // best effort
      }
      throw error;
    }
    return result;
  }

  // -- user constraints -----------------------------------------------------

  userConstraints(): ConstraintRule[] {
    return this.load().constraints;
  }

  enabledUserConstraints(): ConstraintRule[] {
    return this.userConstraints().filter((rule) => rule.enabled);
  }

  addUserConstraint(
    rule: ConstraintRule,
    options: { confirmCommand?: boolean } = {},
  ): ConstraintRule {
    const problem = validateConstraintRule(rule);
    if (problem) throw new Error(problem);
    // M23: a user-level command rule executes in EVERY project at
    // acceptance time. Creating one enabled requires explicit confirmation
    // of that blast radius; otherwise it lands disabled for review.
    const stored: ConstraintRule =
      rule.kind === "command" && rule.enabled && options.confirmCommand !== true
        ? { ...rule, enabled: false }
        : rule;
    return this.mutate((file) => {
      file.constraints = file.constraints.filter((item) => item.id !== stored.id);
      file.constraints.push(stored);
      return stored;
    });
  }

  toggleUserConstraint(id: string, enabled: boolean): boolean {
    return this.mutate((file) => {
      const rule = file.constraints.find((item) => item.id === id);
      if (!rule) return false;
      rule.enabled = enabled;
      return true;
    });
  }

  deleteUserConstraint(id: string): boolean {
    return this.mutate((file) => {
      const before = file.constraints.length;
      file.constraints = file.constraints.filter((item) => item.id !== id);
      return file.constraints.length !== before;
    });
  }

  // -- learned preferences ----------------------------------------------------

  preferences(): LearnedPreference[] {
    return this.load().preferences;
  }

  confirmedPreferences(): LearnedPreference[] {
    return this.preferences().filter((item) => item.status === "confirmed");
  }

  /**
   * Distill a correction into a pending preference. Deterministic
   * extraction only (prefer/avoid/use/不要/优先/总是…); a correction with
   * no preference shape learns nothing rather than inventing one.
   * Re-observing the same preference bumps its evidence count.
   */
  learnFromCorrection(correctionText: string): LearnedPreference | null {
    const distilled = distillPreference(correctionText);
    if (!distilled) return null;
    return this.mutate((file) => {
      const existing = file.preferences.find(
        (item) => item.text.toLowerCase() === distilled.toLowerCase() && item.status !== "rejected",
      );
      const now = new Date().toISOString();
      if (existing) {
        existing.observations += 1;
        existing.evidence = [...existing.evidence, correctionText.trim().slice(0, 300)].slice(-5);
        existing.updatedAt = now;
        return existing;
      }
      const preference: LearnedPreference = {
        id: ulid(),
        text: distilled,
        status: "pending",
        evidence: [correctionText.trim().slice(0, 300)],
        observations: 1,
        createdAt: now,
        updatedAt: now,
      };
      file.preferences.push(preference);
      return preference;
    });
  }

  setPreferenceStatus(id: string, status: LearnedPreference["status"]): boolean {
    return this.mutate((file) => {
      const preference = file.preferences.find((item) => item.id === id);
      if (!preference) return false;
      preference.status = status;
      preference.updatedAt = new Date().toISOString();
      return true;
    });
  }

  deletePreference(id: string): boolean {
    return this.mutate((file) => {
      const before = file.preferences.length;
      file.preferences = file.preferences.filter((item) => item.id !== id);
      return file.preferences.length !== before;
    });
  }

  // -- cross-project index ------------------------------------------------------

  projects(): CrossProjectEntry[] {
    return this.load().projects;
  }

  /**
   * Record one project's metadata. When shareCode is off (the default, and
   * sticky per project), file/symbol fields are stripped here even if the
   * caller supplied them — the store is the enforcement point.
   */
  recordProject(
    entry: Omit<CrossProjectEntry, "shareCode" | "updatedAt" | "optedIn">,
  ): CrossProjectEntry | null {
    // M23: no opt-in, no recording. The caller (session scan) must not
    // silently index every project the user opens.
    const existing0 = this.load().projects.find((item) => item.root === entry.root);
    if (!existing0?.optedIn) return null;
    return this.mutate((file) => {
      const existing = file.projects.find((item) => item.root === entry.root);
      const shareCode = existing?.shareCode ?? false;
      const stored: CrossProjectEntry = {
        root: entry.root,
        name: entry.name,
        updatedAt: new Date().toISOString(),
        shareCode,
        optedIn: true,
        constraintNames: entry.constraintNames.slice(0, 100),
        nodes: entry.nodes.slice(0, 2_000).map((node) =>
          shareCode
            ? node
            : {
                name: node.name,
                level: node.level,
                kind: node.kind,
                responsibility: node.responsibility,
              },
        ),
      };
      file.projects = file.projects.filter((item) => item.root !== entry.root);
      file.projects.push(stored);
      return stored;
    });
  }

  /**
   * Explicit opt-in/out for recording a project's metadata. Opting in
   * creates the (empty) entry recordProject then fills; opting out purges
   * the entry entirely.
   */
  setProjectOptIn(root: string, name: string, optedIn: boolean): boolean {
    return this.mutate((file) => {
      const existing = file.projects.find((item) => item.root === root);
      if (!optedIn) {
        file.projects = file.projects.filter((item) => item.root !== root);
        return Boolean(existing);
      }
      if (existing) {
        existing.optedIn = true;
      } else {
        file.projects.push({
          root,
          name,
          updatedAt: new Date().toISOString(),
          shareCode: false,
          optedIn: true,
          nodes: [],
          constraintNames: [],
        });
      }
      return true;
    });
  }

  setShareCode(root: string, shareCode: boolean): boolean {
    return this.mutate((file) => {
      let entry = file.projects.find((item) => item.root === root);
      if (!entry) {
        if (!shareCode) return false;
        // Toggling share on for an unrecorded project is the opt-in act:
        // create the entry so the next scan records metadata (M23).
        entry = {
          root,
          name: root.split(/[\\/]/).filter(Boolean).pop() ?? root,
          updatedAt: new Date().toISOString(),
          shareCode: false,
          optedIn: true,
          nodes: [],
          constraintNames: [],
        };
        file.projects.push(entry);
      }
      entry.shareCode = shareCode;
      if (shareCode) entry.optedIn = true;
      if (!shareCode) {
        // Turning sharing off purges already-indexed paths/symbols.
        entry.nodes = entry.nodes.map((node) => ({
          name: node.name,
          level: node.level,
          kind: node.kind,
          responsibility: node.responsibility,
        }));
      }
      entry.updatedAt = new Date().toISOString();
      return true;
    });
  }

  /** Ranked metadata search across projects; never returns code content. */
  searchCrossProject(
    query: string,
    options: { excludeRoot?: string; limit?: number } = {},
  ): CrossProjectHit[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const hits: CrossProjectHit[] = [];
    for (const project of this.projects()) {
      if (project.optedIn !== true) continue;
      if (options.excludeRoot && project.root === options.excludeRoot) continue;
      for (const node of project.nodes) {
        // Re-check shareCode/opt-in at search time (M23): a hand-edited
        // profile file must not leak paths the user turned off.
        const share = project.shareCode === true && project.optedIn === true;
        const fields: Array<[string, number]> = [
          [node.name, 100],
          [node.responsibility, 40],
          [node.kind, 25],
          ...(share && node.file ? [[node.file, 50] as [string, number]] : []),
          ...(share && node.symbol ? [[node.symbol, 70] as [string, number]] : []),
        ];
        let score = 0;
        for (const [value, weight] of fields) {
          if (value.toLowerCase().includes(needle)) score = Math.max(score, weight);
        }
        if (score > 0) {
          hits.push({
            projectRoot: project.root,
            projectName: project.name,
            nodeName: node.name,
            level: node.level,
            kind: node.kind,
            responsibility: node.responsibility,
            ...(share && node.file ? { file: node.file } : {}),
            score,
          });
        }
      }
      for (const name of project.constraintNames) {
        if (name.toLowerCase().includes(needle)) {
          hits.push({
            projectRoot: project.root,
            projectName: project.name,
            nodeName: name,
            level: "constraint",
            kind: "constraint",
            responsibility: "Standing constraint in this project.",
            score: 60,
          });
        }
      }
    }
    return hits
      .sort((a, b) => b.score - a.score || a.nodeName.localeCompare(b.nodeName))
      .slice(0, Math.max(1, Math.min(100, options.limit ?? 20)));
  }
}

export interface CrossProjectHit {
  projectRoot: string;
  projectName: string;
  nodeName: string;
  level: string;
  kind: string;
  responsibility: string;
  file?: string;
  score: number;
}

const PREFERENCE_PATTERNS: RegExp[] = [
  /\b(?:always|prefer|use|never|avoid|don't use|do not use)\b[^.!?\n]{3,120}/i,
  /(?:总是|优先|不要用|别用|避免|统一用|以后都)[^。！？\n]{2,80}/,
];

/** Extract a preference-shaped clause from a correction, or null. */
export function distillPreference(correctionText: string): string | null {
  const text = correctionText.replace(/\s+/g, " ").trim();
  if (text.length < 6) return null;
  for (const pattern of PREFERENCE_PATTERNS) {
    const match = pattern.exec(text);
    if (match)
      return match[0]
        .trim()
        .replace(/[。.]$/, "")
        .slice(0, 200);
  }
  return null;
}

/** Prompt block for confirmed preferences (empty when none confirmed). */
export function preferencePromptBlock(preferences: readonly LearnedPreference[]): string {
  const confirmed = preferences.filter((item) => item.status === "confirmed");
  if (confirmed.length === 0) return "";
  return [
    "USER PREFERENCES (confirmed by the user across projects):",
    ...confirmed.map((item) => `- ${item.text}`),
  ].join("\n");
}
