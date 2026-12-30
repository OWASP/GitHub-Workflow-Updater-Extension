import * as vscode from "vscode";
import * as path from "path";
import ignore = require("ignore");
import { GitHubApiService } from "./githubApi";
import { WorkflowParser, UpdateResult } from "./workflowParser";
import { GitIgnoreMatcher, type GitIgnoreFile } from "./gitignore";
import {
    buildLockfile,
    collectUses,
    isLockfileError,
    readLockfile,
    updateLockfile,
    verifyLockfileCoverage,
    verifyLockfilePins,
    isLockfileIntegrationEnabled,
    isLockfileSyncOnUpdateEnabled,
    lockfileApiFromClient,
    type WorkflowSource,
} from "./lockfileService";
import {
  FetchGitHubClient,
  LOCKFILE_PATH,
  isMaxDepthExceededError,
} from "@gh-action-lock-ts/gh-action-lock-ts";
import type { ParsedLockfile, VerifyLocalFinding, VerifyPinsFinding } from "@gh-action-lock-ts/gh-action-lock-ts";

interface CooldownSkip {
  repository: string;
  latestVersion: string;
  publishedAt: Date | null;
  cooldownHours: number;
}

interface ProcessResult {
  updates: UpdateResult[];
  errors: string[];
  cooldownSkips: CooldownSkip[];
  skippedCount: number;
  actionsFound: number;
}

/**
 * Registers a command with a last-resort error barrier: an unhandled
 * exception surfaces with its actual message + stack (and a Copy Details
 * action) instead of VS Code's generic "Command '…' resulted in an error",
 * which reveals nothing about the cause.
 */
function registerCommandSafe(
  context: vscode.ExtensionContext,
  commandId: string,
  run: (...args: unknown[]) => Promise<void>
): vscode.Disposable {
  const disposable = vscode.commands.registerCommand(
    commandId,
    async (...args: unknown[]) => {
      try {
        await run(...args);
      } catch (error) {
        const detail =
          error instanceof Error
            ? `${error.message}${error.stack ? `\n${error.stack}` : ""}`
            : String(error);
        console.error(`github-workflow-updater command ${commandId} failed:`, error);
        void vscode.window
          .showErrorMessage(
            `GitHub Workflow Updater internal error: ${detail}`,
            "Copy Details"
          )
          .then((selection) => {
            if (selection === "Copy Details") {
              void vscode.env.clipboard.writeText(detail);
            }
          });
      }
    }
  );
  context.subscriptions.push(disposable);
  return disposable;
}

export function activate(context: vscode.ExtensionContext) {
  // Migrate existing token from configuration to secret storage
  migrateTokenToSecretStorage(context);

  registerCommandSafe(
    context,
    "github-workflow-updater.updateWorkflow",
    async (...args: unknown[]) => {
      await updateWorkflowCommand(context, args[0] as vscode.Uri | undefined);
    }
  );

  registerCommandSafe(
    context,
    "github-workflow-updater.updateAllWorkflows",
    async (...args: unknown[]) => {
      await updateAllWorkflowsInCurrentFolder(
        context,
        args[0] as vscode.Uri | undefined
      );
    }
  );

  registerCommandSafe(context, "github-workflow-updater.configureToken", async () => {
    await configureToken(context);
  });

  registerCommandSafe(
    context,
    "github-workflow-updater.updateActionsLockfile",
    async () => {
      await updateActionsLockfileCommand(context);
    }
  );

  registerCommandSafe(
    context,
    "github-workflow-updater.verifyActionsLockfile",
    async () => {
      await verifyActionsLockfileCommand(context);
    }
  );
}

