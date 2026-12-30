const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");
const path = require("path");
const fs = require("fs");

const originalLoad = Module._load;

function createMockVscode(options = {}) {
  const registeredCommands = [];
  const documents = options.documents || new Map();
  const workspaceFolders = options.workspaceFolders || [];
  const replacements = [];
  const openedDocuments = [];
  const findFilesCalls = [];
  const savedDocuments = [];
  const writtenFiles = [];
  const messages = [];
  const shownDocuments = [];
  const progressReports = [];
  const outputLines = [];
  const shownOutputChannels = [];

  let configuration = {
    suppressTokenWarning: false,
    cooldownHours: 0,
  };

  class MockUri {
    constructor(fsPath) {
      this.fsPath = fsPath;
    }
    static file(fsPath) {
      return new MockUri(fsPath);
    }
    static joinPath(base, ...parts) {
      return new MockUri(path.join(base.fsPath, ...parts));
    }
    toString() {
      return this.fsPath;
    }
  }

  class MockRange {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  }

  class MockRelativePattern {
    constructor(base, pattern) {
      this.base = typeof base === "string" ? base : base.fsPath;
      this.pattern = pattern;
    }
  }

  class MockWorkspaceEdit {
    replace(uri, range, content) {
      replacements.push({ uri, range, content });
    }
  }

  function createMockDocument(uri, content) {
    return {
      fileName: uri.fsPath,
      uri,
      getText() {
        return content;
      },
      positionAt(offset) {
        const lines = content.slice(0, offset).split("\n");
        return {
          line: lines.length - 1,
          character: lines[lines.length - 1].length,
        };
      },
      async save() {
        savedDocuments.push({ uri, content });
      },
    };
  }

  const mockVscode = {
    Uri: MockUri,
    Range: MockRange,
    RelativePattern: MockRelativePattern,
    WorkspaceEdit: MockWorkspaceEdit,
    ProgressLocation: { Notification: 1 },
    ConfigurationTarget: { Global: 1 },
    window: {
      activeTextEditor: options.activeTextEditor || null,
      createOutputChannel(name) {
        return {
          appendLine(line) {
            outputLines.push({ name, line });
          },
          show() {
            shownOutputChannels.push(name);
          },
          dispose() {},
        };
      },
      createInputBox() {
        return {
          value: "",
          show: () => {},
          dispose: () => {},
          onDidAccept: () => {},
          onDidHide: () => {},
        };
      },
      showErrorMessage(msg) {
        messages.push({ type: "error", message: msg });
      },
      showWarningMessage(msg, ...items) {
        messages.push({ type: "warning", message: msg, items });
        return Promise.resolve(items[0]);
      },
      showInformationMessage(msg, ...items) {
        messages.push({ type: "info", message: msg, items });
        return Promise.resolve(undefined);
      },
      showTextDocument(doc) {
        shownDocuments.push(doc);
        return Promise.resolve(doc);
      },
      async withProgress(options, task) {
        const progress = {
          report(value) {
            progressReports.push(value);
          },
        };
        const token = { isCancellationRequested: false };
        return await task(progress, token);
      },
    },
    workspace: {
      workspaceFolders,
      getWorkspaceFolder() {
        return workspaceFolders[0] || undefined;
      },
      getConfiguration(section) {
        return {
          get(key, defaultValue) {
            return configuration[key] ?? defaultValue;
          },
          async update(key, value) {
            configuration[key] = value;
          },
        };
      },
      async openTextDocument(input) {
        if (input && typeof input === "object" && input.content !== undefined) {
          const uri = new MockUri("markdown://summary");
          return createMockDocument(uri, input.content);
        }
        const uri = input.fsPath ? input : new MockUri(input);
        openedDocuments.push(uri);
        if (documents.has(uri.fsPath)) {
          return createMockDocument(uri, documents.get(uri.fsPath));
        }
        if (uri.fsPath && fs.existsSync(uri.fsPath)) {
          return createMockDocument(uri, fs.readFileSync(uri.fsPath, "utf8"));
        }
        throw new Error(`Document not found: ${uri.fsPath}`);
      },
      async findFiles(pattern, exclude) {
        findFilesCalls.push({ pattern, exclude });
        if (pattern.pattern === "**/.gitignore") {
          return options.ignoreFilesResult || [];
        }
        return options.findFilesResult || [];
      },
      fs: {
        async readFile(uri) {
          if (documents.has(uri.fsPath)) {
            return Buffer.from(documents.get(uri.fsPath), "utf8");
          }
          throw new Error(`File not found: ${uri.fsPath}`);
        },
        async writeFile(uri, content) {
          const text = Buffer.from(content).toString("utf8");
          writtenFiles.push({ uri, content: text });
          documents.set(uri.fsPath, text);
        },
      },
      async applyEdit() {
        return true;
      },
    },
    commands: {
      registerCommand(commandId, callback) {
        registeredCommands.push({ commandId, callback });
        return { dispose: () => {} };
      },
    },
  };

  return {
    mockVscode,
    registeredCommands,
    replacements,
    openedDocuments,
    findFilesCalls,
    savedDocuments,
    writtenFiles,
    messages,
    shownDocuments,
    progressReports,
    outputLines,
    shownOutputChannels,
    setConfiguration(value) {
      configuration = { ...configuration, ...value };
    },
  };
}

