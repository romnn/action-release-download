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
    let asset: { name: string; contents: string | Buffer };
    let server: http.Server;
    let requests: http.IncomingMessage[];
    let dest: string;

    // The server answers as GitHub does for a private repository: the public link of an asset
    // does not exist, and the API redirects to another host that stores the asset.
    // That host fails once, so that every download is retried.
    beforeEach(async () => {
      // Without a token, `Repo` would use the one of the environment that runs the tests.
      vi.stubEnv("GITHUB_TOKEN", "");
      // tool-cache waits 10 to 20 seconds before it retries.
      vi.stubGlobal("TEST_DOWNLOAD_TOOL_RETRY_MIN_SECONDS", 0);
      vi.stubGlobal("TEST_DOWNLOAD_TOOL_RETRY_MAX_SECONDS", 0);
      asset = { name: "some.json", contents: '{ "a": 1 }\n' };
      requests = [];
      let storageFails = true;
      server = http.createServer((request, response) => {
        const { port } = server.address() as AddressInfo;
        requests.push(request);
        switch (request.url) {
          case "/api/v3/repos/some-user/some-repo/releases/latest":
            response.setHeader("content-type", "application/json");
            response.end(
              JSON.stringify({
                tag_name: "v1.0.0",
                assets: [
                  {
                    id: 7,
                    name: asset.name,
                    browser_download_url: `http://127.0.0.1:${port}/some-user/some-repo/releases/download/v1.0.0/some.json`,
                  },
                ],
              }),
            );
            break;
          case "/api/v3/repos/some-user/some-repo/releases/assets/7":
            response
              .writeHead(302, { location: `http://localhost:${port}/storage` })
              .end();
            break;
          case "/storage":
            response.writeHead(storageFails ? 503 : 200).end(asset.contents);
            storageFails = false;
            break;
          default:
            response.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      dest = await fs.mkdtemp(path.join(os.tmpdir(), "get-release-"));
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(dest, { recursive: true });
    });

    const latestRelease = (token?: string) => {
      const { port } = server.address() as AddressInfo;
      return new Repo({
        repo: "some-user/some-repo",
        token,
        githubApiBaseUrl: `http://127.0.0.1:${port}/api/v3`,
      }).getLatestRelease();
    };

    it.each([
      ["some-token", "Bearer some-token"],
      ["token some-token", "Bearer some-token"],
      [undefined, undefined],
    ])("go through the API with the token %s", async (token, authorization) => {
      const release = await latestRelease(token);
      const { file } = await release.downloadAsset("some.json", { dest });
      expect(await fs.readFile(file, "utf8")).toBe(asset.contents);

      const [, ...downloads] = requests;
      expect(downloads.map(({ url }) => url)).toEqual([
        "/api/v3/repos/some-user/some-repo/releases/assets/7",
        "/storage",
        "/api/v3/repos/some-user/some-repo/releases/assets/7",
        "/storage",
      ]);
      const [api, stored, apiAgain, storedAgain] = downloads;
      for (const { headers } of [api, apiAgain]) {
        expect(headers.accept).toBe("application/octet-stream");
        expect(headers.authorization).toBe(authorization);
      }
      // The host that stores the asset gets no token.
      for (const { headers } of [stored, storedAgain]) {
        expect(headers.authorization).toBeUndefined();
      }
    });

    it("do not collide when they have the same name", async () => {
      const release = await latestRelease();
      const relative = path.relative("", dest);
      const first = await release.downloadAsset("some.json", { dest });
      const second = await release.downloadAsset("some.json", {
        dest: relative,
      });

      for (const { file } of [first, second]) {
        expect(path.isAbsolute(file)).toBe(true);
        expect(path.basename(file)).toBe("some.json");
        expect(await fs.readFile(file, "utf8")).toBe(asset.contents);
      }
      expect(first.file).not.toBe(second.file);
    });

    // Both archives hold the file `tool` with the line "tool".
    it.each([
      [
        "tool.tgz",
        "H4sIAAAAAAACA+3RMQqDQBAF0Kk9hUdYY3Y9T/qAYDb3zySlvQHxPT58mGaK39f1GQcrqbX7r9O+U42pTrc6Z9r33pYyx1jiD96v/tjyZVxTz/2HAAAAAAAAAAAA4Gw+EcqReAAoAAA=",
      ],
      [
        "tool.tar.xz",
        "/Td6WFoAAATm1rRGBMBogFAhARwAAAAAAAAAAFzoR33gJ/8AYF0AOhvs2ADc/RSJviX3ciVvzKM2V1R4QS/ud7RRkbSCiJUsM3ESRdPFzkQDa++UENG5x6t2Kzj0gxHOCxtWz8lopQ9opy7I84UUJI5M/1EROUxik2NM1qz709kD865XEasAAGwXc2biKHo/AAGEAYBQAAAoM/H6scRn+wIAAAAABFla",
      ],
    ])("are unpacked if they are archives like %s", async (name, base64) => {
      asset = { name, contents: Buffer.from(base64, "base64") };
      const release = await latestRelease();

      const { file, unpacked } = await release.downloadAsset(name, { dest });
      expect(await fs.readFile(file)).toEqual(asset.contents);
      expect(await fs.readFile(path.join(unpacked!, "tool"), "utf8")).toBe(
        "tool\n",
      );

      const packed = await release.downloadAsset(name, {
        dest,
        unarchive: false,
      });
      expect(packed.unpacked).toBeUndefined();
    });

    it("are not unpacked if they are only compressed", async () => {
      asset.name = "some.json.xz";
      const release = await latestRelease();

      const download = await release.downloadAsset("some.json.xz", { dest });
      expect(download.unpacked).toBeUndefined();
    });

    it("keep the token out of the log of available assets", async () => {
      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const release = await latestRelease("some-token");

      await expect(release.downloadAsset("other.json")).rejects.toThrow(
        "has no asset other.json",
      );

      const logged = stdout.mock.calls.join();
      expect(logged).toContain("some.json");
      expect(logged).not.toContain("some-token");
    });
  });
});