async function updateWorkflowCommand(
  context: vscode.ExtensionContext,
  uri?: vscode.Uri
): Promise<void> {
  let document: vscode.TextDocument;
  let filePath: string;

  if (uri) {
    document = await vscode.workspace.openTextDocument(uri);
    filePath = uri.fsPath;
  } else {
    const editor = vscode.window.activeTextEditor;

    if (!editor) {
      vscode.window.showErrorMessage("No active editor found");
      return;
    }

    document = editor.document;
    filePath = document.fileName;
  }

  // Check if it's a workflow file
  if (
    !WorkflowParser.isWorkflowFile(filePath) &&
    !isLikelyWorkflowFile(document.getText())
  ) {
    const proceed = await vscode.window.showWarningMessage(
      "This doesn't appear to be a GitHub workflow file. Continue anyway?",
      "Yes",
      "No"
    );
    if (proceed !== "Yes") {
      return;
    }
  }

  const content = document.getText();

  // Validate workflow syntax
  const validation = WorkflowParser.validateWorkflowSyntax(content);
  if (!validation.valid) {
    vscode.window.showErrorMessage(
      `Invalid workflow file: ${validation.error}`
    );
    return;
  }

  const { githubToken, suppressTokenWarning, cooldownHours, cutoffTime } =
    await getTokenAndSettings(context);

  if (!githubToken && !suppressTokenWarning) {
    const result = await vscode.window.showWarningMessage(
      "No GitHub token configured. This may limit access to private repositories.",
      "Configure Token",
      "Continue Anyway",
      "Don't Show Again"
    );

    if (result === "Configure Token") {
      await configureToken(context);
      return;
    } else if (result === "Don't Show Again") {
      const config = vscode.workspace.getConfiguration("github-workflow-updater");
      await config.update(
        "suppressTokenWarning",
        true,
        vscode.ConfigurationTarget.Global
      );
    }
  }

  // Show progress
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Updating GitHub Workflow Actions",
      cancellable: true,
    },
    async (progress, token) => {
      try {
        const githubApi = new GitHubApiService(githubToken);
        progress.report({
          message: `Processing ${path.basename(document.fileName)}...`,
        });

        const result = await processWorkflowContent(
          content,
          githubApi,
          cutoffTime,
          cooldownHours,
          token
        );

        if (result.actionsFound === 0) {
          vscode.window.showInformationMessage(
            "No GitHub actions found in this workflow"
          );
          return;
        }

        if (result.skippedCount > 0) {
          vscode.window.showInformationMessage(
            `Skipping ${result.skippedCount} action(s) marked with skip-pinning`
          );
        }

        if (result.actionsFound === result.skippedCount) {
          vscode.window.showInformationMessage(
            "All actions are marked to skip pinning"
          );
          return;
        }

        await applyWorkflowUpdates(document, result.updates);

        if (result.updates.length > 0) {
          await syncLockfileAfterWorkflowUpdate(context);
        }

        // Show summary
        if (result.updates.length > 0) {
          let message = `Updated ${result.updates.length} action(s)`;
          if (result.cooldownSkips.length > 0) {
            message += `, ${result.cooldownSkips.length} skipped due to cooldown`;
          }
          vscode.window
            .showInformationMessage(message, "Show Details")
            .then((selection) => {
              if (selection === "Show Details") {
                showUpdateDetails(
                  result.updates,
                  result.errors,
                  result.cooldownSkips
                );
              }
            });
        } else if (result.cooldownSkips.length > 0) {
          vscode.window
            .showInformationMessage(
              `${result.cooldownSkips.length} action(s) skipped due to cooldown`,
              "Show Details"
            )
            .then((selection) => {
              if (selection === "Show Details") {
                showUpdateDetails(
                  result.updates,
                  result.errors,
                  result.cooldownSkips
                );
              }
            });
        } else {
          vscode.window.showInformationMessage("No actions needed updating");
        }

        // Show errors if any
        if (result.errors.length > 0) {
          vscode.window
            .showWarningMessage(
              `${result.errors.length} error(s) occurred during update`,
              "Show Errors"
            )
            .then((selection) => {
              if (selection === "Show Errors") {
                showErrors(result.errors);
              }
            });
        }
      } catch (error) {
        vscode.window.showErrorMessage(`Failed to update workflow: ${error}`);
      }
    }
  );
}

async function getTokenAndSettings(
  context: vscode.ExtensionContext
): Promise<{
  githubToken: string;
  suppressTokenWarning: boolean;
  cooldownHours: number;
  cutoffTime: Date | undefined;
}> {
  const githubToken = await getStoredToken(context);
  const config = vscode.workspace.getConfiguration("github-workflow-updater");
  const suppressTokenWarning = config.get<boolean>(
    "suppressTokenWarning",
    false
  );
  const cooldownHours = config.get<number>("cooldownHours", 0);
  const cutoffTime =
    cooldownHours > 0
      ? new Date(Date.now() - cooldownHours * 60 * 60 * 1000)
      : undefined;

  return { githubToken, suppressTokenWarning, cooldownHours, cutoffTime };
}

async function processWorkflowContent(
  content: string,
  githubApi: GitHubApiService,
  cutoffTime: Date | undefined,
  cooldownHours: number,
  token?: vscode.CancellationToken
): Promise<ProcessResult> {
  const actions = WorkflowParser.parseWorkflow(content).filter(
    (action) =>
      !WorkflowParser.isTemplatedUses(
        `${action.fullPath}@${action.currentRef}`
      )
  );
  const result: ProcessResult = {
    updates: [],
    errors: [],
    cooldownSkips: [],
    skippedCount: 0,
    actionsFound: actions.length,
  };

  if (actions.length === 0) {
    return result;
  }

  const skippedActions = actions.filter((action) => action.hasSkipPinning);
  const actionsToUpdate = actions.filter((action) => !action.hasSkipPinning);
  result.skippedCount = skippedActions.length;

  for (let i = 0; i < actionsToUpdate.length; i++) {
    if (token?.isCancellationRequested) {
      break;
    }

    const action = actionsToUpdate[i];

    try {
      const updateInfo = await githubApi.getLatestActionVersion(
        action.repository,
        cutoffTime
      );

      if (!updateInfo) {
        continue;
      }

      // Check if already up-to-date (even if within cooldown)
      const currentVersion = WorkflowParser.extractVersionFromComment(
        action.currentComment
      );
      const isAlreadyPinned = action.currentRef.length === 40; // SHA is 40 chars
      const isSameVersion = WorkflowParser.areVersionsEqual(
        currentVersion,
        updateInfo.latestVersion
      );
      const isSameCommit =
        updateInfo.latestCommit &&
        action.currentRef === updateInfo.latestCommit;

      // Debug logging
      console.log(
        `${action.repository}: current="${currentVersion}", latest="${updateInfo.latestVersion}", pinned=${isAlreadyPinned}, sameVersion=${isSameVersion}, sameCommit=${isSameCommit}`
      );

      if (isAlreadyPinned && (isSameVersion || isSameCommit)) {
        // Skip - already up to date
        continue;
      }

      // Not on the latest version — check cooldown
      if (updateInfo.withinCooldown) {
        result.cooldownSkips.push({
          repository: action.repository,
          latestVersion: updateInfo.latestVersion,
          publishedAt: updateInfo.publishedAt,
          cooldownHours,
        });
        continue;
      }

      const updatedLine = WorkflowParser.updateActionLine(
        action,
        updateInfo.latestVersion,
        updateInfo.latestCommit
      );

      result.updates.push({
        line: action.line,
        original: action.original,
        updated: updatedLine,
        repository: action.repository,
        oldVersion: currentVersion || action.currentRef,
        newVersion: updateInfo.latestVersion,
        newCommit: updateInfo.latestCommit,
      });
    } catch (error) {
      const errorMsg = `Failed to update ${action.repository}: ${error}`;
      result.errors.push(errorMsg);
      console.error(errorMsg);
    }
  }

  return result;
}

