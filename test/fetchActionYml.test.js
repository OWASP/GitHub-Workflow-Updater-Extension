const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("node:https");

const { GitHubApiService } = require("../out/githubApi");

// Snapshot the transport before any stub replaces it.
const originalGet = https.get;

/**
 * Stub https.get at the module level: route responses from a table of
 * { url -> { status, body } } plus capture request headers.
 */
function stubHttps(responses) {
  const seen = [];
  https.get = (url, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    seen.push({ url, options: options || {} });
    const match = Object.entries(responses).find(([prefix]) =>
      String(url).startsWith(prefix)
    );
    const res = {
      statusCode: match ? match[1].status : 404,
      on(event, handler) {
        if (event === "data" && match && match[1].body) {
          handler(Buffer.from(match[1].body));
          match[1].body = ""; // single-shot
        }
        if (event === "end") handler();
        if (event === "error" && match && match[1].error) handler(match[1].error);
      },
      resume() {},
      destroy() {},
    };
    const req = {
      on() {},
      destroy() {},
    };
    if (match && match[1].destroy) req.destroy();
    // Deliver asynchronously.
    setImmediate(() => callback(res));
    return req;
  };
  return {
    seen,
    restore() {
      // Restore the original captured at module load.
      https.get = originalGet;
    },
  };
}


test("fetchActionYml returns raw text at a ref with raw Accept header", async () => {
  const stub = stubHttps({
    "https://api.github.com/repos/actions/checkout/action.yml": {
      status: 200,
      body: "name: checkout\nruns:\n  using: node20\n",
    },
  });
  try {
    const api = new GitHubApiService("t0k");
    const text = await api.fetchActionYml("actions/checkout", "abc123");
    assert.equal(text, "name: checkout\nruns:\n  using: node20\n");
    const request = stub.seen[0];
    assert.match(request.url, /action\.yml\?ref=/);
    assert.equal(request.options.headers.Accept, "application/vnd.github.raw+json");
  } finally {
    stub.restore();
  }
});

test("fetchActionYml falls back to action.yaml; 404 both -> undefined", async () => {
  const stub = stubHttps({});
  try {
    const api = new GitHubApiService();
    assert.equal(await api.fetchActionYml("ghost/repo", "v1"), undefined);
    assert.equal(stub.seen.length, 2, "both paths tried");
  } finally {
    stub.restore();
  }
});

test("fetchActionYml enforces the 1 MiB cap", async () => {
  const big = "x".repeat((1 << 20) + 10);
  const stub = stubHttps({
    "https://api.github.com/repos/big/repo/action.yml": { status: 200, body: big },
  });
  try {
    const api = new GitHubApiService();
    assert.equal(await api.fetchActionYml("big/repo", "v1"), undefined);
  } finally {
    stub.restore();
  }
});

test("findTagForCommit peels annotated tags when the direct sha misses", async () => {
  // Page 1 of /tags lists the TAG OBJECT sha for annotated tags (v9.0.0's
  // listed sha != the commit); git/refs/tags/v9.0.0 peels to the commit.
  const COMMIT = "c".repeat(40);
  const TAGOBJ = "t".repeat(40);
  const reqs = [];
  https.get = (url, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    reqs.push(String(url));
    const respond = (status, body) => {
      const res = {
        statusCode: status,
        on(event, handler) {
          if (event === "data" && body) {
            handler(Buffer.from(JSON.stringify(body)));
            body = undefined;
          }
          if (event === "end") handler();
        },
        resume() {},
      };
      setImmediate(() => callback(res));
      return res;
    };
    const req = { on() {}, destroy() {} };
    if (url.includes("/tags?")) {
      respond(200, [{ name: "v9.0.0", commit: { sha: TAGOBJ } }, { name: "v8.0.0", commit: { sha: "8".repeat(40) } }]);
    } else if (url.endsWith("/git/refs/tags/v9.0.0")) {
      setImmediate(() => callback({ statusCode: 200, on(e, h) { if (e === "data") h(Buffer.from(JSON.stringify({ object: { type: "tag", sha: TAGOBJ, url: "https://api.github.com/repos/x/y/git/tags/" + TAGOBJ } }))); if (e === "end") h(); }, resume() {} }));
    } else if (url.endsWith("/git/tags/" + TAGOBJ)) {
      setImmediate(() => callback({ statusCode: 200, on(e, h) { if (e === "data") h(Buffer.from(JSON.stringify({ object: { type: "commit", sha: COMMIT } }))); if (e === "end") h(); }, resume() {} }));
    } else {
      setImmediate(() => callback({ statusCode: 404, on(e, h) { if (e === "end") h(); }, resume() {} }));
    }
    return req;
  };
  try {
    const api = new GitHubApiService("");
    const tag = await api.findTagForCommit("x/y", COMMIT, 100, 5);
    assert.equal(tag, "v9.0.0");
    assert.ok(reqs.some((u) => u.includes("/git/refs/tags/v9.0.0")), "peel ref fetched");
  } finally {
    https.get = originalGet;
  }
});

test("findTagForCommit stops peeling after the bound without a match", async () => {
  const reqs = [];
  https.get = (url, options, callback) => {
    reqs.push(String(url));
    setImmediate(() =>
      callback({
        statusCode: 200,
        on(e, h) {
          if (e === "data") h(Buffer.from(JSON.stringify(
            url.includes("/tags?")
              ? Array.from({ length: 3 }, (_, i) => ({ name: `t${i}`, commit: { sha: "a".repeat(40) } }))
              : { object: { type: "commit", sha: "a".repeat(40) } }
          )));
          if (e === "end") h();
        },
        resume() {},
      })
    );
    return { on() {}, destroy() {} };
  };
  try {
    const api = new GitHubApiService("");
    const tag = await api.findTagForCommit("x/y", "b".repeat(40), 100, 2);
    assert.equal(tag, undefined);
    const peels = reqs.filter((u) => u.includes("/git/refs/tags/")).length;
    assert.ok(peels <= 2, `peel bound respected (${peels})`);
  } finally {
    https.get = originalGet;
  }
});