function loadExtension(mockVscode, mockGithubApi, mockLockfileService) {
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
      return mockVscode;
    }
    if (request === "./githubApi" && mockGithubApi && parent && parent.filename && parent.filename.endsWith("out/extension.js")) {
      return mockGithubApi;
    }
    if (request === "./lockfileService" && mockLockfileService && parent && parent.filename && parent.filename.endsWith("out/extension.js")) {
      return mockLockfileService;
    }
    return originalLoad(request, parent, isMain);
  };

  const extensionPath = path.join(__dirname, "..", "out", "extension.js");
  delete require.cache[extensionPath];
  delete require.cache[path.join(__dirname, "..", "out", "githubApi.js")];
  delete require.cache[path.join(__dirname, "..", "out", "workflowParser.js")];

  return require(extensionPath);
}

test.after(() => {
  Module._load = originalLoad;
});

test("activate registers all commands", () => {
  const { mockVscode, registeredCommands } = createMockVscode();
  const extension = loadExtension(mockVscode);

  extension.activate({
    subscriptions: [],
    secrets: {
      get: async () => "",
    },
  });

  const commandIds = registeredCommands.map((c) => c.commandId);
  assert.ok(commandIds.includes("github-workflow-updater.updateWorkflow"));
  assert.ok(commandIds.includes("github-workflow-updater.updateAllWorkflows"));
  assert.ok(commandIds.includes("github-workflow-updater.configureToken"));
});

test("getCurrentFolder returns directory of a file URI", () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const fileUri = mockVscode.Uri.file("/repo/.github/workflows/ci.yml");
  const folder = extension.getCurrentFolder(fileUri);
  assert.equal(folder.fsPath, "/repo/.github/workflows");
});

test("getCurrentFolder returns a folder URI unchanged", () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const folderUri = mockVscode.Uri.file("/repo/.github/workflows");
  const folder = extension.getCurrentFolder(folderUri);
  assert.equal(folder.fsPath, "/repo/.github/workflows");
});

test("getCurrentFolder falls back to active editor file directory", () => {
  const { mockVscode } = createMockVscode({
    activeTextEditor: {
      document: {
        uri: {
          fsPath: "/repo/.github/workflows/ci.yml",
        },
      },
    },
  });
  const extension = loadExtension(mockVscode);

  const folder = extension.getCurrentFolder();
  assert.equal(folder.fsPath, "/repo/.github/workflows");
});

test("getCurrentFolder falls back to first workspace folder", () => {
  const { mockVscode } = createMockVscode({
    workspaceFolders: [
      {
        uri: { fsPath: "/repo" },
        name: "repo",
        index: 0,
      },
    ],
  });
  const extension = loadExtension(mockVscode);

  const folder = extension.getCurrentFolder();
  assert.equal(folder.fsPath, "/repo");
});

