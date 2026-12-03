/**
 * Lockfile support: bridges the extension to the `gh-action-lock-ts` library
 * (compatible with the `.github/workflows/actions.lock` format produced by
 * GitHub's `gh actions-lock` CLI).
 *
 * This module is deliberately vscode-free so it can be unit-tested under
 * plain `node:test` like the rest of the extension's non-UI modules.
 *
 * Capabilities:
 * - read/parse + validate an existing lockfile (offline)
 * - generate or refresh the lockfile for a set of workflow files, resolving
 *   every `uses:` ref against GitHub and recording commit + IDs
 * - offline coverage verification (every repo action has a lockfile pin)
 * - online pin verification (recorded commits still match their refs)
 */

import {
    parse,
    serialize,
    verifyLocalCoverageWithLocalActions,
    verifyPins,
    FetchGitHubClient,
    resolveLockfile,
    isFullSha,
    LockfileParseError,
    type Action,
    type ParsedLockfile,
    type VerifyLocalFinding,
    type VerifyPinsFinding,
    type LockfileResolver,
    type LocalActionYmlReader,
    type ResolveLockfileFinding,
} from "@gh-action-lock-ts/gh-action-lock-ts";

import { WorkflowParser } from "./workflowParser";

/** One workflow file: repo-relative path + contents. */
export interface WorkflowSource {
    path: string; // repo-relative, e.g. ".github/workflows/ci.yml"
    content: string;
}

/** The GitHub API surface lockfile generation needs (subset of GitHubApiService). */
export interface LockfileApi {
    getRepositoryIdentity(repository: string): Promise<{ ownerId: number; repoId: number } | undefined>;
    resolveTagCommit(repository: string, tagName: string): Promise<string | undefined>;
    resolveBranchCommit(repository: string, branch: string): Promise<string | undefined>;
    findTagForCommit(repository: string, sha: string): Promise<string | undefined>;
    findBranchForCommit(repository: string, sha: string): Promise<string | undefined>;
    /** Optional: manifests for composite transitive resolution (M2). */
    fetchActionYml?(repository: string, ref: string): Promise<string | undefined>;
    /** Workspace-local action manifests, required to cover ./ composite calls. */
    readLocalActionYml?: LocalActionYmlReader;
}

export interface LockfileGenerationResult {
    /** Full serialized lockfile text (deterministic, machine-generated form). */
    text: string;
    /** Non-fatal notes for the information message. */
    warnings: string[];
    /** Fatal problems; when non-empty, `text` is undefined. */
    errors: string[];
}

/** Parse lockfile text; throws LockfileParseError (has `.code`, `.line`, `.column`). */
export function readLockfile(contents: string): ParsedLockfile {
    return parse(contents);
}

export function isLockfileError(error: unknown): error is LockfileParseError {
    return error instanceof LockfileParseError;
}

/**
 * All raw `uses:` strings of a workflow file's content in source order
 * (including local/docker/expressions — classification happens downstream).
 */
export function collectUses(content: string): string[] {
    return WorkflowParser.collectUses(content);
}

interface ResolvedPin {
    key: string; // canonical pin key
    action: Action;
}

/**
 * Generate (or fully regenerate) a lockfile for the given workflow files via
 * the library's M2 resolver: composite-action transitive dependencies are
 * followed (action.yml fetched at each pinned COMMIT, depth-capped with a
 * max-depth-exceeded warning, cycles broken with findings), per-entry `uses:`
 * edges encode the DAG. Workflow lists contain their direct pins plus every
 * remote action reached through local ./ composites (a runner requirement).
 * Reusable workflow calls are pinned at
 * OWNER/REPO@REF — a deliberate divergence from upstream #179, documented
 * in the library, so generated files pass verifyLocalCoverage.
 */
export interface LockfileResolutionOptions {
    /**
     * Composite-action recursion cap passed straight to resolveLockfile's
     * opts.maxDepth. A trip throws the library's typed MaxDepthExceededError
     * (explicit failure - no partial lockfile is written); the command layer
     * maps it to a message that names this setting so users can configure a
     * legitimately deeper chain as okay.
     */
    maxDepth?: number;
}

/**
 * Extension-side warning enrichment: the engine's own-SHA remediation text
 * predates the integrated update loop. When an update command exists that
 * can re-pin at the current ref (and updateLockfileWithWorkflows then keeps
 * the lock in sync automatically), point the user at it instead of manual
 * archaeology in the upstream repository.
 */
