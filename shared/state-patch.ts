import type { AppState } from "./ipc";

/**
 * Domain-granular AppState patches (C batch 8).
 *
 * Every progress tick used to serialize the whole AppState over IPC —
 * snapshot, proposal (with two full snapshots) and all chat messages — to
 * repaint a label. Now the session fingerprints the previous emitted state
 * domain by domain and only sends what changed.
 *
 * Safety rules, deliberately conservative:
 * - Heavy/structural domains (`snapshot`, `proposal`, `messages`) never ride
 *   a patch: if any of them changed, the caller sends the full state event
 *   exactly as before. A renderer that does not understand patches therefore
 *   still receives every structural change; it only misses progress labels.
 * - Invoke results and `getState()` still return the full AppState, so the
 *   old request/response surface is unchanged.
 * - A patch names the emitted-state version it diffs against (`baseVersion`
 *   on the event). A renderer whose last applied state did not come from
 *   that exact emitted version (e.g. it applied an invoke result meanwhile)
 *   must resync with a full `getState()` instead of applying the patch —
 *   an omitted domain means "unchanged since baseVersion", which is only
 *   true for a renderer actually holding that base.
 * - Fingerprints are captured at emit time, never derived later from a
 *   retained state object: the session mutates `messages` in place (push),
 *   so diffing against a retained reference would compare the array with
 *   itself and miss the new message.
 */

export type AppStateDomain = keyof AppState;

/** Partial AppState carrying only the domains that changed. */
export type AppStatePatch = Partial<AppState>;

/** Domains whose change forces a full state event instead of a patch. */
export const HEAVY_STATE_DOMAINS: ReadonlySet<AppStateDomain> = new Set([
  "snapshot",
  "proposal",
  "messages",
]);

export const APP_STATE_DOMAINS: readonly AppStateDomain[] = [
  "project",
  "snapshot",
  "proposal",
  "messages",
  "settings",
  "recentProjects",
  "scan",
  "lsp",
  "tools",
  "wal",
  "metrics",
  "context",
  "agent",
  "fold",
  "chatTruncatedCount",
  "constraints",
  "rag",
];

export type AppStateFingerprints = Record<AppStateDomain, string>;

/**
 * Snapshot fingerprints cached by object identity: counting keys of a large
 * snapshot on every progress tick would eat the saving. The session replaces
 * the snapshot object on every fold and never mutates it in place, so
 * identity is a sound cache key.
 */
const snapshotFingerprints = new WeakMap<object, string>();

function domainFingerprint(domain: AppStateDomain, state: AppState): string {
  switch (domain) {
    case "snapshot": {
      if (!state.snapshot) return "null";
      const cached = snapshotFingerprints.get(state.snapshot);
      if (cached) return cached;
      const s = state.snapshot;
      const fingerprint = [
        s.lastRecordId ?? "",
        s.recordCount,
        Object.keys(s.nodes).length,
        Object.keys(s.edges).length,
        Object.keys(s.versions).length,
        Object.keys(s.intents).length,
      ].join(":");
      snapshotFingerprints.set(state.snapshot, fingerprint);
      return fingerprint;
    }
    case "messages": {
      const messages = state.messages;
      const first = messages[0]?.id ?? "";
      const last = messages[messages.length - 1];
      return `${messages.length}:${first}:${last?.id ?? ""}:${last?.content.length ?? 0}`;
    }
    case "proposal": {
      // The proposal view object is rebuilt on every getState(); fingerprint
      // the fields that can move while the proposal itself stays the same.
      if (!state.proposal) return "null";
      const p = state.proposal;
      return [
        p.id,
        p.status,
        p.baseHash,
        p.targetHash,
        p.diffHash,
        p.staleReason ?? "",
        (p.driftedPaths ?? []).join(","),
        p.warnings.length,
        p.authorizedPaths.length,
      ].join(":");
    }
    default:
      return JSON.stringify(state[domain]) ?? "undefined";
  }
}

/** Fingerprint every domain of a state about to be emitted. */
export function fingerprintAppState(state: AppState): AppStateFingerprints {
  const fingerprints = {} as AppStateFingerprints;
  for (const domain of APP_STATE_DOMAINS) {
    fingerprints[domain] = domainFingerprint(domain, state);
  }
  return fingerprints;
}

export interface StateDiff {
  patch: AppStatePatch;
  domains: AppStateDomain[];
  /** True when a heavy domain changed: caller must send the full state. */
  heavy: boolean;
  /** Fingerprints of `next`, to retain as the next diff base. */
  fingerprints: AppStateFingerprints;
}

/** Diff `next` against the fingerprints captured at the previous emit. */
export function diffAppState(previous: AppStateFingerprints | null, next: AppState): StateDiff {
  const fingerprints = fingerprintAppState(next);
  const patch: AppStatePatch = {};
  const domains: AppStateDomain[] = [];
  let heavy = previous === null;
  for (const domain of APP_STATE_DOMAINS) {
    if (previous && previous[domain] === fingerprints[domain]) continue;
    domains.push(domain);
    if (HEAVY_STATE_DOMAINS.has(domain)) heavy = true;
    (patch as Record<string, unknown>)[domain] = next[domain];
  }
  return { patch, domains, heavy, fingerprints };
}

/** Apply a domain patch onto the renderer's current state (new object). */
export function applyAppStatePatch(current: AppState, patch: AppStatePatch): AppState {
  return { ...current, ...patch };
}