test("findWorkflowFiles recursively searches all YAML under the selected folder", () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const root = mockVscode.Uri.file("/repo");
  const rootPattern = extension.findWorkflowFiles(root);
  assert.equal(rootPattern.base, "/repo");
  assert.equal(rootPattern.pattern, "**/*.{yml,yaml}");

  const workflows = mockVscode.Uri.file("/repo/.github/workflows");
  const workflowsPattern = extension.findWorkflowFiles(workflows);
  assert.equal(workflowsPattern.base, "/repo/.github/workflows");
  assert.equal(workflowsPattern.pattern, "**/*.{yml,yaml}");

  const github = mockVscode.Uri.file("/repo/.github");
  assert.equal(
    extension.findWorkflowFiles(github).pattern,
    "**/*.{yml,yaml}"
  );
});

test("nested YAML candidates stay inside the selected folder", () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);
  const root = "/repo";
  const nested = "teams/platform/nested/deeply/workflows/deploy.yaml";

  assert.equal(
    extension.isWorkflowFileForFolder(root, path.join(root, nested)),
    true
  );
  assert.equal(
    extension.isWorkflowFileForFolder(
      path.join(root, "teams"),
      path.join(root, nested)
    ),
    true
  );
  assert.equal(
    extension.isWorkflowFileForFolder(root, path.join(root, "notes.md")),
    false
  );
  assert.equal(
    extension.isWorkflowFileForFolder(root, "/outside/another-repo/ci.yml"),
    false
  );
  for (const ignored of [
    "node_modules/package/.github/workflows/dependency.yml",
    "nested/bower_components/library/workflow.yaml",
    ".git/embedded-repository/.github/workflows/ci.yml",
  ]) {
    assert.equal(
      extension.isWorkflowFileForFolder(root, path.join(root, ignored)),
      false,
      "dependency and VCS trees are never local-workspace workflows"
    );
  }
});

test("findWorkflowUris excludes workflows matched by workspace and nested gitignores", async () => {
  const root = "/repo";
  const files = [
    ".github/workflows/ci.yml",
    ".venv/lib/python/site-packages/pkg/.github/workflows/vendor.yml",
    "generated/drop.yml",
    "generated/keep.yml",
    "packages/app/private/deploy.yaml",
    "packages/other/private/deploy.yaml",
  ];
  const { mockVscode, findFilesCalls } = createMockVscode({
    documents: new Map([
      ["/repo/.gitignore", ".venv/\ngenerated/*\n!generated/keep.yml\n"],
      ["/repo/packages/app/.gitignore", "private/\n"],
    ]),
    ignoreFilesResult: [
      { fsPath: "/repo/.gitignore" },
      { fsPath: "/repo/packages/app/.gitignore" },
    ],
    findFilesResult: files.map((fsPath) => ({ fsPath: path.join(root, fsPath) })),
  });
  const extension = loadExtension(mockVscode);

  const result = await extension.findWorkflowUris(mockVscode.Uri.file(root));

  assert.deepEqual(
    result.map(({ fsPath }) => path.relative(root, fsPath).split(path.sep).join("/")),
    [
      ".github/workflows/ci.yml",
      "generated/keep.yml",
      "packages/other/private/deploy.yaml",
    ]
  );
  const ignoreSearch = findFilesCalls.find(
    ({ pattern }) => pattern.pattern === "**/.gitignore"
  );
  assert.ok(ignoreSearch);
  assert.equal(ignoreSearch.pattern.base, root);
  assert.match(ignoreSearch.exclude, /node_modules/);
});

test("findWorkflowUris uses parent workspace gitignores for a subfolder scan", async () => {
  const { mockVscode } = createMockVscode({
    workspaceFolders: [
      { uri: { fsPath: "/repo" }, name: "repo", index: 0 },
    ],
    documents: new Map([["/repo/.gitignore", "generated/\n"]]),
    ignoreFilesResult: [{ fsPath: "/repo/.gitignore" }],
    findFilesResult: [
      { fsPath: "/repo/packages/app/generated/ci.yml" },
      { fsPath: "/repo/packages/app/workflows/ci.yml" },
    ],
  });
  const extension = loadExtension(mockVscode);

  const result = await extension.findWorkflowUris(
    mockVscode.Uri.file("/repo/packages/app")
  );

  assert.deepEqual(
    result.map(({ fsPath }) => fsPath),
    ["/repo/packages/app/workflows/ci.yml"]
  );
});

