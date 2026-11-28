const test = require("node:test");
const assert = require("node:assert/strict");

const {
    readLockfile,
    isLockfileError,
    buildLockfile,
    collectUses,
    verifyLockfileCoverage,
} = require("../out/lockfileService");
const lib = require("@gh-action-lock-ts/gh-action-lock-ts");

const SHA_A = "34e114876b0b11c390a56381ad16ebd13914f8d5";
const SHA_B = "de0fac2e4500dabe0009e67214ff5f5447ce83dd";

/** A stub LockfileApi serving a tiny in-memory world. */
function stubApi(overrides = {}) {
    const tags = overrides.tags || { "actions/checkout": { "v4.3.1": SHA_A } };
    const branches = overrides.branches || {};
    const identities =
        overrides.identities || { "actions/checkout": { ownerId: 44036562, repoId: 197814629 } };
    return {
        async getRepositoryIdentity(repository) {
            return identities[repository.toLowerCase()];
        },
        async resolveTagCommit(repository, tagName) {
            return tags[repository.toLowerCase()]?.[tagName];
        },
        async resolveBranchCommit(repository, branch) {
            return branches[repository.toLowerCase()]?.[branch];
        },
        async findTagForCommit(repository, sha) {
            for (const repo of [repository.toLowerCase()]) {
                for (const [name, commit] of Object.entries(tags[repo] || {})) {
                    if (commit.equalsIgnoreCaseSha?.(sha)) return name;
                    if (commit.toLowerCase() === sha.toLowerCase()) return name;
                }
            }
            return undefined;
        },
        async findBranchForCommit(repository, sha) {
            for (const [name, commit] of Object.entries(branches[repository.toLowerCase()] || {})) {
                if (commit.toLowerCase() === sha.toLowerCase()) return name;
            }
            return undefined;
        },
        async fetchActionYml(repository, ref) {
            return (overrides.manifests || {})[`${repository.toLowerCase()}@${ref.toLowerCase()}`];
        },
        async readLocalActionYml(actionPath) {
            return (
                (overrides.localManifests || {})[actionPath] ??
                "runs:\n  using: node20\n"
            );
        },
    };
}

const WORKFLOW_CI = `name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA_A} # v4.3.1
      - uses: ./local-action
      - uses: docker://alpine:3.19
`;

test("readLockfile parses and isLockfileError discriminates", () => {
    const f = readLockfile(`version: v0.0.3
`);
    assert.equal(f.version, "v0.0.3");
    assert.ok(!isLockfileError(new Error("x")));
    assert.throws(() => readLockfile("version: v0.0.9\n"), (e) => isLockfileError(e));
});

test("collectUses returns raw uses strings in order", () => {
    const uses = collectUses(WORKFLOW_CI);
    // The lockfile sees local and Docker refs too; the updater's @ref-focused
    // parser deliberately does not. Classification belongs to the library.
    assert.deepEqual(uses, [
        `actions/checkout@${SHA_A}`,
        "./local-action",
        "docker://alpine:3.19",
    ]);
});

test("buildLockfile resolves sha-pinned uses through reverse tag lookup", async () => {
    const result = await buildLockfile(
        [{ path: ".github/workflows/ci.yml", content: WORKFLOW_CI }],
        stubApi()
    );
    assert.deepEqual(result.errors, []);

    const dep = `actions/checkout@${SHA_A.toLowerCase()}`;
    // key keeps the sha as written (lowercased); ref records the found tag
    const text = result.text;
    assert.ok(text.includes(`'${dep}':`), text);
    assert.ok(text.includes(`ref: 'v4.3.1'`));
    assert.ok(text.includes(`commit: 'sha1-${SHA_A}'`));
    assert.ok(text.includes("owner_id: 44036562"));
    assert.ok(text.includes("repo_id: 197814629"));
    // workflows list holds the canonical pins of the file (deduped, sorted by writer)
    assert.ok(text.includes("'actions/checkout@" + SHA_A.toLowerCase() + "'"));

    // local actions and docker images contribute nothing
    assert.ok(!text.includes("local-action"));
    assert.ok(!text.includes("alpine"));

    // The generated text must re-parse cleanly and byte-round-trip
    const parsed = readLockfile(text);
    assert.equal(parsed.dependencies.size, 1);
    assert.equal(lib.serialize(parsed), text);
});