async function applyWorkflowUpdates(
  document: vscode.TextDocument,
  updates: UpdateResult[]
): Promise<boolean> {
  if (updates.length === 0) {
    return false;
  }

  const content = document.getText();
  const updatedContent = WorkflowParser.applyUpdates(content, updates);

  // Replace the entire document content
  const edit = new vscode.WorkspaceEdit();
  const fullRange = new vscode.Range(
    document.positionAt(0),
    document.positionAt(content.length)
  );
  edit.replace(document.uri, fullRange, updatedContent);

  return await vscode.workspace.applyEdit(edit);
}

function getCurrentFolder(uri?: vscode.Uri): vscode.Uri | undefined {
  if (uri) {
    const fsPath = uri.fsPath;
    if (/\.(yml|yaml)$/i.test(fsPath)) {
      return vscode.Uri.file(path.dirname(fsPath));
    }
    return vscode.Uri.file(fsPath);
  }

  const editor = vscode.window.activeTextEditor;
  if (editor?.document?.uri) {
    return vscode.Uri.file(path.dirname(editor.document.uri.fsPath));
  }

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (workspaceFolder) {
    return workspaceFolder.uri;
  }

  return undefined;
}

/** Dependency/VCS trees can contain complete upstream workflow repositories;
 * their local actions are not rooted in the active workspace. */
const WORKFLOW_SEARCH_EXCLUDE = "**/{node_modules,bower_components,.git}/**";

function relativePosixPath(rootPath: string, filePath: string): string | undefined {
  // path.relative() normalizes the result, so any traversal is a leading `..`
  // segment. ignore's pathname validator rejects that along with absolute and
  // empty paths, so callers never receive a path outside `rootPath`.
  const relative = path.relative(rootPath, filePath);
  if (!ignore.isPathValid(relative)) {
    return undefined;
  }
  return relative.split(path.sep).join("/");
}

/** All ordinary nested YAML descendants are candidates; content validation
 * below distinguishes workflows from manifests and unrelated YAML. */
function isWorkflowFileForFolder(folderPath: string, filePath: string): boolean {
  const relative = relativePosixPath(folderPath, filePath);
  return (
    relative !== undefined &&
    !/(?:^|\/)\.(?:git)(?:\/|$)/i.test(relative) &&
    !/(?:^|\/)(?:node_modules|bower_components)(?:\/|$)/i.test(relative) &&
    /\.(yml|yaml)$/i.test(relative)
  );
}

function findWorkflowFiles(folder: vscode.Uri): vscode.RelativePattern {
  return new vscode.RelativePattern(folder, "**/*.{yml,yaml}");
}

function findGitIgnoreFiles(folder: vscode.Uri): vscode.RelativePattern {
  return new vscode.RelativePattern(folder, "**/.gitignore");
}

/** Read one applicable .gitignore file. A discovered rule file that cannot be
 * read is an error: silently skipping it would apply incomplete exclusions to a
 * write-producing scan. */
async function readGitIgnoreFile(uri: vscode.Uri): Promise<string> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString("utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot read ${uri.fsPath} to apply gitignore rules: ${detail}`
    );
  }
}

function isRelevantGitIgnoreDirectory(
  ignoreDirectory: string,
  scanDirectory: string
): boolean {
  if (ignoreDirectory === "" || scanDirectory === "") return true;
  return (
    ignoreDirectory === scanDirectory ||
    scanDirectory.startsWith(`${ignoreDirectory}/`) ||
    ignoreDirectory.startsWith(`${scanDirectory}/`)
  );
}

async function createGitIgnoreMatcher(
  folder: vscode.Uri
): Promise<{ root: vscode.Uri; matcher: GitIgnoreMatcher }> {
  // A scan can start in a subfolder, but its parent workspace's .gitignore
  // still applies. Outside a workspace, the selected folder is the rule root.
  const root = vscode.workspace.getWorkspaceFolder(folder)?.uri ?? folder;
  const files = await vscode.workspace.findFiles(
    findGitIgnoreFiles(root),
    WORKFLOW_SEARCH_EXCLUDE
  );
  const scanDirectory = path
    .relative(root.fsPath, folder.fsPath)
    .split(path.sep)
    .join("/");
  const ignoreFiles: GitIgnoreFile[] = [];

  for (const file of files) {
    const atRoot = path.dirname(file.fsPath) === root.fsPath;
    const directory = atRoot
      ? ""
      : relativePosixPath(root.fsPath, path.dirname(file.fsPath));
    if (directory === undefined) continue;
    // Only ancestor rules and rules inside the selected folder can match its
    // workflows; sibling subtrees would just add serial reads before discovery.
    if (!isRelevantGitIgnoreDirectory(directory, scanDirectory)) continue;
    const content = await readGitIgnoreFile(file);
    ignoreFiles.push({ directory, content });
  }

  return { root, matcher: new GitIgnoreMatcher(ignoreFiles) };
}