test("findWorkflowUris ignores gitignore files outside the rule root", async () => {
  const { mockVscode } = createMockVscode({
    documents: new Map([["/outside/.gitignore", "*.yml\n"]]),
    ignoreFilesResult: [{ fsPath: "/outside/.gitignore" }],
    findFilesResult: [{ fsPath: "/repo/.github/workflows/ci.yml" }],
  });
  const extension = loadExtension(mockVscode);

  const result = await extension.findWorkflowUris(mockVscode.Uri.file("/repo"));

  assert.deepEqual(
    result.map(({ fsPath }) => fsPath),
    ["/repo/.github/workflows/ci.yml"]
  );
});

test("discovery fails closed when an applicable gitignore cannot be read", async () => {
  const { mockVscode } = createMockVscode({
    documents: new Map(),
    ignoreFilesResult: [{ fsPath: "/repo/.gitignore" }],
    findFilesResult: [{ fsPath: "/repo/.github/workflows/ci.yml" }],
  });
  const extension = loadExtension(mockVscode);

  await assert.rejects(
    () => extension.findWorkflowUris(mockVscode.Uri.file("/repo")),
    /Cannot read \/repo\/\.gitignore/
  );
  await assert.rejects(
    () => extension.collectLockfileSources(mockVscode.Uri.file("/repo")),
    /Cannot read \/repo\/\.gitignore/
  );
});

test("subfolder discovery reads only applicable gitignore files", async () => {
  const { mockVscode } = createMockVscode({
    workspaceFolders: [
      { uri: { fsPath: "/repo" }, name: "repo", index: 0 },
    ],
    documents: new Map([
      ["/repo/.gitignore", "generated/\n"],
      ["/repo/packages/.gitignore", "pkg-generated/\n"],
      ["/repo/packages/app/.gitignore", "private/\n"],
      ["/repo/packages/app/sub/.gitignore", "sub-ignored/\n"],
    ]),
    ignoreFilesResult: [
      { fsPath: "/repo/.gitignore" },
      { fsPath: "/repo/packages/.gitignore" },
      { fsPath: "/repo/packages/app/.gitignore" },
      { fsPath: "/repo/packages/app/sub/.gitignore" },
      // A sibling's ignore file cannot affect this folder-scoped scan.
      { fsPath: "/repo/packages/other/.gitignore" },
    ],
    findFilesResult: [
      "/repo/packages/app/generated/ci.yml",
      "/repo/packages/app/pkg-generated/ci.yml",
      "/repo/packages/app/private/ci.yml",
      "/repo/packages/app/sub/sub-ignored/ci.yml",
      "/repo/packages/app/workflows/ci.yml",
    ].map((fsPath) => ({ fsPath })),
  });
  const extension = loadExtension(mockVscode);

  const result = await extension.findWorkflowUris(
    mockVscode.Uri.file("/repo/packages/app")
  );

  assert.deepEqual(
    result.map(({ fsPath }) => fsPath),
    ["/repo/packages/app/workflows/ci.yml"]
  );
});

