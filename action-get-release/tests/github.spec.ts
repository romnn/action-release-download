import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import * as undici from "undici";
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
    let server: http.Server;
    let attempts: number;

    // Starts a server that answers one attempt after the other with the given statuses, and
    // returns its URL.
    // The status 0 stands for a connection that is closed without a response.
    const serve = async (...statuses: number[]) => {
      attempts = 0;
      server = http.createServer((request, response) => {
        const status = statuses[attempts++];
        if (status === 0) {
          request.socket.destroy();
          return;
        }
        response.writeHead(status, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            status === 200 ? { tag_name: "v1.0.0" } : { message: "the reason" },
          ),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const { port } = server.address() as net.AddressInfo;
      return `http://127.0.0.1:${port}`;
    };

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    // The retries wait 1 s and then 2 s, which leaves a busy machine too little of the usual 5 s.
    const retries = { timeout: 15_000 };

    it("retry after no response or a server error", retries, async () => {
      const repo = new Repo({
        repo: "some-user/some-repo",
        githubApiBaseUrl: await serve(0, 502, 200),
      });

      expect((await repo.getLatestRelease()).tag()).toBe("v1.0.0");
      expect(attempts).toBe(3);
    });

    it("give up after three attempts", retries, async () => {
      const repo = new Repo({
        repo: "some-user/some-repo",
        // A fourth attempt would succeed.
        githubApiBaseUrl: await serve(0, 0, 0, 200),
      });

      // Octokit reports a request without a response with the status 500.
      await expect(repo.getLatestRelease()).rejects.toMatchObject({
        status: 500,
      });
      expect(attempts).toBe(3);
    });

    it.each([
      [404, "a release that does not exist"],
      [429, "a rate limit"],
    ])("fail at once with the status %i of %s", async (status) => {
      const repo = new Repo({
        repo: "some-user/some-repo",
        githubApiBaseUrl: await serve(status, 200),
      });

      // The error carries the status and the reason that the server gave.
      const lookup = repo.getReleaseByTag("v1.0.0");
      await expect(lookup).rejects.toMatchObject({ status });
      await expect(lookup).rejects.toThrow("the reason");
      expect(attempts).toBe(1);
    });

    it("never use the global dispatcher, which belongs to the importing program", async () => {
      const githubApiBaseUrl = await serve(200);

      // A dispatcher of the program may implement no more than `dispatch`.
      const dispatch = vi.fn();
      const global = undici.getGlobalDispatcher();
      onTestFinished(() => undici.setGlobalDispatcher(global));
      undici.setGlobalDispatcher({ dispatch } as unknown as undici.Dispatcher);

      // The library is loaded anew, because the program may set its dispatcher before the import.
      vi.resetModules();
      const library = await import("action-get-release");
      const repo = new library.Repo({
        repo: "some-user/some-repo",
        githubApiBaseUrl,
      });

      expect((await repo.getLatestRelease()).tag()).toBe("v1.0.0");
      expect(dispatch).not.toHaveBeenCalled();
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
        const { port } = server.address() as net.AddressInfo;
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
            // The API has moved from this path to another host.
            if (request.url?.startsWith("/moved/")) {
              const location = `http://localhost:${port}${request.url.slice("/moved".length)}`;
              response.writeHead(302, { location }).end();
            } else {
              response.writeHead(404).end();
            }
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
      const { port } = server.address() as net.AddressInfo;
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
        "tool.tar.gz",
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

    // An installer is not an archive of a tool, although `xar` can open it.
    it.each(["some.json.xz", "tool-linux-x64.gz", "tool.pkg"])(
      "are not unpacked if they are no archives, like %s",
      async (name) => {
        asset.name = name;
        const release = await latestRelease();

        const download = await release.downloadAsset(name, { dest });
        expect(download.unpacked).toBeUndefined();
        expect(await fs.readFile(download.file, "utf8")).toBe(asset.contents);
      },
    );

    it("list only the names of the available assets", async () => {
      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const release = await latestRelease("some-token");

      await expect(release.downloadAsset("other.json")).rejects.toThrow(
        "has no asset other.json",
      );

      const logged = stdout.mock.calls.map(([line]) => String(line));
      expect(logged).toContain(`::error::available assets: some.json${os.EOL}`);
    });

    it("use the same proxy as the lookup, for each host", async () => {
      const { port } = server.address() as net.AddressInfo;
      const proxied: unknown[] = [];
      server.on("connect", (request, client) => {
        proxied.push([request.url, request.headers["proxy-authorization"]]);
        const target = net.connect(port, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          target.pipe(client).pipe(target);
        });
        // Either side can reset its connection when the other one is done.
        client.on("error", () => target.destroy());
        target.on("error", () => client.destroy());
      });
      // Both clients have to decode the password of the proxy alike.
      vi.stubEnv(
        "http_proxy",
        `http://some-user:some%20secret@127.0.0.1:${port}`,
      );
      vi.stubEnv("no_proxy", "");
      vi.stubEnv("NO_PROXY", "");
      const throughProxy = [
        "api.example.invalid:80",
        `Basic ${btoa("some-user:some secret")}`,
      ];

      // Only the proxy can reach this host, and the local one it redirects to needs none.
      const release = await new Repo({
        repo: "some-user/some-repo",
        token: "some-token",
        githubApiBaseUrl: "http://api.example.invalid/moved/api/v3",
      }).getLatestRelease();
      expect(proxied).toEqual([throughProxy]);

      // The host that the lookup is redirected to gets no token.
      const [moved, redirected] = requests;
      expect(moved.headers.authorization).toBe("token some-token");
      expect(redirected.headers.authorization).toBeUndefined();

      // The storage fails once, so the download is tried twice.
      await release.downloadAsset("some.json", { dest });
      expect(proxied).toEqual([throughProxy, throughProxy, throughProxy]);
    });
  });
});