export function annotateLockfileWarning(message: string): string {
    if (/records ref [0-9a-f]+, a commit SHA rather than/.test(message)) {
        return (
            message +
            " - usually the tag moved on; Update GitHub Workflow Actions re-pins at the current ref and refreshes the lock automatically"
        );
    }
    return message;
}

export async function buildLockfile(
    sources: readonly WorkflowSource[],
    api: LockfileApi,
    options: LockfileResolutionOptions = {},
): Promise<LockfileGenerationResult> {
    const result = await resolveLockfile(
        sources.map((source) => ({ path: source.path, uses: collectUses(source.content) })),
        toResolver(api),
        { maxDepth: options.maxDepth },
    );

    const errors = result.findings
        .filter((finding) => finding.severity === "error")
        .map(formatResolveFinding);
    const warnings = result.findings
        .filter((finding) => finding.severity !== "error")
        .map(formatResolveFinding)
        .map(annotateLockfileWarning);

    // Unresolved pins must never be dropped silently: refuse to write when
    // any error-grade finding exists (verify-local would flag the hole).
    if (errors.length > 0 || !result.ok) {
        return { text: undefined!, warnings, errors };
    }
    return { text: result.text, warnings, errors };
}

function formatResolveFinding(finding: ResolveLockfileFinding): string {
    const workflow = finding.workflowPath ? `${finding.workflowPath}: ` : "";
    const pin = finding.pinKey ? `${finding.pinKey}: ` : "";
    const remediation = finding.remediation ? ` (${finding.remediation})` : "";
    return `${workflow}${pin}${finding.message}${remediation}`;
}

/** Adapt the extension's GitHubApiService surface to the library's resolver. */
function toResolver(api: LockfileApi): LockfileResolver {
    return {
        resolveRef: async (owner, repo, ref) => {
            const nwo = `${owner}/${repo}`.toLowerCase();
            const tag = await api.resolveTagCommit(nwo, ref);
            if (tag !== undefined) return { commit: tag.toLowerCase(), kind: "tag" as const };
            const branch = await api.resolveBranchCommit(nwo, ref);
            if (branch !== undefined) return { commit: branch.toLowerCase(), kind: "branch" as const };
            if (isFullSha(ref)) return { commit: ref.toLowerCase(), kind: "sha" as const };
            return undefined;
        },
        repoIdentity: async (owner, repo) => {
            const identity = await api.getRepositoryIdentity(`${owner}/${repo}`.toLowerCase());
            if (identity === undefined) return undefined;
            return { ownerId: identity.ownerId, repoId: identity.repoId };
        },
        fetchActionYml: async (owner, repo, ref) => (
            api.fetchActionYml ? api.fetchActionYml(`${owner}/${repo}`.toLowerCase(), ref) : undefined
        ),
        readLocalActionYml: api.readLocalActionYml === undefined
            ? undefined
            : (actionPath, workflowPath) => api.readLocalActionYml!(actionPath, workflowPath),
        findTagForCommit: async (owner, repo, sha) =>
            api.findTagForCommit(`${owner}/${repo}`.toLowerCase(), sha),
        findBranchForCommit: async (owner, repo, sha) =>
            api.findBranchForCommit(`${owner}/${repo}`.toLowerCase(), sha),
    };
}

/**
 * Production composition of the LockfileApi front (LockfileApi shape the
 *extension's tests and service code use):
 * resolveRef / identity / action.yml ride the library's FetchGitHubClient so
 * 403/5xx/transport failures THROW (typed GitHubClientError -> the resolver
 * reports them as retryable network findings instead of "repository
 * missing"); reverse lookups keep using the legacy GitHubApiService (paged
 * tags, branches-where-head), whose failures degrade safely to the
 * no-symbolic-ref warning.
 */
export interface LockfileClientLike {
    resolveRef(owner: string, repo: string, ref: string): Promise<{ commit: string; kind: "tag" | "branch" | "sha" } | undefined>;
    repoIdentity(owner: string, repo: string): Promise<{ ownerId: number; repoId: number } | undefined>;
    fetchActionYml(owner: string, repo: string, ref: string): Promise<string | undefined>;
}