async function findWorkflowUris(folder: vscode.Uri): Promise<vscode.Uri[]> {
  const [files, gitIgnore] = await Promise.all([
    vscode.workspace.findFiles(
      findWorkflowFiles(folder),
      WORKFLOW_SEARCH_EXCLUDE
    ),
    createGitIgnoreMatcher(folder),
  ]);

  return files.filter((file) => {
    if (!isWorkflowFileForFolder(folder.fsPath, file.fsPath)) {
      return false;
    }
    const relative = relativePosixPath(gitIgnore.root.fsPath, file.fsPath);
    return relative !== undefined && !gitIgnore.matcher.ignores(relative);
  });
}

async function updateAllWorkflowsInCurrentFolder(
  context: vscode.ExtensionContext,
  uri?: vscode.Uri
): Promise<void> {
  const currentFolder = getCurrentFolder(uri);
  if (!currentFolder) {
    vscode.window.showErrorMessage(
      "No current folder found. Open a file or folder first."
    );
    return;
  }

  const { githubToken, suppressTokenWarning, cooldownHours, cutoffTime } =
    await getTokenAndSettings(context);

  if (!githubToken && !suppressTokenWarning) {
    const result = await vscode.window.showWarningMessage(
      "No GitHub token configured. This may limit access to private repositories.",
      "Configure Token",
      "Continue Anyway",
      "Don't Show Again"
    );

    if (result === "Configure Token") {
      await configureToken(context);
      return;
    } else if (result === "Don't Show Again") {
      const config = vscode.workspace.getConfiguration(
        "github-workflow-updater"
      );
      await config.update(
        "suppressTokenWarning",
        true,
        vscode.ConfigurationTarget.Global
      );
    }
  }

  const files = await findWorkflowUris(currentFolder);

  if (files.length === 0) {
    vscode.window.showInformationMessage(
      "No workflow files found in the current folder"
    );
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Updating All GitHub Workflow Actions",
      cancellable: true,
    },
    async (progress, token) => {
      const githubApi = new GitHubApiService(githubToken);

      let workflowFilesScanned = 0;
      let totalUpdatedFiles = 0;
      let totalUpdatedActions = 0;
      let totalCooldownSkips = 0;
      let totalSkipPinning = 0;
      let totalNotWorkflowLike = 0;
      const allErrors: string[] = [];
      const allUpdates: UpdateResult[] = [];
      const allCooldownSkips: CooldownSkip[] = [];

      for (let i = 0; i < files.length; i++) {
        if (token.isCancellationRequested) {
          break;
        }

        const file = files[i];
        const fileName = path.basename(file.fsPath);
        progress.report({
          message: `Processing ${fileName} (${i + 1}/${files.length})...`,
          increment: 100 / files.length,
        });

        try {
          const document = await vscode.workspace.openTextDocument(file);
          const content = document.getText();

          const validation = WorkflowParser.validateWorkflowSyntax(content);
          if (!validation.valid) {
            // Recursive discovery also encounters action manifests and tool
            // configuration. Those aren't malformed workflows; skip them
            // without recreating an error wall. Actual YAML failures remain
            // visible and diagnosable.
            if (validation.error !== "No jobs found in workflow") {
              allErrors.push(
                `${file.fsPath}: Invalid workflow syntax - ${validation.error}`
              );
            }
            continue;
          }
          // Batch counterpart of the single-file gate: unrelated YAML that
          // happens to parse with a jobs: key must never be silently
          // rewritten just because one of its lines resembles a uses: pin.
          if (!isLikelyWorkflowFile(content)) {
            totalNotWorkflowLike++;
            continue;
          }
          workflowFilesScanned++;

          const result = await processWorkflowContent(
            content,
            githubApi,
            cutoffTime,
            cooldownHours,
            token
          );

          totalSkipPinning += result.skippedCount;

          if (result.updates.length > 0) {
            const applied = await applyWorkflowUpdates(document, result.updates);
            if (applied) {
              await document.save();
              totalUpdatedFiles++;
              totalUpdatedActions += result.updates.length;
              allUpdates.push(
                ...result.updates.map((update) => ({
                  ...update,
                  filePath: file.fsPath,
                }))
              );
            }
          }

          if (result.cooldownSkips.length > 0) {
            totalCooldownSkips += result.cooldownSkips.length;
            allCooldownSkips.push(...result.cooldownSkips);
          }

          allErrors.push(...result.errors.map((e) => `${file.fsPath}: ${e}`));
        } catch (error) {
          const errorMsg = `Failed to process ${file.fsPath}: ${error}`;
          allErrors.push(errorMsg);
          console.error(errorMsg);
        }
      }

      // Update All is an explicit repository-maintenance action: create or
      // refresh the lockfile after a completed scan even when every pin was
      // already current. Do not create one when every YAML candidate turned out
      // to be non-workflow content (or no files existed), or after cancellation.
      if (!token.isCancellationRequested && workflowFilesScanned > 0) {
        await syncLockfileAfterWorkflowUpdate(context);
      }

      if (allUpdates.length === 0 && allCooldownSkips.length === 0) {
        if (allErrors.length > 0) {
          vscode.window
            .showWarningMessage(
              `No actions were updated. ${allErrors.length} error(s) occurred.`,
              "Show Errors"
            )
            .then((selection) => {
              if (selection === "Show Errors") {
                showErrors(allErrors);
              }
            });
        } else {
          vscode.window.showInformationMessage(
            "No actions needed updating in any workflow file"
          );
        }
        return;
      }

      // Show summary
      let message = `Updated ${totalUpdatedActions} action(s) in ${totalUpdatedFiles} file(s)`;
      if (totalCooldownSkips > 0) {
        message += `, ${totalCooldownSkips} skipped due to cooldown`;
      }
      if (totalSkipPinning > 0) {
        message += `, ${totalSkipPinning} skipped by #skip-pinning`;
      }
      if (totalNotWorkflowLike > 0) {
        message += `, ${totalNotWorkflowLike} skipped as non-workflow YAML`;
      }

      vscode.window
        .showInformationMessage(message, "Show Details")
        .then((selection) => {
          if (selection === "Show Details") {
            showUpdateDetails(allUpdates, allErrors, allCooldownSkips);
          }
        });

      // Show errors if any
      if (allErrors.length > 0) {
        vscode.window
          .showWarningMessage(
            `${allErrors.length} error(s) occurred during update`,
            "Show Errors"
          )
          .then((selection) => {
            if (selection === "Show Errors") {
              showErrors(allErrors);
            }
          });
      }
    }
  );
}

