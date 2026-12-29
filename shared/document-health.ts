/** Item 30 report shapes shared between main and renderer. */
export interface BrokenLink {
  from: string;
  target: string;
  reason: string;
}

export interface TermIssue {
  path: string;
  found: string;
  preferred: string;
  count: number;
  reason: string;
}

export interface OutlineDiff {
  path: string;
  added: string[];
  removed: string[];
  moved: Array<{ title: string; fromLevel: number; toLevel: number }>;
}

export interface DocumentHealthReport {
  documents: Array<{
    path: string;
    title: string;
    sections: number;
    links: number;
    words: number;
  }>;
  brokenLinks: BrokenLink[];
  termIssues: TermIssue[];
  outlineDiffs: OutlineDiff[];
  warnings: string[];
}
