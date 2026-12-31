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

function eachStep(workflow, callback) {
    for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
        for (const [index, step] of (job.steps || []).entries()) {
            callback({ jobName, job, index, step });
        }
    }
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
        eachStep(workflow, ({ jobName, index, step }) => {
            if (!isRemoteAction(step.uses)) return;
            const ref = step.uses.slice(step.uses.lastIndexOf("@") + 1);
            assert.match(
                ref,
                /^[0-9a-f]{40}$/i,
                `${name} job ${jobName} step ${index + 1} is not pinned: ${step.uses}`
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

test("every npm ci in CI uses --ignore-scripts", () => {
    for (const name of fs.readdirSync(workflowDir)) {
        if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
        const { workflow } = loadWorkflow(name);
        eachStep(workflow, ({ jobName, index, step }) => {
            if (typeof step.run === "string" && /\bnpm ci\b/.test(step.run)) {
                assert.match(
                    step.run,
                    /\bnpm ci\b[^\n]*--ignore-scripts/,
                    `${name} job ${jobName} step ${index + 1} runs npm ci without --ignore-scripts`
                );
            }
        });
    }
});

test("actions.lock covers every remote action used by a workflow", () => {
    for (const name of fs.readdirSync(workflowDir)) {
        if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
        const { workflow } = loadWorkflow(name);
        const workflowPath = `.github/workflows/${name}`;
        const covered = lockfile.workflows[workflowPath] || [];

        eachStep(workflow, ({ step }) => {
            if (!isRemoteAction(step.uses)) return;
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