function isLikelyWorkflowFile(content: string): boolean {
  // Check for common workflow patterns
  return (
    content.includes("uses:") &&
    (content.includes("jobs:") || content.includes("on:"))
  );
}

// ── Actions lockfile commands ──────────────────────────────────────────

/**
 * Backwards-compatibility gate: `github-workflow-updater.lockfilesEnabled`
 * (default true). When explicitly false, both lockfile commands decline
 * with a message and the extension behaves exactly as before this feature.
 */
function lockfilesEnabled(): boolean {
  const config = vscode.workspace.getConfiguration("github-workflow-updater");
  if (!isLockfileIntegrationEnabled((key) => config.get(key))) {
    vscode.window.showInformationMessage(
      "Actions lockfile commands are disabled via the 'github-workflow-updater.lockfilesEnabled' setting."
    );
    return false;
  }
  return true;
}

function getRepositoryRoot(): vscode.Uri | undefined {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (workspaceFolder) {
    return workspaceFolder.uri;
  }

  const editor = vscode.window.activeTextEditor;
  if (editor?.document?.uri) {
    // Walk up from the active editor to find a .github/workflows directory.
    let dir = path.dirname(editor.document.uri.fsPath);
    for (let i = 0; i < 5; i++) {
      if (
        vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir)) ===
        undefined
      ) {
        break;
      }
      const candidate = path.join(dir, ".github", "workflows");
      if (fsExistsSync(candidate)) {
        return vscode.Uri.file(dir);
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
    return vscode.Uri.file(path.dirname(editor.document.uri.fsPath));
  }

  return undefined;
}

/** fs.existsSync wrapper, kept trivial for testability. */
function fsExistsSync(target: string): boolean {
  try {
    return require("fs")?.existsSync?.(target) ?? false;
  } catch {
    return false;
  }
}

async function readTextFile(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString("utf8");
  } catch {
    return undefined;
  }
}

let lockfileOutputChannel: vscode.OutputChannel | undefined;

function lockfileLog(message: string): void {
  // Tests without the full VS Code UI surface simply skip diagnostics.
  if (typeof vscode.window.createOutputChannel !== "function") return;
  lockfileOutputChannel ??= vscode.window.createOutputChannel(
    "GitHub Workflow Updater: Lockfiles"
  );
  lockfileOutputChannel.appendLine(
    `${new Date().toISOString()} ${message}`
  );
}

function showLockfileLogs(): void {
  lockfileOutputChannel?.show(true);
}

/** Read origin (or the first remote) without shelling out to git. */
async function readCurrentRepositoryNwo(
  root: vscode.Uri
): Promise<string | undefined> {
  const config = await readTextFile(
    vscode.Uri.joinPath(root, ".git", "config")
  );
  if (config === undefined) return undefined;
  const remotes: { name: string; url: string }[] = [];
  const section = /\[remote\s+"([^"]+)"\]([\s\S]*?)(?=\n\[|$)/g;
  for (let match = section.exec(config); match; match = section.exec(config)) {
    const url = match[2]?.match(/^\s*url\s*=\s*(.+?)\s*$/m)?.[1];
    if (url) remotes.push({ name: match[1]!, url });
  }
  const remote =
    remotes.find(({ name }) => name === "origin") ?? remotes[0];
  if (!remote) return undefined;
  const value = remote.url.trim();
  let pathPart = value;
  try {
    if (value.includes("://")) pathPart = new URL(value).pathname;
    else if (value.includes(":")) pathPart = value.slice(value.indexOf(":") + 1);
  } catch {
    return undefined;
  }
  const parts = pathPart.split("/").filter(Boolean);
  if (parts.length < 2) return undefined;
  const repo = parts.at(-1)!.replace(/\.git$/i, "");
  return `${parts.at(-2)}/${repo}`;
}

interface LocalManifestLookup {
  contents: string | undefined;
  attempted: string[];
}

