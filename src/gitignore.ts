import ignore = require("ignore");

export interface GitIgnoreFile {
  /** Repository-relative directory containing the .gitignore, POSIX separators. */
  directory: string;
  content: string;
}

interface IgnoreRules {
  directory: string;
  depth: number;
  ignorecase: boolean;
  content: string;
  directMatchers: Map<string, ignore.Ignore>;
}

function directoryDepth(directory: string): number {
  return directory === "" ? 0 : directory.split("/").length;
}

/**
 * Applies the precedence rules of a hierarchy of .gitignore files. Rules in a
 * deeper file override shallower rules, but cannot re-include a file when one
 * of its parent directories remains ignored.
 */
export class GitIgnoreMatcher {
  private readonly rules: IgnoreRules[];

  constructor(files: GitIgnoreFile[]) {
    this.rules = files
      .map(({ directory, content }) => ({
        directory,
        depth: directoryDepth(directory),
        // This matches Git's default core.ignoreCase on the usual file systems
        // for each platform. Remote extension hosts use their own OS.
        ignorecase: process.platform !== "linux",
        content,
        directMatchers: new Map<string, ignore.Ignore>(),
      }))
      .sort((a, b) => a.depth - b.depth);
  }

  ignores(relativePath: string): boolean {
    const parts = relativePath.split("/");

    // A pattern cannot re-include a file if a parent directory is excluded.
    // Test parents without rules from those parents' own .gitignore files:
    // those rules apply to their contents, not to the directories themselves.
    for (let length = 1; length < parts.length; length++) {
      const parent = parts.slice(0, length).join("/");
      if (this.test(parent, true, length - 1)) {
        return true;
      }
    }

    return this.test(relativePath, false, parts.length - 1);
  }

  private test(
    relativePath: string,
    isDirectory: boolean,
    parentDepth: number
  ): boolean {
    let ignored = false;

    for (const rules of this.rules) {
      const { directory, depth } = rules;
      if (depth > parentDepth) {
        continue;
      }
      if (
        directory !== "" &&
        relativePath !== directory &&
        !relativePath.startsWith(`${directory}/`)
      ) {
        continue;
      }

      const pathFromRules = directory === ""
        ? relativePath
        : relativePath.slice(directory.length + 1);
      if (pathFromRules === "") {
        continue;
      }

      const matcher = this.directMatcher(rules, pathFromRules);
      const result = matcher.test(
        isDirectory ? `${pathFromRules}/` : pathFromRules
      );
      if (result.ignored) {
        ignored = true;
      } else if (result.unignored) {
        ignored = false;
      }
    }

    return ignored;
  }

  /**
   * `ignore.test()` includes exclusions inherited from parent directories.
   * Those parents are already tested across the complete hierarchy above.
   * Append literal parent negations to a cached clone so this test reports
   * only rules which match the target itself. For example, after a deeper
   * file re-includes `generated/`, `generated/*` must not keep excluding all
   * of its descendants, whereas a direct `generated/**` match still must.
   */
  private directMatcher(rules: IgnoreRules, pathFromRules: string): ignore.Ignore {
    const parents = pathFromRules.split("/").slice(0, -1);
    const cacheKey = parents.join("/");
    const cached = rules.directMatchers.get(cacheKey);
    if (cached) {
      return cached;
    }

    const matcher = ignore({ ignorecase: rules.ignorecase }).add(rules.content);
    for (let length = 1; length <= parents.length; length++) {
      const parent = parents.slice(0, length).join("/");
      const literal = parent
        .split("/")
        .map((part) => part.replace(/[\\*?\[\]#! ]/g, "\\$&"))
        .join("/");
      matcher.add(`!${literal}/`);
    }
    rules.directMatchers.set(cacheKey, matcher);
    return matcher;
  }
}