export function lockfileApiFromClient(
    client: LockfileClientLike,
    legacy: Pick<LockfileApi, "findTagForCommit" | "findBranchForCommit">,
): LockfileApi {
    const parts = (repository: string): [string, string] => {
        const slash = repository.indexOf("/");
        return slash > 0 ? [repository.slice(0, slash), repository.slice(slash + 1)] : [repository, ""];
    };
    return {
        async getRepositoryIdentity(repository) {
            const [owner, repo] = parts(repository);
            const identity = await client.repoIdentity(owner, repo);
            if (identity === undefined) return undefined;
            return { ownerId: identity.ownerId, repoId: identity.repoId };
        },
        async resolveTagCommit(repository, tagName) {
            const [owner, repo] = parts(repository);
            const resolved = await client.resolveRef(owner, repo, tagName);
            if (resolved === undefined) return undefined;
            return resolved.kind === "tag" && resolved.commit !== "" ? resolved.commit : undefined;
        },
        async resolveBranchCommit(repository, branch) {
            const [owner, repo] = parts(repository);
            const resolved = await client.resolveRef(owner, repo, branch);
            if (resolved === undefined) return undefined;
            return resolved.kind === "branch" && resolved.commit !== "" ? resolved.commit : undefined;
        },
        async fetchActionYml(repository, ref) {
            const [owner, repo] = parts(repository);
            // undefined stays undefined: a missing action.yml is a leaf
            // action per discovery.go, never an error.
            return client.fetchActionYml(owner, repo, ref);
        },
        findTagForCommit: legacy.findTagForCommit.bind(legacy),
        findBranchForCommit: legacy.findBranchForCommit.bind(legacy),
    };
}

/**
 * Merge regeneration into an existing lockfile: entries the current
 * workflows no longer reference are dropped, existing pins for still-referenced
 * actions are refreshed (identity + commit may have moved), and new pins are
 * added. Returns the merged serialized text.
 */
export async function updateLockfile(
    existing: ParsedLockfile,
    sources: readonly WorkflowSource[],
    api: LockfileApi,
    options: LockfileResolutionOptions = {},
): Promise<LockfileGenerationResult> {
    const generated = await buildLockfile(sources, api, options);
    if (generated.errors.length > 0) {
        return generated;
    }
    // Full regeneration is the correct merge here: the lockfile is a pure
    // function of workflow contents; entries with no referencing workflow are
    // pruned (the CLI also garbage-collects unreachable pins).
    return generated;
}

// ── Verification ───────────────────────────────────────────────────────────

export interface LockfileVerifyResult {
    /** Coverage findings (offline) — always computed. */
    coverage: readonly VerifyLocalFinding[];
    /** Online pin findings — empty until verifyOnline() resolves. */
    pins: readonly VerifyPinsFinding[];
    /** True when nothing actionable was found. */
    ok: boolean;
}

/**
 * Backwards-compatibility gate for the lockfile commands: consults the
 * `lockfilesEnabled` setting. Absent (fresh installs) or true → enabled;
 * explicitly false → disabled (the extension behaves exactly as before
 * this feature). Pure: takes a settings getter so it is unit-testable
 * outside vscode.
 */
export function isLockfileIntegrationEnabled(
    getSetting: (key: string) => unknown,
): boolean {
    return getSetting("lockfilesEnabled") !== false;
}

export function isLockfileSyncOnUpdateEnabled(
    getSetting: (key: string) => unknown,
): boolean {
    return getSetting("updateLockfileWithWorkflows") !== false;
}

/**
 * Offline verification (no network, no auth): every repository action
 * referenced by the workflows must be covered by a lockfile pin entry,
 * `gh actions-lock --verify-local` style. Passing the lockfile TEXT (not a
 * parsed file) lets the command surface positioned parse errors.
 */
export async function verifyLockfileCoverage(
    lockfileText: string,
    sources: readonly WorkflowSource[],
    readLocalActionYml?: LocalActionYmlReader,
): Promise<LockfileVerifyResult> {
    const lockfile = parse(lockfileText);
    const coverage = await verifyLocalCoverageWithLocalActions(
        lockfile,
        sources.map((source) => ({ path: source.path, uses: collectUses(source.content) })),
        { readLocalActionYml },
    );
    const findings = coverage.findings;
    return {
        coverage: findings,
        pins: [],
        ok: findings.every((finding) => finding.severity !== "error"),
    };
}

/**
 * Online verification: the recorded commit digest for every pin must match
 * what its ref currently points at on GitHub, and owner/repo IDs must not
 * have moved (transfer detection). Uses the extension's configured token.
 */
export async function verifyLockfilePins(
    lockfileText: string,
    githubToken: string,
): Promise<LockfileVerifyResult> {
    const lockfile = parse(lockfileText);
    const client = new FetchGitHubClient({ token: githubToken || undefined });
    const result = await verifyPins(lockfile, client);
    const findings = result.findings;
    return {
        coverage: [],
        pins: findings,
        ok: findings.every((finding) => finding.severity !== "error"),
    };
}