test("updateAllWorkflows recurses and skips non-workflow YAML without errors", async () => {
  const root = "/Users/richard/src/monorepo";
  const decoys = [
    ".github/dependabot.yml",
    ".github/actionlint.yaml",
    ".github/actions/jira-forge-release/action.yml",
    ".github/actions/setup-kikimora-ops/action.yml",
    ".github/skills/tessl__test-code-review/agents/openai.yaml",
    ".github/actions/capture-agent-diagnostics/action.yml",
    ".github/actions/jira-forge-native-lint/action.yml",
    ".github/actions/setup-tess/action.yml",
    ".github/actions/deploy-storybook-to-vercel/action.yml",
    ".github/actions/publish-github-api-observations/action.yml",
    ".github/actions/detect-affected/action.yml",
    ".github/actions/report-cli-tests/action.yml",
    ".github/ci-watch/ignore.yml",
    ".github/actions/ecr-push/action.yml",
    ".github/actions/setup-github-api-observer/action.yml",
    ".github/actions/build-frontend-container/action.yml",
    ".github/actions/setup-bun-deps/action.yml",
    ".github/actions/collect-agent-logs/action.yml",
    ".github/workflows/nested/config.yml",
  ];
  const nestedWorkflow = path.join(
    root,
    "teams/review/nested/workflows/deep-ci.yaml"
  );
  const allPaths = [...decoys.map((decoy) => path.join(root, decoy)), nestedWorkflow];
  const documents = new Map(
    allPaths.map((filePath) => [
      filePath,
      filePath === nestedWorkflow
        ? "jobs:\n  test:\n    steps: []\n"
        : "name: not-a-workflow\nruns:\n  using: composite\n  steps: []\n",
    ])
  );
  const {
    mockVscode,
    registeredCommands,
    openedDocuments,
    savedDocuments,
    messages,
    setConfiguration,
  } = createMockVscode({
    documents,
    findFilesResult: allPaths.map((fsPath) => ({ fsPath })),
  });
  setConfiguration({ suppressTokenWarning: true, lockfilesEnabled: false });
  const extension = loadExtension(mockVscode, {
    GitHubApiService: class {},
  });
  extension.activate({ subscriptions: [], secrets: { get: async () => "" } });
  const command = registeredCommands.find(
    ({ commandId }) => commandId === "github-workflow-updater.updateAllWorkflows"
  );
  assert.ok(command);

  await command.callback(mockVscode.Uri.file(root));

  assert.equal(openedDocuments.length, allPaths.length, "every nested YAML is inspected");
  assert.ok(openedDocuments.some(({ fsPath }) => fsPath === nestedWorkflow));
  assert.equal(savedDocuments.length, 0, "the no-op workflow is not saved");
  assert.deepEqual(messages.filter(({ type }) => type === "error"), []);
  assert.deepEqual(messages.filter(({ type }) => type === "warning"), [],
    "jobless action/config YAML must not create an error wall");
  assert.ok(messages.some(({ type, message }) =>
    type === "info" && message.includes("No actions needed updating")));
});

test("updateAllWorkflows skips jobs-only YAML as non-workflow content during batch", async () => {
  const workflowContent = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@v4",
  ].join("\n");
  const jobsOnlyContent = [
    "jobs:",
    "  shell-only:",
    "    steps:",
    "      - run: echo hi",
  ].join("\n");
  const workflowPath = "/repo/.github/workflows/ci.yml";
  const jobsOnlyPath = "/repo/tools/legacy-pipeline.yaml";
  const documents = new Map([
    [workflowPath, workflowContent],
    [jobsOnlyPath, jobsOnlyContent],
  ]);
  const { mockVscode, registeredCommands, savedDocuments, messages } =
    createMockVscode({
      documents,
      findFilesResult: [{ fsPath: workflowPath }, { fsPath: jobsOnlyPath }],
    });
  mockVscode.workspace.getConfiguration().update("suppressTokenWarning", true);
  const mockGithubApi = {
    GitHubApiService: class {
      async getLatestActionVersion() {
        return {
          latestVersion: "v4.2.2",
          latestCommit: "11bd71901bbe5b1630ceea73d27597364c9af683",
          publishedAt: new Date("2024-01-01"),
        };
      }
    },
  };
  const extension = loadExtension(mockVscode, mockGithubApi);
  extension.activate({ subscriptions: [], secrets: { get: async () => "" } });
  const command = registeredCommands.find(
    ({ commandId }) => commandId === "github-workflow-updater.updateAllWorkflows"
  );
  assert.ok(command);

  await command.callback(mockVscode.Uri.file("/repo"));

  assert.equal(savedDocuments.length, 1, "only the real workflow is rewritten");
  assert.equal(savedDocuments[0].uri.fsPath, workflowPath);
  const infoMessage = messages.find(
    (m) => m.type === "info" && m.message.includes("Updated")
  );
  assert.ok(infoMessage);
  assert.ok(
    infoMessage.message.includes("1 skipped as non-workflow YAML"),
    `summary should mention the skipped file, got: ${infoMessage.message}`
  );
});