async function createLocalActionYmlReader(
  root: vscode.Uri,
  sources: readonly WorkflowSource[]
): Promise<(actionPath: string, workflowPath: string) => Promise<string | undefined>> {
  const currentRepository = await readCurrentRepositoryNwo(root);
  const checkoutPaths = new Map<string, string[]>();
  for (const source of sources) {
    checkoutPaths.set(
      source.path,
      WorkflowParser.collectSameRepositoryCheckoutPaths(
        source.content,
        currentRepository
      )
    );
  }

  const manifestCache = new Map<string, Promise<LocalManifestLookup>>();
  const readAt = (actionPath: string): Promise<LocalManifestLookup> => {
    const cached = manifestCache.get(actionPath);
    if (cached !== undefined) return cached;
    const pending = (async (): Promise<LocalManifestLookup> => {
      const parts = actionPath === "" ? [] : actionPath.split("/");
      if (parts.some((part) => part === "." || part === ".." || part === "")) {
        throw new Error(`unsafe local action path: ${actionPath}`);
      }
      const actionDir = vscode.Uri.joinPath(root, ...parts);
      const attempted: string[] = [];
      for (const fileName of ["action.yml", "action.yaml"]) {
        const uri = vscode.Uri.joinPath(actionDir, fileName);
        attempted.push(uri.fsPath);
        const contents = await readTextFile(uri);
        if (contents !== undefined) return { contents, attempted };
      }
      return { contents: undefined, attempted };
    })();
    manifestCache.set(actionPath, pending);
    return pending;
  };

  const lookupCache = new Map<string, Promise<string | undefined>>();
  return (actionPath: string, workflowPath: string) => {
    const key = `${workflowPath}\0${actionPath}`;
    const cached = lookupCache.get(key);
    if (cached !== undefined) return cached;
    const pending = (async () => {
      const actionLabel = actionPath === "" ? "./" : `./${actionPath}`;
      const direct = await readAt(actionPath);
      if (direct.contents !== undefined) return direct.contents;

      const prefixes = (checkoutPaths.get(workflowPath) ?? [])
        .slice()
        .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
      const attempted = [...direct.attempted];
      for (const prefix of prefixes) {
        if (actionPath !== prefix && !actionPath.startsWith(`${prefix}/`)) {
          continue;
        }
        const remapped = actionPath.slice(prefix.length).replace(/^\//, "");
        const resolved = await readAt(remapped);
        attempted.push(...resolved.attempted);
        if (resolved.contents !== undefined) {
          lockfileLog(
            `REMAPPED workflow=${workflowPath} local=${actionLabel} to=./${remapped} reason=same-repository actions/checkout with.path=${prefix}`
          );
          return resolved.contents;
        }
      }

      lockfileLog(
        `UNRESOLVED workflow=${workflowPath} local=${actionLabel} sameRepositoryCheckoutPaths=[${prefixes.join(", ")}] attempted=[${attempted.join(", ")}]`
      );
      return undefined;
    })();
    lookupCache.set(key, pending);
    return pending;
  };
}

/** Repo-relative workflow sources, workspace-rooted. */
async function collectLockfileSources(
  root: vscode.Uri
): Promise<WorkflowSource[]> {
  const files = await findWorkflowUris(root);
  const sources: WorkflowSource[] = [];
  for (const file of files) {
    const content = await readTextFile(file);
    if (
      content === undefined ||
      !WorkflowParser.validateWorkflowSyntax(content).valid
    ) {
      continue;
    }
    if (WorkflowParser.collectUses(content).some(WorkflowParser.isTemplatedUses)) {
      lockfileLog(`SKIPPED template=${file.fsPath} reason=unresolved-template-reference`);
      continue;
    }
    const relative = path.relative(root.fsPath, file.fsPath).split(path.sep).join("/");
    sources.push({ path: relative, content });
  }
  sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sources;
}

/**
 * Composite-action recursion cap for lockfile generation
 * (github-workflow-updater.lockfileMaxDepth, default 10 = the upstream
 * runner's limit). A chain deeper than this fails the update explicitly;
 * raising the value is how a legitimately deeper chain is configured okay.
 */
function lockfileMaxDepth(): number {
  const value = vscode.workspace
    .getConfiguration("github-workflow-updater")
    .get<number>("lockfileMaxDepth");
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 10;
}

/**
 * Post-update hook for `github-workflow-updater.updateLockfileWithWorkflows`
 * (default true): create or refresh .github/workflows/actions.lock so pins
 * stay in sync. Update All invokes this after every completed non-empty scan,
 * even when its pins were already current; single-file updates invoke it after
 * changing a workflow. A lockfile failure never breaks the workflow-update
 * flow that invoked this hook.
 */
async function syncLockfileAfterWorkflowUpdate(
  context: vscode.ExtensionContext
): Promise<void> {
  const config = vscode.workspace.getConfiguration("github-workflow-updater");
  if (
    !lockfilesEnabled() ||
    !isLockfileSyncOnUpdateEnabled((key) => config.get(key))
  ) {
    return;
  }
  const root = getRepositoryRoot();
  if (!root) {
    return;
  }
  try {
    await updateActionsLockfileCommand(context);
  } catch (error) {
    vscode.window.showWarningMessage(
      `Workflows updated, but the actions lockfile sync failed: ${error}`
    );
  }
}

async function updateActionsLockfileCommand(
  context: vscode.ExtensionContext
): Promise<void> {
  if (!lockfilesEnabled()) {
    return;
  }
  const root = getRepositoryRoot();
  if (!root) {
    vscode.window.showErrorMessage(
      "No workspace folder found. Open the repository folder first."
    );
    return;
  }

  const sources = await collectLockfileSources(root);
  if (sources.length === 0) {
    vscode.window.showInformationMessage(
      "No valid workflow files found in the selected folder"
    );
    return;
  }

  const lockUri = vscode.Uri.joinPath(root, LOCKFILE_PATH);
  const existingText = await readTextFile(lockUri);

  let existingParsed: ParsedLockfile | undefined;  if (existingText !== undefined) {
    try {
      existingParsed = readLockfile(existingText);
    } catch (error) {
      if (!isLockfileError(error)) {
        throw error;
      }
      const regenerate = await vscode.window.showWarningMessage(
        `The existing actions.lock is invalid: ${error.message}. Regenerate it from the current workflows?`,
        "Regenerate",
        "Cancel"
      );
      if (regenerate !== "Regenerate") {
        return;
      }
    }
  }

  const { githubToken } = await getTokenAndSettings(context);

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Updating Actions Lockfile",
      cancellable: false,
    },
    async () => {
      try {
        const githubApi = new GitHubApiService(githubToken);
        const client = new FetchGitHubClient({ token: githubToken || undefined });
        const lockfileApi = {
          ...lockfileApiFromClient(client, githubApi),
          readLocalActionYml: await createLocalActionYmlReader(root, sources),
        };
        const maxDepth = lockfileMaxDepth();
        const result = existingParsed
          ? await updateLockfile(existingParsed, sources, lockfileApi, { maxDepth })
          : await buildLockfile(sources, lockfileApi, { maxDepth });

        if (result.errors.length > 0) {
          vscode.window
            .showWarningMessage(
              `Actions lockfile not written: ${result.errors.length} error(s).`,
              "Show Errors",
              "Open Logs"
            )
            .then((selection) => {
              if (selection === "Show Errors") {
                showErrors(result.errors);
              } else if (selection === "Open Logs") {
                showLockfileLogs();
              }
            });
          return;
        }

        await vscode.workspace.fs.writeFile(
          lockUri,
          Buffer.from(result.text, "utf8")
        );

        const parsed = readLockfile(result.text);
        let message = `Actions lockfile written: ${parsed.dependencies.size} pin(s) across ${parsed.workflows.size} workflow(s)`;
        if (result.warnings.length > 0) {
          message += `, ${result.warnings.length} warning(s)`;
          vscode.window
            .showInformationMessage(message, "Show Warnings")
            .then((selection) => {
              if (selection === "Show Warnings") {
                showErrors(result.warnings);
              }
            });
        } else {
          vscode.window.showInformationMessage(message);
        }
      } catch (error) {
        if (isMaxDepthExceededError(error)) {
          vscode.window
            .showErrorMessage(
              `Actions lockfile not written: composite-action chain exceeded the ` +
                `depth limit (${error.maxDepth}); unexpanded: ${error.frontierPins.join(", ")}. ` +
                `If this chain is expected, raise ` +
                `'github-workflow-updater.lockfileMaxDepth' (currently ${lockfileMaxDepth()}) ` +
                `in your settings.`,
              "Open Settings"
            )
            .then((selection) => {
              if (selection === "Open Settings") {
                vscode.commands.executeCommand(
                  "workbench.action.openSettings",
                  "github-workflow-updater.lockfileMaxDepth"
                );
              }
            });
          return;
        }
        vscode.window.showErrorMessage(`Failed to update actions lockfile: ${error}`);
      }
    }
  );
}