test("buildLockfile forward-resolves symbolic tag refs to commits", async () => {
    const content = `name: x
jobs:
  a:
    steps:
      - uses: actions/checkout@v4.3.1
`;
    const result = await buildLockfile([{ path: ".github/workflows/x.yml", content }], stubApi());
    assert.deepEqual(result.errors, []);
    assert.ok(result.text.includes("'actions/checkout@v4.3.1':"));
    assert.ok(result.text.includes(`commit: 'sha1-${SHA_A}'`));
});

test("buildLockfile resolves branch refs and branch-head reverse lookups", async () => {
    const api = stubApi({
        branches: { "some/action": { main: SHA_B } },
        identities: { "some/action": { ownerId: 1, repoId: 2 } },
    });
    const content = `jobs:
  a:
    steps:
      - uses: some/action@main
      - uses: some/action@${SHA_B}
`;
    const result = await buildLockfile([{ path: ".github/workflows/b.yml", content }], api);
    assert.deepEqual(result.errors, []);
    // forward branch resolution
    assert.ok(result.text.includes("ref: 'main'"));
    assert.ok(result.text.includes(`commit: 'sha1-${SHA_B}'`));
    // sha-pinned use of the branch-head commit: reverse lookup -> main
    assert.ok(result.text.includes(`'some/action@${SHA_B.toLowerCase()}':`));
});

test("buildLockfile reports unresolvable refs as errors and refuses to write", async () => {
    const content = `jobs:
  a:
    steps:
      - uses: some/action@v9.9.9
`;
    const api = stubApi({
        identities: { "some/action": { ownerId: 8, repoId: 9 } },
    });
    const result = await buildLockfile([{ path: ".github/workflows/c.yml", content }], api);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /v9\.9\.9/);
    assert.equal(result.text, undefined);
});

test("buildLockfile warns for sha pins with no matching tag or branch", async () => {
    const content = `jobs:
  a:
    steps:
      - uses: actions/checkout@${SHA_B}
`;
    const result = await buildLockfile([{ path: ".github/workflows/d.yml", content }], stubApi());
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /records ref .* a commit SHA rather than the tag or branch/);
    // entry records its own sha as ref (own-SHA entry)
    assert.ok(result.text.includes(`ref: '${SHA_B}'`));
});

test("buildLockfile errors on unknown repository identity", async () => {
    const content = `jobs:
  a:
    steps:
      - uses: ghost/repo@v1
`;
    const result = await buildLockfile([{ path: ".github/workflows/e.yml", content }], stubApi());
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /ghost\/repo/);
});

test("buildLockfile onboards workflows with zero repo-action pins", async () => {
    const content = `jobs:
  a:
    steps:
      - uses: ./local
      - uses: docker://alpine:3
`;
    const result = await buildLockfile([{ path: ".github/workflows/f.yml", content }], stubApi());
    assert.deepEqual(result.errors, []);
    assert.ok(result.text.includes("'.github/workflows/f.yml': []"));
});

test("verifyLockfileCoverage flags uncovered uses offline", async () => {
    const lock = `# This file is machine-generated by \`gh actions-lock\`.
# Do not edit by hand; run \`gh actions-lock\` to update.
# Docs: https://gh.io/actions-lockfile
version: 'v0.0.3'
workflows:
    '.github/workflows/g.yml':
        - 'actions/checkout@v4.3.1'
dependencies:
    'actions/checkout@v4.3.1':
        ref: 'v4.3.1'
        commit: 'sha1-${SHA_A}'
        owner_id: 44036562
        repo_id: 197814629
`;
    const sources = [
        { path: ".github/workflows/g.yml", content: `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4.3.1\n      - uses: other/action@v2\n` },
    ];
    const result = await verifyLockfileCoverage(lock, sources);
    assert.equal(result.ok, false);
    const kinds = result.coverage.map((f) => f.kind);
    assert.ok(result.coverage.some((f) => f.kind === "not-pinned" || f.kind === "ref-changed"), JSON.stringify(result.coverage));
});