test("collectLockfileSources includes deeply nested workflows and filters non-workflow YAML", async () => {
  const root = "/repo";
  const direct = ".github/workflows/reusable.yml";
  const nested = "teams/nested/deeply/workflows/deploy.yaml";
  const decoy = ".github/actions/build/action.yml";
  const template = "scaffolding/generated-workflow.yaml";
  const vendored = ".venv/package/.github/workflows/vendored.yml";
  const documents = new Map([
    [path.join(root, direct), "jobs:\n  reusable:\n    steps: []\n"],
    [path.join(root, nested), "jobs:\n  deploy:\n    steps: []\n"],
    [path.join(root, decoy), "runs:\n  using: composite\n  steps: []\n"],
    [path.join(root, vendored), "jobs:\n  vendored:\n    steps: []\n"],
    [path.join(root, template), "jobs:\n  build:\n    steps:\n      - uses: example/tool@replace_revision\n"],
    [path.join(root, ".gitignore"), ".venv/\n"],
  ]);
  const { mockVscode, findFilesCalls } = createMockVscode({
    documents,
    ignoreFilesResult: [{ fsPath: path.join(root, ".gitignore") }],
    findFilesResult: [...documents.keys()].map((fsPath) => ({ fsPath })),
  });
  const extension = loadExtension(mockVscode);

  const sources = await extension.collectLockfileSources(mockVscode.Uri.file(root));

  assert.deepEqual(sources.map(({ path: sourcePath }) => sourcePath), [direct, nested]);
  assert.ok(sources.every(({ content }) => content.includes("jobs:")));
  assert.match(findFilesCalls[0].exclude, /node_modules/);
  assert.match(findFilesCalls[0].exclude, /\.git/);
});

test("processWorkflowContent returns updates for outdated actions", async () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const githubApi = {
    async getLatestActionVersion(repository) {
      return {
        latestVersion: "v4.2.2",
        latestCommit: "11bd71901bbe5b1630ceea73d27597364c9af683",
        publishedAt: new Date("2024-01-01"),
      };
    },
  };

  const content = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@v4",
  ].join("\n");

  const result = await extension.processWorkflowContent(
    content,
    githubApi,
    undefined,
    0
  );

  assert.equal(result.actionsFound, 1);
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].repository, "actions/checkout");
  assert.equal(result.updates[0].newVersion, "v4.2.2");
  assert.ok(
    result.updates[0].updated.includes(
      "@11bd71901bbe5b1630ceea73d27597364c9af683"
    )
  );
});

test("processWorkflowContent ignores unresolved template references without network calls", async () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);
  let apiCalls = 0;
  const result = await extension.processWorkflowContent(
    [
      "jobs:",
      "  scaffold:",
      "    steps:",
      "      - uses: example/tool@replace_revision",
      "      - uses: other/tool@<revision>",
      "      - uses: third/tool@{{ revision }}",
    ].join("\n"),
    { async getLatestActionVersion() { apiCalls++; throw new Error("unexpected lookup"); } },
    undefined,
    0
  );

  assert.equal(apiCalls, 0);
  assert.equal(result.actionsFound, 0);
  assert.deepEqual(result.errors, []);
});

test("processWorkflowContent skips already-pinned actions", async () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const githubApi = {
    async getLatestActionVersion() {
      return {
        latestVersion: "v4.2.2",
        latestCommit: "11bd71901bbe5b1630ceea73d27597364c9af683",
        publishedAt: new Date("2024-01-01"),
      };
    },
  };

  const content = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2",
  ].join("\n");

  const result = await extension.processWorkflowContent(
    content,
    githubApi,
    undefined,
    0
  );

  assert.equal(result.updates.length, 0);
});

test("processWorkflowContent respects #skip-pinning", async () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const githubApi = {
    async getLatestActionVersion() {
      return {
        latestVersion: "v4.2.2",
        latestCommit: "11bd71901bbe5b1630ceea73d27597364c9af683",
        publishedAt: new Date("2024-01-01"),
      };
    },
  };

  const content = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@main # skip-pinning",
  ].join("\n");

  const result = await extension.processWorkflowContent(
    content,
    githubApi,
    undefined,
    0
  );

  assert.equal(result.actionsFound, 1);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.updates.length, 0);
});

