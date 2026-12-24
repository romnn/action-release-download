import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseGithubRepo, Repo } from "action-get-release";

describe("github", () => {
  it.each([
    // Plain names
    ["some-user/some-repo", "some-user", "some-repo"],
    ["  some-user/some-repo\n", "some-user", "some-repo"],
    ["Some_User2/some.repo-2", "Some_User2", "some.repo-2"],
    ["123/.github", "123", ".github"],
    ["some-user/some-repo.git", "some-user", "some-repo"],
    // Longer paths
    ["some-user/some-repo/branch/main", "some-user", "some-repo"],
    ["some-user/some-repo/releases/tag/v1.2.3", "some-user", "some-repo"],
    [
      "some-user/some-repo/releases/download/v1.0.0/asset.zip",
      "some-user",
      "some-repo",
    ],
    ["some-user/some-repo?tab=readme#usage", "some-user", "some-repo"],
    // URLs
    ["https://github.com/some-user/some-repo", "some-user", "some-repo"],
    ["  https://github.com/some-user/some-repo", "some-user", "some-repo"],
    [
      "https://github.com/some-user/some-repo/releases/tag/v0.0.39",
      "some-user",
      "some-repo",
    ],
    [
      "https://github.com/some-user/some-repo/tree/v2.0.0",
      "some-user",
      "some-repo",
    ],
    [
      "git+https://github.com/some-user/some-repo.git",
      "some-user",
      "some-repo",
    ],
    [
      "ssh://git@github.com:22/some-user/some-repo.git",
      "some-user",
      "some-repo",
    ],
    [
      "https://some-user:secret@github.example.com:8443/some-user/some-repo",
      "some-user",
      "some-repo",
    ],
    ["http://localhost:8080/some-user/some-repo", "some-user", "some-repo"],
    // Hosts without a scheme
    ["github.com/some-user/some-repo", "some-user", "some-repo"],
    ["github.example.com:8443/some-user/some-repo", "some-user", "some-repo"],
    // Git remotes
    ["git@github.com:some-user/some-repo.git", "some-user", "some-repo"],
    ["git@github.com:123/some-repo", "123", "some-repo"],
  ])("reads %j", (input, owner, repo) => {
    expect(parseGithubRepo(input)).toEqual({ owner, repo });
  });

  it.each([
    // No owner or no name
    "",
    "some-repo",
    "some-user/",
    "/some-repo",
    "https://github.com/some-user",
    // An empty segment must not make the next one the owner or the name.
    "some-user//some-repo",
    "/some-repo/tree/main",
    "https://github.com/some-user//releases/tag/v1",
    "https://github.com//some-repo/releases",
    "https:///some-user/some-repo/releases",
    // Names GitHub does not allow
    "some-user/.",
    "some-user/..",
    "some-user/.git",
    "some-user/some-repo.git.git",
    "some-user/some-repo@v1",
    "some-user/söme-repo",
    "some.user/some-repo",
    // More than one line or word
    "some-user/some-repo\nother-user/other-repo",
    "some-user/some-repo other-user/other-repo",
    // After a colon, digits can be a port or an owner.
    "git@github.com:22/some-user/some-repo.git",
    "github.example.com:8443/some-user",
    "localhost:8080/some-user/some-repo",
    "ssh://git@github.com:some-user/some-repo/tree/main",
    // An address in the query is not the one the URL names.
    "https://github.com?from=some-user@example.com/some-user/some-repo",
    "https://some-user:secret@github.com/some-user/some-repo@v1",
  ])("rejects %j without repeating it", (input) => {
    expect(() => parseGithubRepo(input)).toThrow(
      /^failed to parse github repository: expected owner\/repo, a URL or a git remote$/,
    );
  });

  describe("release lookups", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    const release = {
      id: 1,
      tag_name: "v1.0.0",
      published_at: null,
      assets: [],
    };
    const answer = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    it("retries a lookup that got no response or a server error", async () => {
      vi.useFakeTimers();
      const fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(answer(502, { message: "Bad Gateway" }))
        .mockResolvedValueOnce(answer(200, release));
      vi.stubGlobal("fetch", fetch);

      const lookup = new Repo({
        repo: "some-user/some-repo",
        token: "t",
      }).getLatestRelease();
      await vi.runAllTimersAsync();

      expect((await lookup).tag()).toBe("v1.0.0");
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("fails at once for a release that does not exist or a rate limit", async () => {
      for (const status of [404, 429]) {
        const fetch = vi
          .fn()
          .mockResolvedValue(answer(status, { message: "no" }));
        vi.stubGlobal("fetch", fetch);

        const repo = new Repo({ repo: "some-user/some-repo", token: "t" });
        await expect(repo.getReleaseByTag("v1.0.0")).rejects.toMatchObject({
          status,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
      }
    });

    it("gives up after three attempts", async () => {
      vi.useFakeTimers();
      const fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
      vi.stubGlobal("fetch", fetch);

      const lookup = new Repo({
        repo: "some-user/some-repo",
        token: "t",
      }).getLatestRelease();
      const failed = expect(lookup).rejects.toMatchObject({ status: 500 });
      await vi.runAllTimersAsync();

      await failed;
      expect(fetch).toHaveBeenCalledTimes(3);
    });
  });

  describe("asset downloads", () => {
    const contents = '{ "a": 1 }\n';
    let server: http.Server;
    let requests: { url?: string; headers: http.IncomingHttpHeaders }[];
    let storage: http.RequestListener;
    let dest: string;

    // GitHub answers an asset request with a redirect to a storage host.
    beforeEach(async () => {
      vi.stubEnv("GITHUB_TOKEN", "");
      requests = [];
      storage = (_, response) => response.end(contents);
      server = http.createServer((request, response) => {
        const { port } = server.address() as AddressInfo;
        requests.push({ url: request.url, headers: request.headers });
        if (request.url?.endsWith("/latest")) {
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              tag_name: "v1.0.0",
              assets: [{ id: 7, name: "some.json" }],
            }),
          );
        } else if (request.url?.endsWith("/assets/7")) {
          const location = `http://localhost:${port}/storage`;
          response.writeHead(302, { location }).end();
        } else {
          storage(request, response);
        }
      });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      dest = await fs.mkdtemp(path.join(os.tmpdir(), "get-release-"));
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      server.close();
      await fs.rm(dest, { recursive: true });
    });

    const download = async (token?: string) => {
      const { port } = server.address() as AddressInfo;
      const release = await new Repo({
        repo: "some-user/some-repo",
        token,
        githubApiBaseUrl: `http://127.0.0.1:${port}`,
      }).getLatestRelease();
      const file = await release.downloadAsset("some.json", {
        dest,
        cache: false,
      });
      return await fs.readFile(file, "utf8");
    };

    it.each([
      ["some-token", "token some-token"],
      [undefined, undefined],
    ])("go through the API with the token %s", async (token, authorization) => {
      expect(await download(token)).toBe(contents);

      const [, asset, stored] = requests;
      expect(asset.url).toBe("/repos/some-user/some-repo/releases/assets/7");
      expect(asset.headers.accept).toBe("application/octet-stream");
      expect(asset.headers.authorization).toBe(authorization);
      // The storage host never sees the token.
      expect(stored.url).toBe("/storage");
      expect(stored.headers.authorization).toBeUndefined();
    });

    it("start again when they break off", async () => {
      storage = (_, response) => {
        storage = (_, response) => response.end(contents);
        response.writeHead(200, { "content-length": contents.length });
        response.write(contents.slice(0, 4), () => response.destroy());
      };

      expect(await download()).toBe(contents);
      expect(requests.filter(({ url }) => url === "/storage")).toHaveLength(2);
    });
  });
});