// ── Depth cap: explicit MaxDepthExceededError, configurable via lockfileMaxDepth ──

const deepShas = Array.from({ length: 6 }, (_, i) => String(i + 1).repeat(40));

function deepChainWorld(depth = 3, bottomless = false) {
    const repositories = {};  // stub key: identities
    const tags = {};
    const manifests = {};
    const chain = [];
    for (let i = 1; i <= depth; i++) {
        repositories[`o/a${i}`] = { ownerId: 100, repoId: 1000 + i };
        tags[`o/a${i}`] = { main: deepShas[i - 1] };
        chain.push(`o/a${i}@main`);
        const target = i < depth ? `o/a${i + 1}@main` : bottomless ? `o/a${depth + 1}@main` : undefined;
        manifests[`o/a${i}@${deepShas[i - 1].toLowerCase()}`] = target
            ? ["runs:", "  using: composite", "  steps:", `    - uses: ${target}`, ""].join("\n")
            : "name: leaf\n";
    }
    return { identities: repositories, tags, manifests, chain };
}

test("buildLockfile depth cap: explicit typed error, not a silent partial write", async () => {
    const world = deepChainWorld(3, true);
    const api = stubApi(world);
    const wf = `jobs:\n  b:\n    steps:\n      - uses: ${world.chain[0]}\n`;
    await assert.rejects(
        buildLockfile([{ path: ".github/workflows/ci.yml", content: wf + "" }], api, { maxDepth: 2 }),
        (error) => {
            assert.equal(lib.isMaxDepthExceededError(error), true, "typed guard (lib export)");
            assert.equal(error.maxDepth, 2, "cap carried");
            assert.deepEqual(error.frontierPins, ["o/a3@main"], "unexpanded frontier");
            return true;
        }
    );
});

test("buildLockfile depth cap: raising maxDepth is the configured-okay path (no throw)", async () => {
    const world = deepChainWorld(3, true);
    const api = stubApi(world);
    const wf = `jobs:\n  b:\n    steps:\n      - uses: ${world.chain[0]}\n`;
    // With the cap raised, the missing o/a4 surfaces as a plain error
    // FINDING (no throw) and no partial lockfile text is returned.
    const result = await buildLockfile([{ path: ".github/workflows/ci.yml", content: wf }], api, { maxDepth: 10 });
    assert.equal(result.errors.length > 0, true, "unknown a4 is an error finding");
    assert.equal(result.text, undefined, "no partial lockfile escapes");
});

test("buildLockfile depth cap: unset maxDepth uses the library default (10), deep chain drafts", async () => {
    // No options object at all - default 10 applies, 3-level chain resolves.
    const world = deepChainWorld(3, false);
    const api = stubApi(world);
    const wf = `jobs:\n  b:\n    steps:\n      - uses: ${world.chain[0]}\n`;
    const result = await buildLockfile([{ path: ".github/workflows/ci.yml", content: wf }], api);
    assert.equal(result.errors.length, 0, "no errors: chain bottomed out at leaf");
    assert.equal(result.text !== undefined, true, "lockfile returned");
});

// ── Backwards-compatibility gate (github-workflow-updater.lockfilesEnabled) ──

test("isLockfileIntegrationEnabled: on by default, off only on explicit false", () => {
    const { isLockfileIntegrationEnabled } = require("../out/lockfileService");
    // absent setting (fresh installs, pre-feature workspaces): enabled
    assert.equal(isLockfileIntegrationEnabled(() => undefined), true);
    assert.equal(isLockfileIntegrationEnabled(() => true), true);
    assert.equal(isLockfileIntegrationEnabled(() => false), false);
});

test("isLockfileIntegrationEnabled: only the lockfilesEnabled key is consulted", () => {
    const { isLockfileIntegrationEnabled } = require("../out/lockfileService");
    let asked = [];
    isLockfileIntegrationEnabled((key) => {
        asked.push(key);
        return true;
    });
    assert.deepEqual(asked, ["lockfilesEnabled"]);
});

