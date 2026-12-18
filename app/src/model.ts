export type Anchor = { path: string; line: number };
type ReviewBlock = { id: string; anchors: Anchor[] };

export type FindingKind = "error" | "risk" | "recommendation" | "clarification";
export type Requirement = ReviewBlock & { status?: "implemented" | "partial" | "missing" | "unknown"; text: string; implementation: string; source_explanations?: string[] };
export type Decision = ReviewBlock & {
  reason_anchors?: Anchor[]; reason_origin?: "documented" | "inferred" | "unknown"; related_requirements?: string[];
  requirement: string; title: string; reason: string; tradeoff: string;
};
export type Step = ReviewBlock & {
  requirement: string; title: string; effect: string; next: { to: string; label: string }[];
};
export type Scenario = ReviewBlock & {
  decisions?: string[];
  requirement: string; title: string; given: string; when: string; then: string; gap: string;
};
export type Block = Requirement | Decision | Step | Scenario;

export type Recheck = {
  note: number;
  status: "fixed" | "open" | "unverified";
  explanation: string;
  anchors: Anchor[];
};

export type AdditionalFinding = { kind?: FindingKind | null; title: string; explanation: string; anchors: Anchor[] };

export type FindingDecision = "accepted" | "rejected";

export type ReviewProvider = string;
export type ReviewProfile = { provider?: ReviewProvider; model: string; effort: string | null; service_tier?: string | null };
export const reviewProviderNames: Partial<Record<ReviewProvider, string>> = { codex: "Codex", "claude-code": "Claude Code" };
export function isReviewProvider(id?: string): id is ReviewProvider {
  return Boolean(id && id.length <= 128 && !/\s/.test(id));
}
export type ReviewModel = {
  model: string; displayName: string; isDefault: boolean; defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  supportedServiceTiers?: { id: string }[];
  serviceTiers?: { id: string }[];
  additionalSpeedTiers?: string[];
};
export type ReviewTurn = {
  message: string; recheck: boolean; clarify?: boolean; verdict: "keep" | "withdraw" | "fixed" | "unknown"; reasoning: string; snapshot: string;
  sources: Revision["sources"];
};
export type Revision = {
  focus?: Record<string, ReviewTurn[]>;
  profile?: ReviewProfile | null;
  decisions?: Record<number, { status: FindingDecision; comment: string }>;
  layers?: Layers;
  id: string;
  tree: string;
  files: string[];
  changes_since_previous?: string[] | null;
  additional_review?: {
    profile?: ReviewProfile | null;
    findings: AdditionalFinding[];
    added: number;
    unverified: number;
  } | null;
  report: {
    summary: string;
    acceptance_limit?: string;
    requirements: Requirement[];
    decisions: Decision[];
    steps: Step[];
    scenarios: Scenario[];
    rechecks?: Recheck[];
  };
  sources: { anchor: Anchor; first_line: number; excerpt: string; verified: boolean }[];
  check: { command: string; local?: boolean; exit_code: number; stdout: string; stderr: string } | null;
  has_working_changes: boolean | null;
};

export type Review = {
  profile?: ReviewProfile | null;
  id: string;
  repository: string;
  worktree: string;
  scope?: string;
  base: string;
  source_head: string | null;
  source_branch: string | null;
  target_branch: string | null;
  mode: WorkspaceMode;
  review_mode?: ReviewMode;
  task: string;
  task_instruction?: string;
  bb_thread_id?: string;
  check_command: string;
  thread: string | null;
  revisions: Revision[];
  feedback: { anchors?: Anchor[]; revision: string; block: string; text: string; finding?: number; source_key?: string; addressed_in: string | null }[];
  error: string | null;
};

export type Feedback = { revision: string } & ({ block: string; text: string } | { finding: number });

export type ReviewActivity = Record<string, {message: string; started: number}>;
export type Desktop = { activity?: ReviewActivity; projects: string[]; last_project: string | null; reviews: Review[] };
export type Branches = { warning?: string; current: string | null; default_target: string | null; refs: string[] };
export type WorkspaceMode = "local" | "commits" | "worktree";
export type ReviewMode = "full" | "immersion";
export type ReviewInput = {
  profile: ReviewProfile | null;
  project: string; task: string; taskIsInstruction: boolean; bbThreadId?: string; sessionPath?: string; checkCommand: string;
  sourceBranch: string | null; targetBranch: string | null; mode: WorkspaceMode;
  reviewMode: ReviewMode;
};

export type OverheadNote = {
  block: string; state: "queued" | "running" | "done" | "failed" | "paused"; queue_paused?: boolean;
  assessment?: { scope: "within" | "outside" | "unclear"; scope_reason: string; cost: "proportionate" | "excessive" | "unclear"; cost_reason: string; next_step: string; duplicate_of?: number } | null;
  verdict: "assessed" | "overhead" | "reasonable" | "uncertain" | null; comment: string | null; thread: string | null;
};

export type QualityCategory = "scope" | "dry" | "yagni" | "kiss" | "smell";
export type QualityFinding = { category: QualityCategory; block: string; observation: string; consequence: string; anchors: Anchor[] };
export type Layers = {
  quality?: {
    findings: QualityFinding[];
    limits: { category: QualityCategory; reason: string }[];
  };
  stage_profiles?: [ReviewProfile | null, ReviewProfile | null, ReviewProfile | null];
  threads: [string, string, string];
  intent: { id: string; title: string; quote: string; criterion: string }[];
  dependencies: { block: string; from: string; relation: string; to: string; anchors: Anchor[] }[];
  risks: { kind?: FindingKind | null; block: string; condition: string; consequence: string; anchors: Anchor[] }[];
  questions: { block: string; text: string }[];
  answers: Record<string, string>;
};