test("processWorkflowContent respects cooldown", async () => {
  const { mockVscode } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const githubApi = {
    async getLatestActionVersion() {
      return {
        latestVersion: "v5.0.0",
        latestCommit: "abc123",
        publishedAt: new Date(Date.now() - 1 * 60 * 60 * 1000), // 1 hour ago
        withinCooldown: true,
      };
    },
  };

  const content = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@v4",
  ].join("\n");

  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const result = await extension.processWorkflowContent(
    content,
    githubApi,
    cutoff,
    24
  );

  assert.equal(result.updates.length, 0);
  assert.equal(result.cooldownSkips.length, 1);
  assert.equal(result.cooldownSkips[0].cooldownHours, 24);
});

test("applyWorkflowUpdates applies replacements via WorkspaceEdit", async () => {
  const { mockVscode, replacements } = createMockVscode();
  const extension = loadExtension(mockVscode);

  const content = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@v4",
  ].join("\n");

  const document = {
    fileName: "/repo/.github/workflows/ci.yml",
    uri: mockVscode.Uri.file("/repo/.github/workflows/ci.yml"),
    getText() {
      return content;
    },
    positionAt(offset) {
      const lines = content.slice(0, offset).split("\n");
      return {
        line: lines.length - 1,
        character: lines[lines.length - 1].length,
      };
    },
  };

  const updates = [
    {
      line: 3,
      original: "      - uses: actions/checkout@v4",
      updated:
        "      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2",
      repository: "actions/checkout",
      oldVersion: "v4",
      newVersion: "v4.2.2",
      newCommit: "11bd71901bbe5b1630ceea73d27597364c9af683",
    },
  ];

  await extension.applyWorkflowUpdates(document, updates);

  assert.equal(replacements.length, 1);
  const expectedUpdatedContent = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2",
  ].join("\n");
  assert.equal(replacements[0].content, expectedUpdatedContent);
});

test("updateAllWorkflows command processes and saves workflow files", async () => {
  const workflowContent = [
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@v4",
  ].join("\n");

  const filePath = "/repo/.github/workflows/ci.yml";
  const documents = new Map([[filePath, workflowContent]]);

  const { mockVscode, registeredCommands, savedDocuments, messages } =
    createMockVscode({
      documents,
      findFilesResult: [{ fsPath: filePath }],
    });
  mockVscode.workspace.getConfiguration().update("suppressTokenWarning", true);

  const mockGithubApi = {
    GitHubApiService: class {
      constructor() {}
      async getLatestActionVersion() {
        return {
          latestVersion: "v4.2.2",
          latestCommit: "11bd71901bbe5b1630ceea73d27597364c9af683",
          publishedAt: new Date("2024-01-01"),
        };
      }
    },
  };

  const extension = loadExtension(mockVscode, mockGithubApi);
  const context = {
    subscriptions: [],
    secrets: {
      get: async () => "",
    },
  };

  extension.activate(context);

  const allWorkflowsCommand = registeredCommands.find(
    (c) => c.commandId === "github-workflow-updater.updateAllWorkflows"
  );
  assert.ok(allWorkflowsCommand);

  await allWorkflowsCommand.callback(mockVscode.Uri.file("/repo"));

  assert.equal(savedDocuments.length, 1);
  assert.equal(savedDocuments[0].uri.fsPath, filePath);

  const infoMessage = messages.find((m) => m.type === "info");
  assert.ok(infoMessage);
  assert.ok(infoMessage.message.includes("Updated"));
});