async function verifyActionsLockfileCommand(
  context: vscode.ExtensionContext
): Promise<void> {
  if (!lockfilesEnabled()) {
    return;
  }
  const root = getRepositoryRoot();
  if (!root) {
    vscode.window.showErrorMessage(
      "No workspace folder found. Open the repository folder first."
    );
    return;
  }

  const lockUri = vscode.Uri.joinPath(root, LOCKFILE_PATH);
  const lockText = await readTextFile(lockUri);
  if (lockText === undefined) {
    vscode.window.showInformationMessage(
      "No actions.lock found. Run 'GitHub Workflow Updater: Update Actions Lockfile' to create one."
    );
    return;
  }

  const sources = await collectLockfileSources(root);
  const { githubToken } = await getTokenAndSettings(context);

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Verifying Actions Lockfile",
      cancellable: false,
    },
    async () => {
      try {
        const offline = await verifyLockfileCoverage(
          lockText,
          sources,
          await createLocalActionYmlReader(root, sources)
        );
        const findings: Array<VerifyLocalFinding | VerifyPinsFinding> = [...offline.coverage];

        if (githubToken) {
          const online = await verifyLockfilePins(lockText, githubToken);
          for (const finding of online.pins) {
            findings.push(finding);
          }
        }

        const errors = findings.filter((f) => f.severity === "error");
        const warnings = findings.filter((f) => f.severity !== "error");

        if (findings.length === 0) {
          vscode.window.showInformationMessage(
            "Actions lockfile OK: full coverage" +
              (githubToken ? ", all pinned commits match their refs" : "")
          );
          return;
        }

        const sections = ["# Actions Lockfile Verification", ""];
        if (errors.length > 0) {
          sections.push(`## Errors (${errors.length})`);
          for (const finding of errors) {
            sections.push(formatFindingLine(finding));
          }
          sections.push("");
        }
        if (warnings.length > 0) {
          sections.push(`## Warnings (${warnings.length})`);
          for (const finding of warnings) {
            sections.push(formatFindingLine(finding));
          }
          sections.push("");
        }
        if (!githubToken) {
          sections.push(
            "_Offline mode only: configure a GitHub token to also verify pinned commits against their refs._"
          );
        }
        const content = sections.join("\n");
        vscode.workspace
          .openTextDocument({ content, language: "markdown" })
          .then((doc) => vscode.window.showTextDocument(doc));

        vscode.window.showWarningMessage(
          `Actions lockfile verification: ${errors.length} error(s), ${warnings.length} warning(s)`
        );
      } catch (error) {
        if (isLockfileError(error)) {
          vscode.window.showErrorMessage(`Invalid actions.lock: ${error.message}`);
        } else {
          vscode.window.showErrorMessage(`Failed to verify actions lockfile: ${error}`);
        }
      }
    }
  );
}

