# AGENTS.md — GitHub Workflow Updater Extension

## Commit and pull-request policy — AI attribution (mandatory)

Every commit produced with AI assistance MUST end with trailers identifying the
actual **model** and **harness, including its version**, used to produce it:

```text
[normal subject + body]

Model: hf:zai-org/GLM-5.3
Harness: Pi coding agent 1.6.1
```

Use runtime values rather than copying the example: `PI_MODEL` provides the
model when available, and `pi --version` provides the Pi version. When running
under another harness, identify that harness explicitly. If a value cannot be
determined, use `Model: unknown` or `Harness: unknown`; never omit either line.

Every AI-assisted pull request MUST also repeat the exact `Model:` and
`Harness:` lines as the final paragraph of its PR description. This applies to
single-commit PRs too: GitHub's default squash-merge body is built from the PR
description, so including both lines there carries them into the PR merge
commit. Keep the PR description synchronized when amending or replacing the
commit. Do not substitute different values or wrap the trailer lines in code
formatting in the PR description.

## Git history — preserve published commits (mandatory)

Bots MUST NOT force-push (`--force` or `--force-with-lease`) or bypass that
rule by deleting and recreating a remote branch. Once a commit has been pushed,
do not amend, rebase, reset, or otherwise rewrite it to hide intermediate work
or make a PR remain an artificial single commit.

Use focused ordinary commits and non-force pushes so reviewers can inspect what
changed in every commit, including corrections made during development. When
the target branch advances, merge it into the PR branch and resolve conflicts
in a visible merge commit rather than rewriting published history. The PR's
commit history is an intentional review artifact, not something to clean up
with a force-push.
