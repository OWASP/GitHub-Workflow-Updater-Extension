const test = require("node:test");
const assert = require("node:assert/strict");

const { GitIgnoreMatcher } = require("../out/gitignore.js");

function matcher(files) {
  return new GitIgnoreMatcher(files);
}

test("gitignore rules exclude dependency trees without name-specific patterns", () => {
  const rules = matcher([{ directory: "", content: ".venv/\nbuild/\n" }]);

  assert.equal(rules.ignores(".venv/lib/python/site-packages/pkg/.github/workflows/ci.yml"), true);
  assert.equal(rules.ignores("build/package/workflow.yaml"), true);
  assert.equal(rules.ignores(".github/workflows/ci.yml"), false);
  assert.equal(rules.ignores("src/venv-example/workflow.yml"), false);
});

test("nested gitignore rules apply only below their own directories", () => {
  const rules = matcher([
    { directory: "", content: "root-only.yml\n" },
    { directory: "packages/app", content: "generated/\n*.local.yaml\n" },
  ]);

  assert.equal(rules.ignores("packages/app/generated/workflow.yml"), true);
  assert.equal(rules.ignores("packages/app/deploy.local.yaml"), true);
  assert.equal(rules.ignores("packages/other/generated/workflow.yml"), false);
  assert.equal(rules.ignores("packages/other/deploy.local.yaml"), false);
  assert.equal(rules.ignores("root-only.yml"), true);
});

test("deeper negations override shallower file rules", () => {
  const rules = matcher([
    { directory: "", content: "workflows/*.yml\n" },
    { directory: "workflows", content: "!keep.yml\n" },
  ]);

  assert.equal(rules.ignores("workflows/drop.yml"), true);
  assert.equal(rules.ignores("workflows/keep.yml"), false);
});

test("negations in the same file can re-include a file", () => {
  const rules = matcher([
    { directory: "", content: "generated/*\n!generated/keep.yml\n" },
  ]);

  assert.equal(rules.ignores("generated/drop.yml"), true);
  assert.equal(rules.ignores("generated/keep.yml"), false);
});

test("a negation in an ignored directory cannot re-include its files", () => {
  const rules = matcher([
    { directory: "", content: "vendor/\n" },
    { directory: "vendor", content: "!ci.yml\n" },
  ]);

  assert.equal(rules.ignores("vendor/ci.yml"), true);
});

test("a reachable nested gitignore can unignore a child directory", () => {
  const rules = matcher([
    { directory: "", content: "private/generated/\n" },
    { directory: "private", content: "!generated/\n" },
    { directory: "private/generated", content: "!ci.yml\n" },
  ]);

  assert.equal(rules.ignores("private/generated/ci.yml"), false);
});

test("unignoring a directory also exposes descendants without direct file rules", () => {
  const rules = matcher([
    { directory: "", content: "nested/*\n" },
    { directory: "nested", content: "!sub/\n" },
  ]);

  assert.equal(rules.ignores("nested/sub/ci.yml"), false);
});

test("a direct descendant rule still applies after a directory negation", () => {
  const rules = matcher([
    { directory: "", content: "nested/**\n" },
    { directory: "nested", content: "!sub/\n" },
  ]);

  assert.equal(rules.ignores("nested/sub/ci.yml"), true);
});

test("parent neutralization stays anchored to the tested ancestor", () => {
  const rules = matcher([{ directory: "", content: "/a/a/\n" }]);

  assert.equal(rules.ignores("a/a/ci.yml"), true);
  assert.equal(rules.ignores("x/a/a/ci.yml"), false);
});

test("a negation cannot re-include a file under an ignored parent directory", () => {
  const rules = matcher([
    { directory: "", content: "generated/**\n!generated/generated/ci.yml\n" },
  ]);

  assert.equal(rules.ignores("generated/generated/ci.yml"), true);
});