function formatFindingLine(finding: { message: string; remediation?: string; workflowPath?: string; pinKey?: string }): string {
  const where = finding.workflowPath
    ? ` (${finding.workflowPath})`
    : finding.pinKey
      ? ` (${finding.pinKey})`
      : "";
  const remediation = finding.remediation ? ` — _${finding.remediation}_` : "";
  return `- ${finding.message}${where}${remediation}`;
}

function showUpdateDetails(
  updates: UpdateResult[],
  errors: string[],
  cooldownSkips: CooldownSkip[]
): void {
  const sections: string[] = ["# GitHub Workflow Update Summary", ""];

  if (updates.length > 0) {
    sections.push(
      "## Updated Actions",
      ...updates.map((update) => {
        const isTaggedVersion = update.newVersion.match(/^v?\d+\.\d+\.\d+/);
        let link = "";

        if (isTaggedVersion) {
          // Link to release notes
          link = `https://github.com/${update.repository}/releases/tag/${update.newVersion}`;
        } else {
          // Link to commit
          link = `https://github.com/${update.repository}/commit/${update.newCommit}`;
        }

        const location = update.filePath
          ? `${path.basename(update.filePath)} → `
          : "";

        return `- **${location}${update.repository}**: ${update.oldVersion} → ${
          update.newVersion
        } ([View ${isTaggedVersion ? "Release" : "Commit"}](${link}))`;
      }),
      ""
    );
  }

  if (cooldownSkips.length > 0) {
    sections.push(
      "## Skipped Due to Cooldown",
      ...cooldownSkips.map((skip) => {
        const dateStr = skip.publishedAt
          ? skip.publishedAt.toISOString().replace("T", " ").slice(0, 19)
          : "unknown";
        return `- **${skip.repository}**: Latest version ${skip.latestVersion}${
          dateStr !== "unknown" ? ` published at ${dateStr}` : ""
        } (within ${skip.cooldownHours}h cooldown)`;
      }),
      ""
    );
  }

  if (errors.length > 0) {
    sections.push("## Errors", ...errors.map((error) => `- ${error}`));
  }

  const content = sections.join("\n");

  vscode.workspace
    .openTextDocument({
      content,
      language: "markdown",
    })
    .then((doc) => {
      vscode.window.showTextDocument(doc);
    });
}

function showErrors(errors: string[]): void {
  const content = [
    "# GitHub Workflow Update Errors",
    "",
    ...errors.map((error) => `- ${error}`),
  ].join("\n");

  vscode.workspace
    .openTextDocument({
      content,
      language: "markdown",
    })
    .then((doc) => {
      vscode.window.showTextDocument(doc);
    });
}

async function getStoredToken(
  context: vscode.ExtensionContext
): Promise<string> {
  try {
    const token = await context.secrets.get("githubToken");
    return token || "";
  } catch (error) {
    console.error("Failed to retrieve token from secret storage:", error);
    return "";
    }
}

async function setStoredToken(
  context: vscode.ExtensionContext,
  token: string
): Promise<void> {
  try {
    if (token) {
      await context.secrets.store("githubToken", token);
    } else {
      await context.secrets.delete("githubToken");
    }
  } catch (error) {
    console.error("Failed to store token in secret storage:", error);
    throw error;
  }
}

async function configureToken(context: vscode.ExtensionContext): Promise<void> {
  const currentToken = await getStoredToken(context);

  const inputBox = vscode.window.createInputBox();
  inputBox.title = "Configure GitHub Token";
  inputBox.placeholder = "Enter your GitHub Personal Access Token";
  inputBox.password = true;
  inputBox.value = currentToken;
  inputBox.prompt = "Leave empty to clear the token";

  inputBox.onDidAccept(async () => {
    const token = inputBox.value.trim();
    try {
      await setStoredToken(context, token);
      if (token) {
        vscode.window.showInformationMessage(
          "GitHub token configured successfully"
        );
      } else {
        vscode.window.showInformationMessage("GitHub token cleared");
      }
    } catch (error) {
      vscode.window.showErrorMessage(`Failed to configure token: ${error}`);
    }
    inputBox.dispose();
  });

  inputBox.onDidHide(() => {
    inputBox.dispose();
  });

  inputBox.show();
}

async function migrateTokenToSecretStorage(
  context: vscode.ExtensionContext
): Promise<void> {
  try {
    // Check if token is already in secret storage
    const existingSecret = await context.secrets.get("githubToken");
    if (existingSecret) {
      // Already migrated
      return;
    }

    // Check if token exists in old configuration
    const config = vscode.workspace.getConfiguration("github-workflow-updater");
    const oldToken = config.get<string>("githubToken", "");

    if (oldToken && oldToken.trim()) {
      // Migrate to secret storage
      await context.secrets.store("githubToken", oldToken);

      // Remove from configuration
      await config.update(
        "githubToken",
        undefined,
        vscode.ConfigurationTarget.Global
      );
      if (vscode.workspace.workspaceFolders) {
        await config.update(
          "githubToken",
          undefined,
          vscode.ConfigurationTarget.Workspace
        );
      }

      console.log(
        "Successfully migrated GitHub token from configuration to secret storage"
      );
    }
  } catch (error) {
    console.error("Failed to migrate token to secret storage:", error);
  }
}

export {
  getCurrentFolder,
  findWorkflowFiles,
  findWorkflowUris,
  isWorkflowFileForFolder,
  collectLockfileSources,
  createLocalActionYmlReader,
  processWorkflowContent,
  applyWorkflowUpdates,
};

export function deactivate() {}
