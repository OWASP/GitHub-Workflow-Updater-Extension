import * as https from 'https';
import * as semver from 'semver';

export interface GitHubTag {
    name: string;
    commit: {
        sha: string;
    };
}

export interface GitHubRelease {
    tag_name: string;
    target_commitish: string;
    prerelease: boolean;
    published_at: string;
}

export interface ActionUpdate {
    currentVersion: string;
    latestVersion: string;
    latestCommit: string;
    repository: string;
    publishedAt: Date | null;
    withinCooldown?: boolean;
}

export class GitHubApiService {
    private token: string;
    private cache: Map<string, any> = new Map();
    private versionCache: Map<string, ActionUpdate | null> = new Map();

    constructor(token: string = '') {
        this.token = token;
    }

    private async makeRequest(url: string): Promise<any> {
        if (this.cache.has(url)) {
            return this.cache.get(url);
        }

        const result = await new Promise((resolve, reject) => {
            const options = {
                headers: {
                    'User-Agent': 'GitHub-Workflow-Updater-VSCode',
                    'Accept': 'application/vnd.github.v3+json',
                    ...(this.token && { 'Authorization': `token ${this.token}` })
                }
            };

            https.get(url, options, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    if (res.statusCode === 200) {
                        try {
                            resolve(JSON.parse(data));
                        } catch (error) {
                            reject(new Error(`Failed to parse JSON: ${error}`));
                        }
                    } else {
                        reject(new Error(`GitHub API error: ${res.statusCode} - ${data}`));
                    }
                });
            }).on('error', reject);
        });

        this.cache.set(url, result);
        return result;
    }

    async getLatestActionVersion(repository: string, cutoffDate?: Date): Promise<ActionUpdate | null> {
        const cacheKey = `${repository}#${cutoffDate?.toISOString() || 'none'}`;
        if (this.versionCache.has(cacheKey)) {
            return this.versionCache.get(cacheKey)!;
        }

        const result = await (async (): Promise<ActionUpdate | null> => {
            try {
                // First try to get releases (official releases)
            const releases = await this.getReleases(repository);
            const validReleases = this.getSortedSemverReleases(releases);
            if (validReleases.length > 0) {
                if (cutoffDate) {
                    for (const release of validReleases) {
                        const publishedAt = new Date(release.published_at);
                        if (publishedAt <= cutoffDate) {
                            return {
                                currentVersion: '',
                                latestVersion: release.tag_name,
                                latestCommit: await this.getCommitForTag(repository, release.tag_name),
                                repository,
                                publishedAt
                            };
                        }
                    }
                    // All valid releases are too new
                    const latestRelease = validReleases[0];
                    return {
                        currentVersion: '',
                        latestVersion: latestRelease.tag_name,
                        latestCommit: '',
                        repository,
                        publishedAt: new Date(latestRelease.published_at),
                        withinCooldown: true
                    };
                } else {
                    const latestRelease = validReleases[0];
                    const publishedAt = new Date(latestRelease.published_at);
                    return {
                        currentVersion: '',
                        latestVersion: latestRelease.tag_name,
                        latestCommit: await this.getCommitForTag(repository, latestRelease.tag_name),
                        repository,
                        publishedAt
                    };
                }
            }

            // Fallback to tags
            const tags = await this.getTags(repository);
            const validTags = this.getSortedSemverTags(tags);
            if (validTags.length > 0) {
                if (cutoffDate) {
                    for (const tag of validTags) {
                        const commitDate = await this.getCommitDate(repository, tag.commit.sha);
                        if (commitDate === null) {
                            // Release date unknown: the soak period cannot be
                            // certified for this candidate. Skip it the same
                            // way as "too new" instead of silently defeating
                            // the cooldown.
                            return {
                                currentVersion: '',
                                latestVersion: tag.name,
                                latestCommit: tag.commit.sha,
                                repository,
                                publishedAt: null,
                                withinCooldown: true
                            };
                        }
                        if (commitDate <= cutoffDate) {
                            return {
                                currentVersion: '',
                                latestVersion: tag.name,
                                latestCommit: tag.commit.sha,
                                repository,
                                publishedAt: commitDate
                            };
                        }
                    }
                    // All semver tags are too new
                    const latestTag = validTags[0];
                    const commitDate = await this.getCommitDate(repository, latestTag.commit.sha);
                    return {
                        currentVersion: '',
                        latestVersion: latestTag.name,
                        latestCommit: latestTag.commit.sha,
                        repository,
                        publishedAt: commitDate || new Date(),
                        withinCooldown: true
                    };
                } else {
                    const latestTag = validTags[0];
                    return {
                        currentVersion: '',
                        latestVersion: latestTag.name,
                        latestCommit: latestTag.commit.sha,
                        repository,
                        publishedAt: null
                    };
                }
            }

            // If no semver tags, use most recent tag
            if (tags.length > 0) {
                if (cutoffDate) {
                    for (const tag of tags) {
                        const commitDate = await this.getCommitDate(repository, tag.commit.sha);
                        if (commitDate === null) {
                            // Same as the semver-tag path above: an unknown
                            // release date must not silently defeat the
                            // cooldown.
                            return {
                                currentVersion: '',
                                latestVersion: tag.name,
                                latestCommit: tag.commit.sha,
                                repository,
                                publishedAt: null,
                                withinCooldown: true
                            };
                        }
                        if (commitDate <= cutoffDate) {
                            return {
                                currentVersion: '',
                                latestVersion: tag.name,
                                latestCommit: tag.commit.sha,
                                repository,
                                publishedAt: commitDate
                            };
                        }
                    }
                    // All tags are too new
                    const mostRecentTag = tags[0];
                    const commitDate = await this.getCommitDate(repository, mostRecentTag.commit.sha);
                    return {
                        currentVersion: '',
                        latestVersion: mostRecentTag.name,
                        latestCommit: mostRecentTag.commit.sha,
                        repository,
                        publishedAt: commitDate || new Date(),
                        withinCooldown: true
                    };
                } else {
                    const mostRecentTag = tags[0];
                    return {
                        currentVersion: '',
                        latestVersion: mostRecentTag.name,
                        latestCommit: mostRecentTag.commit.sha,
                        repository,
                        publishedAt: null
                    };
                }
            }

            // Final fallback: get latest commit from default branch
            const defaultBranch = await this.getDefaultBranch(repository);
            if (cutoffDate) {
                const commit = await this.getLatestCommitBefore(repository, defaultBranch, cutoffDate);
                if (commit) {
                    return {
                        currentVersion: '',
                        latestVersion: defaultBranch,
                        latestCommit: commit.sha,
                        repository,
                        publishedAt: commit.date
                    };
                }
                // No commit old enough found - report cooldown skip
                const latestCommit = await this.getLatestCommit(repository, defaultBranch);
                return {
                    currentVersion: '',
                    latestVersion: defaultBranch,
                    latestCommit: latestCommit.sha,
                    repository,
                    publishedAt: latestCommit.date,
                    withinCooldown: true
                };
            } else {
                const latestCommit = await this.getLatestCommit(repository, defaultBranch);
                return {
                    currentVersion: '',
                    latestVersion: defaultBranch,
                    latestCommit: latestCommit.sha,
                    repository,
                    publishedAt: latestCommit.date
                };
            }

        } catch (error) {
            throw new Error(`Failed to get latest version for ${repository}: ${error}`);
        }
        })();

        this.versionCache.set(cacheKey, result);
        return result;
    }

    private async getReleases(repository: string): Promise<GitHubRelease[]> {
        const url = `https://api.github.com/repos/${repository}/releases`;
        return await this.makeRequest(url);
    }

    private async getTags(repository: string): Promise<GitHubTag[]> {
        const url = `https://api.github.com/repos/${repository}/tags`;
        return await this.makeRequest(url);
    }

    private async getCommitForTag(repository: string, tagName: string): Promise<string> {
        const url = `https://api.github.com/repos/${repository}/git/refs/tags/${tagName}`;
        try {
            const tagRef = await this.makeRequest(url);
            // For annotated tags, we need to get the commit the tag points to
            if (tagRef.object.type === 'tag') {
                const tagObject = await this.makeRequest(tagRef.object.url);
                return tagObject.object.sha;
            }
            return tagRef.object.sha;
        } catch {
            // Fallback: try to get commit directly from tags API
            const tags = await this.getTags(repository);
            const tag = tags.find(t => t.name === tagName);
            return tag?.commit.sha || '';
        }
    }

    private async getDefaultBranch(repository: string): Promise<string> {
        const url = `https://api.github.com/repos/${repository}`;
        const repo = await this.makeRequest(url);
        return repo.default_branch || 'main';
    }

    private async getLatestCommit(repository: string, branch: string): Promise<{ sha: string; date: Date }> {
        const url = `https://api.github.com/repos/${repository}/commits/${branch}`;
        const commit = await this.makeRequest(url);
        return {
            sha: commit.sha,
            date: new Date(commit.commit?.committer?.date || commit.commit?.author?.date)
        };
    }

    private async getCommitDate(repository: string, sha: string): Promise<Date | null> {
        const url = `https://api.github.com/repos/${repository}/commits/${sha}`;
        try {
            const commit = await this.makeRequest(url);
            return new Date(commit.commit?.committer?.date || commit.commit?.author?.date);
        } catch {
            return null;
        }
    }

    private async getLatestCommitBefore(repository: string, branch: string, cutoffDate: Date): Promise<{ sha: string; date: Date } | null> {
        const url = `https://api.github.com/repos/${repository}/commits?sha=${encodeURIComponent(branch)}&per_page=1&until=${encodeURIComponent(cutoffDate.toISOString())}`;
        const commits = await this.makeRequest(url);
        if (!Array.isArray(commits) || commits.length === 0) {
            return null;
        }
        const commit = commits[0];
        const date = new Date(commit.commit?.committer?.date || commit.commit?.author?.date);
        if (date > cutoffDate) {
            return null;
        }
        return { sha: commit.sha, date };
    }

    private getSortedSemverReleases(releases: GitHubRelease[]): GitHubRelease[] {
        return releases
            .filter(release => !release.prerelease)
            .filter(release => semver.valid(release.tag_name))
            .sort((a, b) => semver.rcompare(a.tag_name, b.tag_name));
    }

    private getSortedSemverTags(tags: GitHubTag[]): GitHubTag[] {
        return tags
            .filter(tag => semver.valid(tag.name))
            .sort((a, b) => semver.rcompare(a.name, b.name));
    }

    // ── Lockfile support ────────────────────────────────────────────────────

    /**
     * Numeric identity of a repository: the host-specific owner and repo IDs
     * that the actions.lock schema records under owner_id/repo_id. IDs are
     * stable across renames, which is what makes them useful for detecting
     * repository transfers.
     */
    async getRepositoryIdentity(repository: string): Promise<{ ownerId: number; repoId: number } | undefined> {
        const url = `https://api.github.com/repos/${repository}`;
        try {
            const repo = await this.makeRequest(url);
            if (typeof repo?.owner?.id !== 'number' || typeof repo?.id !== 'number') {
                return undefined;
            }
            return { ownerId: repo.owner.id, repoId: repo.id };
        } catch (error) {
            console.error(`Failed to get repository identity for ${repository}: ${error}`);
            return undefined;
        }
    }

    /**
     * The commit a tag resolves to, peeling annotated tag objects one level
     * (the same logic getCommitForTag already used, now public).
     */
    async resolveTagCommit(repository: string, tagName: string): Promise<string | undefined> {
        try {
            return (await this.getCommitForTag(repository, tagName)) || undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * The current commit of a branch.
     */
    async resolveBranchCommit(repository: string, branch: string): Promise<string | undefined> {
        const url = `https://api.github.com/repos/${repository}/git/refs/heads/${encodeURIComponent(branch)}`;
        try {
            const ref = await this.makeRequest(url);
            return ref?.object?.type === 'commit' ? ref.object.sha : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * Find a tag whose commit equals `sha`. Scans up to `maxTags` tags
     * (paged 100 at a time). Returns the first matching tag name.
     *
     * Pass 1 compares commit SHAs directly. Annotated tags, however, list the
     * TAG OBJECT's sha on this endpoint — so on a miss, pass 2 peels the
     * newest candidates through git/refs (the same peel solveTagCommit uses,
     * bounded by `maxPeels`) before giving up and letting the caller record
     * the SHA itself.
     */
    async findTagForCommit(repository: string, sha: string, maxTags = 300, maxPeels = 25): Promise<string | undefined> {
        const lower = sha.toLowerCase();
        let peeled = 0;
        for (let page = 1; page * 100 <= maxTags + 100; page++) {
            const url = `https://api.github.com/repos/${repository}/tags?per_page=100&page=${page}`;
            let tags: GitHubTag[];
            try {
                tags = await this.makeRequest(url);
            } catch {
                return undefined;
            }
            if (!Array.isArray(tags) || tags.length === 0) {
                return undefined;
            }
            for (const tag of tags) {
                if (tag?.commit?.sha?.toLowerCase() === lower) {
                    return tag.name;
                }
            }
            if (page === 1) {
                // Pass 2, once per repo: peel annotated-tag candidates (their
                // listed sha is the tag object, not the commit).
                for (const tag of tags) {
                    if (peeled >= maxPeels || !tag?.name) {
                        break;
                    }
                    try {
                        const commit = await this.getCommitForTag(repository, tag.name);
                        peeled++;
                        if (commit && commit.toLowerCase() === lower) {
                            return tag.name;
                        }
                    } catch {
                        // skip candidate on transport failure
                    }
                }
            }
            if (tags.length < 100) {
                return undefined;
            }
        }
        return undefined;
    }

    /**
     * Fetch an action.yml/action.yaml file at a commit/ref, as raw text.
     * Mirrors the library's LockfileResolver.fetchActionYml contract:
     * undefined = not found; enforces the 1 MiB cap the lockfile spec uses.
     */
    async fetchActionYml(repository: string, ref: string): Promise<string | undefined> {
        const primary = await this.makeRawRequest(
            `https://api.github.com/repos/${repository}/action.yml?ref=${encodeURIComponent(ref)}`
        );
        if (primary !== undefined) {
            return primary;
        }
        return this.makeRawRequest(
            `https://api.github.com/repos/${repository}/action.yaml?ref=${encodeURIComponent(ref)}`
        );
    }

    /** GET returning decoded raw body text (contents API, raw media type). */
    private async makeRawRequest(url: string): Promise<string | undefined> {
        const result = await new Promise<string | undefined>((resolve, reject) => {
            const options = {
                headers: {
                    'User-Agent': 'GitHub-Workflow-Updater-VSCode',
                    'Accept': 'application/vnd.github.raw+json',
                    ...(this.token ? { 'Authorization': `token ${this.token}` } : {}),
                },
                timeout: 10000,
            } as https.RequestOptions;
            const req = https.get(url, options, (res) => {
                if (res.statusCode !== 200) {
                    res.resume();
                    resolve(undefined);
                    return;
                }
                const chunks: Buffer[] = [];
                let size = 0;
                res.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > this.maxActionMetaBytes) {
                        req.destroy();
                        resolve(undefined);
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                res.on('error', reject);
            });
            req.on('error', reject);
        });
        return result;
    }

    private readonly maxActionMetaBytes = 1 << 20;

    /**
     * Find a branch whose HEAD equals `sha` (GitHub's branches-where-head API).
     * Note this can miss branches where the commit is in history but not HEAD.
     */
    async findBranchForCommit(repository: string, sha: string): Promise<string | undefined> {
        const url = `https://api.github.com/repos/${repository}/commits/${encodeURIComponent(sha)}/branches-where-head`;
        try {
            const branches = await this.makeRequest(url);
            if (Array.isArray(branches) && branches.length > 0 && typeof branches[0]?.name === 'string') {
                return branches[0].name;
            }
            return undefined;
        } catch {
            return undefined;
        }
    }
}