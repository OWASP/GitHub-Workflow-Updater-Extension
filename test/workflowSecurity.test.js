const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yaml");

const workflowDir = path.join(__dirname, "..", ".github", "workflows");
const lockfile = YAML.parse(fs.readFileSync(path.join(workflowDir, "actions.lock"), "utf8"));

function loadWorkflow(name) {
    const content = fs.readFileSync(path.join(workflowDir, name), "utf8");
    return { content, workflow: YAML.parse(content) };
}

function eachJob(workflow, callback) {
    for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
        callback({ jobName, job });
    }
}

function eachStep(workflow, callback) {
    eachJob(workflow, ({ jobName, job }) => {
        for (const [index, step] of (job.steps || []).entries()) {
            callback({ jobName, job, index, step });
        }
    });
}

// Job-level reusable workflow calls are remote references too, even though
// they have no steps of their own.
function eachRemoteReference(workflow, callback) {
    eachJob(workflow, ({ jobName, job }) => {
        if (isRemoteAction(job.uses)) {
            callback({ jobName, index: -1, step: { uses: job.uses } });
        }
    });
    eachStep(workflow, ({ jobName, index, step }) => {
        if (isRemoteAction(step.uses)) {
            callback({ jobName, index, step });
        }
    });
}

function isRemoteAction(uses) {
    return (
        typeof uses === "string" &&
        !uses.startsWith(".") &&
        !uses.startsWith("docker://") &&
        !uses.includes("${{")
    );
}

test("all remote workflow actions are pinned to full commit SHAs", () => {
    for (const name of fs.readdirSync(workflowDir)) {
        if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
        const { workflow } = loadWorkflow(name);
        eachRemoteReference(workflow, ({ jobName, index, step }) => {
            const ref = step.uses.slice(step.uses.lastIndexOf("@") + 1);
            const location =
                index < 0 ? `job ${jobName}` : `job ${jobName} step ${index + 1}`;
            assert.match(
                ref,
                /^[0-9a-f]{40}$/i,
                `${name} ${location} is not pinned: ${step.uses}`
            );
        });
    }
});

test("PR CI stays unprivileged and does not execute dependency install scripts", () => {
    const { workflow, content } = loadWorkflow("test-prs.yml");

    assert.deepEqual(Object.keys(workflow.on), ["pull_request"]);
    assert.deepEqual(workflow.permissions, {});
    assert.doesNotMatch(content, /pull_request_target|workflow_run|secrets\s*\./);

    for (const job of Object.values(workflow.jobs)) {
        assert.deepEqual(job.permissions, { contents: "read" });
        assert.equal(job.environment, undefined);
    }
});

test("release OIDC is isolated to the reviewed publish job", () => {
    const { workflow } = loadWorkflow("release.ready.yml");

    assert.deepEqual(Object.keys(workflow.on), ["release"]);
    assert.deepEqual(workflow.on.release.types, ["published"]);
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(Object.keys(workflow.jobs).sort(), ["build", "publish"]);

    const build = workflow.jobs.build;
    const publish = workflow.jobs.publish;
    assert.deepEqual(build.permissions, { contents: "read" });
    assert.equal(build.environment, undefined);
    assert.equal(publish.needs, "build");
    assert.equal(publish.environment, "production");
    assert.deepEqual(publish.permissions, { contents: "read", "id-token": "write" });

    for (const [jobName, job] of Object.entries(workflow.jobs)) {
        const verifyIndex = job.steps.findIndex(
            (step) => step.name === "Verify the release commit is on main"
        );
        const installIndex = job.steps.findIndex(
            (step) => step.name === "Install dependencies"
        );
        assert.ok(verifyIndex >= 0, `${jobName} must verify the release commit`);
        assert.ok(
            verifyIndex < installIndex,
            `${jobName} must verify the release commit before installing dependencies`
        );
    }

    const buildCommands = build.steps.map((step) => step.run || "").join("\n");
    assert.doesNotMatch(buildCommands, /ovsx publish|vsce publish/);
    const publishCommands = publish.steps.map((step) => step.run || "").join("\n");
    assert.doesNotMatch(publishCommands, /npm run|npm test|vsce package/);
});

function assertSafeNpmCiCommands(workflowName, jobName, stepIndex, script) {
    // Join shell line continuations, then require each line that invokes
    // `npm ci` to be a simple, auditable command. Reject chaining, quotes,
    // and other shell syntax instead of trying to parse it: a quoted '#'
    // is not a comment and can otherwise hide a second unsafe install.
    const normalized = script.replace(/\\\r?\n/g, " ");
    for (const [lineIndex, line] of normalized.split("\n").entries()) {
        if (!/\bnpm\s+ci\b/.test(line)) continue;
        assert.match(
            line.trim(),
            /^npm ci --ignore-scripts(?:\s+#.*)?$/,
            `${workflowName} job ${jobName} step ${stepIndex + 1} line ${lineIndex + 1} must be a simple 'npm ci --ignore-scripts' command`
        );
    }
}

test("every npm ci in CI uses --ignore-scripts", () => {
    for (const name of fs.readdirSync(workflowDir)) {
        if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
        const { workflow } = loadWorkflow(name);
        eachStep(workflow, ({ jobName, index, step }) => {
            if (typeof step.run === "string") {
                assertSafeNpmCiCommands(name, jobName, index, step.run);
            }
        });
    }
});

test("the npm ci security check rejects chained installs and quoted hashes", () => {
    const location = ["fixture.yml", "ci", 0];
    assert.doesNotThrow(() =>
        assertSafeNpmCiCommands(...location, "npm ci --ignore-scripts")
    );
    assert.doesNotThrow(() =>
        assertSafeNpmCiCommands(...location, "npm ci --ignore-scripts # reviewed")
    );

    for (const unsafe of [
        "npm ci",
        "npm ci --ignore-scripts\nnpm ci",
        "npm ci --ignore-scripts && npm ci",
        "npm ci # --ignore-scripts",
        'npm ci --ignore-scripts "#" && npm ci',
        'npm ci "#" --ignore-scripts',
    ]) {
        assert.throws(() => assertSafeNpmCiCommands(...location, unsafe), undefined, unsafe);
    }
});

test("actions.lock covers every remote action used by a workflow", () => {
    for (const name of fs.readdirSync(workflowDir)) {
        if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
        const { workflow } = loadWorkflow(name);
        const workflowPath = `.github/workflows/${name}`;
        const covered = lockfile.workflows[workflowPath] || [];

        eachRemoteReference(workflow, ({ step }) => {
            assert.ok(
                covered.includes(step.uses),
                `${workflowPath} is missing a lockfile entry for ${step.uses}`
            );

            const dependency = lockfile.dependencies[step.uses];
            assert.ok(dependency, `actions.lock is missing dependency metadata for ${step.uses}`);
            const ref = step.uses.slice(step.uses.lastIndexOf("@") + 1);
            assert.equal(dependency.commit, `sha1-${ref}`);
        });
    }
});