test("isLockfileSyncOnUpdateEnabled: on by default, off only on explicit false", () => {
    const { isLockfileSyncOnUpdateEnabled } = require("../out/lockfileService");
    // absent setting (fresh installs, pre-feature workspaces): enabled
    assert.equal(isLockfileSyncOnUpdateEnabled(() => undefined), true);
    assert.equal(isLockfileSyncOnUpdateEnabled(() => true), true);
    assert.equal(isLockfileSyncOnUpdateEnabled(() => false), false);
});

test("isLockfileSyncOnUpdateEnabled: only the updateLockfileWithWorkflows key is consulted", () => {
    const { isLockfileSyncOnUpdateEnabled } = require("../out/lockfileService");
    const asked = [];
    isLockfileSyncOnUpdateEnabled((key) => {
        asked.push(key);
        return true;
    });
    assert.deepEqual(asked, ["updateLockfileWithWorkflows"]);
});

test("annotateLockfileWarning: own-SHA warnings gain the re-pin guidance", () => {
    const { annotateLockfileWarning } = require("../out/lockfileService");
    const original =
        "lock entry for azure/artifact-signing-action@208f8af4bf26cf2af8597424e3cb5582801523ba records ref 208f8af4bf26, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin (pin `uses:` at the tag or branch this commit came from (find it in the upstream repository), then rerun)";
    const annotated = annotateLockfileWarning(original);
    assert.ok(annotated.startsWith(original));
    assert.match(annotated, /Update GitHub Workflow Actions re-pins at the current ref/);
});

test("annotateLockfileWarning: unrelated warnings pass through unchanged", () => {
    const { annotateLockfileWarning } = require("../out/lockfileService");
    const unrelated =
        "maxconcinnity/gh-actions-lock: could not reach api.github.com while resolving actions/upload-artifact@v4";
    assert.equal(annotateLockfileWarning(unrelated), unrelated);
});

test("local composite pins reach each calling workflow and expanded verification", async () => {
    const checkout = `actions/checkout@${SHA_A}`;
    const setupBun = `oven-sh/setup-bun@${SHA_B}`;
    const sources = [
        {
            path: ".github/workflows/ci.yml",
            content: `jobs:\n  build:\n    steps:\n      - uses: ${checkout}\n      - uses: ./.github/actions/setup-deps\n`,
        },
        {
            path: ".github/workflows/other.yml",
            content: `jobs:\n  build:\n    steps:\n      - uses: ${setupBun}\n`,
        },
    ];
    const api = stubApi({
        tags: {
            "actions/checkout": { "v5.0.0": SHA_A },
            "oven-sh/setup-bun": { "v2.2.0": SHA_B },
        },
        identities: {
            "actions/checkout": { ownerId: 1, repoId: 2 },
            "oven-sh/setup-bun": { ownerId: 3, repoId: 4 },
        },
        localManifests: {
            ".github/actions/setup-deps":
                `runs:\n  using: composite\n  steps:\n    - uses: ${setupBun}\n`,
        },
    });

    const generated = await buildLockfile(sources, api);
    assert.deepEqual(generated.errors, [], generated.errors.join("\n"));
    const lockfile = readLockfile(generated.text);
    assert.deepEqual(
        lockfile.workflows.get(".github/workflows/ci.yml"),
        [checkout, setupBun]
    );
    assert.ok(lockfile.dependencies.has(setupBun));

    const verified = await verifyLockfileCoverage(
        generated.text,
        sources,
        api.readLocalActionYml
    );
    assert.equal(verified.ok, true, JSON.stringify(verified.coverage));
});

test("a missing local action manifest blocks an incomplete lockfile", async () => {
    const api = {
        ...stubApi(),
        readLocalActionYml: async () => undefined,
    };
    const result = await buildLockfile(
        [{
            path: ".github/workflows/ci.yml",
            content: "jobs:\n  build:\n    steps:\n      - uses: ./tooling/.github/actions/foo\n",
        }],
        api
    );
    assert.equal(result.text, undefined);
    assert.equal(result.errors.length, 1);
    assert.match(
        result.errors[0],
        /^\.github\/workflows\/ci\.yml: local action/
    );
    assert.match(result.errors[0], /has no action.yml or action.yaml/);
    assert.match(result.errors[0], /actions\/checkout with.path prefix/);
});