test("updateAllWorkflows creates a missing lockfile even when pins are current", async () => {
  const commit = "11bd71901bbe5b1630ceea73d27597364c9af683";
  const filePath = "/repo/.github/workflows/ci.yml";
  const workflowContent = [
    "jobs:",
    "  test:",
    "    steps:",
    `      - uses: actions/checkout@${commit} # v4.2.2`,
    "        with:",
    "          path: _checkout",
    "      - uses: ./_checkout/.github/actions/setup-deps",
  ].join("\n");
  const localManifest = "runs:\n  using: composite\n  steps: []\n";
  const documents = new Map([
    [filePath, workflowContent],
    ["/repo/.github/actions/setup-deps/action.yaml", localManifest],
  ]);
  const {
    mockVscode,
    registeredCommands,
    savedDocuments,
    writtenFiles,
    messages,
    outputLines,
    setConfiguration,
  } = createMockVscode({
    documents,
    findFilesResult: [{ fsPath: filePath }],
    workspaceFolders: [
      { uri: { fsPath: "/repo" }, name: "repo", index: 0 },
    ],
  });
  setConfiguration({
    suppressTokenWarning: true,
    lockfilesEnabled: true,
    updateLockfileWithWorkflows: true,
  });

  const mockGithubApi = {
    GitHubApiService: class {
      async getLatestActionVersion() {
        return {
          latestVersion: "v4.2.2",
          latestCommit: commit,
          publishedAt: new Date("2024-01-01"),
        };
      }
      async findTagForCommit() {
        return undefined;
      }
      async findBranchForCommit() {
        return undefined;
      }
    },
  };
  const actualLockfileService = require("../out/lockfileService");
  let buildCalls = 0;
  const mockLockfileService = {
    ...actualLockfileService,
    async buildLockfile(sources, api) {
      buildCalls++;
      assert.equal(sources.length, 1);
      assert.equal(sources[0].path, ".github/workflows/ci.yml");
      assert.equal(
        await api.readLocalActionYml(
          "_checkout/.github/actions/setup-deps",
          ".github/workflows/ci.yml"
        ),
        localManifest,
        "the command injects its cached VS Code action.yaml reader"
      );
      return { text: "generated actions.lock\n", warnings: [], errors: [] };
    },
    readLockfile() {
      return {
        dependencies: new Map([["actions/checkout@v4.2.2", {}]]),
        workflows: new Map([[".github/workflows/ci.yml", {}]]),
      };
    },
  };

  const extension = loadExtension(
    mockVscode,
    mockGithubApi,
    mockLockfileService
  );
  const context = {
    subscriptions: [],
    secrets: { get: async () => "" },
  };
  extension.activate(context);
  const command = registeredCommands.find(
    (candidate) =>
      candidate.commandId === "github-workflow-updater.updateAllWorkflows"
  );
  assert.ok(command);

  await command.callback(mockVscode.Uri.file("/repo"));

  assert.equal(savedDocuments.length, 0, "already-current workflow is unchanged");
  assert.equal(
    buildCalls,
    1,
    `lockfile generation runs after the scan; messages: ${JSON.stringify(messages)}`
  );
  assert.equal(writtenFiles.length, 1);
  assert.equal(
    writtenFiles[0].uri.fsPath,
    "/repo/.github/workflows/actions.lock"
  );
  assert.equal(writtenFiles[0].content, "generated actions.lock\n");
  assert.ok(
    outputLines.some(
      ({ name, line }) =>
        name === "GitHub Workflow Updater: Lockfiles" &&
        line.includes("REMAPPED workflow=.github/workflows/ci.yml") &&
        line.includes("with.path=_checkout")
    )
  );
  assert.ok(
    messages.some(
      (message) =>
        message.type === "info" &&
        message.message.includes("Actions lockfile written")
    )
  );
});

test("local-action diagnostics name the workflow and every attempted manifest path", async () => {
  const { mockVscode, outputLines } = createMockVscode();
  const extension = loadExtension(mockVscode);
  const source = {
    path: ".github/workflows/build.yml",
    content: [
      "jobs:",
      "  build:",
      "    steps:",
      "      - uses: actions/checkout@v5",
      "        with:",
      "          path: candidate",
      "      - uses: ./candidate/.github/actions/babel",
    ].join("\n"),
  };
  const read = await extension.createLocalActionYmlReader(
    mockVscode.Uri.file("/repo"),
    [source]
  );
  assert.equal(
    await read("candidate/.github/actions/babel", source.path),
    undefined
  );
  const entry = outputLines.find(({ name, line }) =>
    name === "GitHub Workflow Updater: Lockfiles" &&
    line.includes("UNRESOLVED workflow=.github/workflows/build.yml")
  );
  assert.ok(entry, JSON.stringify(outputLines));
  assert.match(entry.line, /local=\.\/candidate\/\.github\/actions\/babel/);
  assert.match(entry.line, /sameRepositoryCheckoutPaths=\[candidate\]/);
  assert.match(
    entry.line,
    /\/repo\/candidate\/\.github\/actions\/babel\/action\.yml/
  );
  assert.match(
    entry.line,
    /\/repo\/\.github\/actions\/babel\/action\.yaml/
  );
});
