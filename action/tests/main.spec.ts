import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ARCHIVE =
  "H4sIAAAAAAACA+3RMQrCQBAF0Kk9hUfIqrt7nqBWNiHR+ztJmV5BfI8PH6aZ4k/j9XG/xUcNqbXL1mnfqUep5VTPmbbee6k9jkN8wWt5jnO+jP80bfsfAgAAAAAAAAAAgN/yBkY/MbwAKAAA";

describe("main", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    // A failed action sets the exit code of the process, which here runs the tests.
    process.exitCode = undefined;
  });

  it("looks the release up at the configured API URL", async () => {
    vi.stubEnv("INPUT_VERSION", "v1.0.0");
    vi.stubEnv("INPUT_REPO", "some-user/some-repo");
    vi.stubEnv("INPUT_ASSETS", "some-asset");
    vi.stubEnv("INPUT_TOKEN", "t");
    vi.stubEnv("INPUT_GITHUB-API-URL", "https://github.example.com/api/v3");
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);

    // The module runs the action when it is imported.
    await import("../src/main.js");

    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://github.example.com/api/v3/repos/some-user/some-repo/releases/tags/v1.0.0",
    ]);
  });

  it.each(["", "  "])("rejects the blank version %j", async (version) => {
    vi.stubEnv("INPUT_VERSION", version);
    vi.stubEnv("INPUT_REPO", "some-user/some-repo");
    vi.stubEnv("INPUT_ASSETS", "some-asset");
    vi.stubEnv("INPUT_TOKEN", "t");
    const fetch = vi.fn().mockRejectedValue(new Error("unexpected request"));
    vi.stubGlobal("fetch", fetch);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    // The module runs the action when it is imported.
    await import("../src/main.js");

    expect(stdout).toHaveBeenCalledWith(
      expect.stringContaining("::error::the version input is blank"),
    );
    expect(process.exitCode).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("puts plain and unpacked assets on PATH and sets the outputs", async () => {
    // The archive holds the file `packed`.
    const assets = [
      { name: "plain", contents: "plain" },
      { name: "archive.tgz", contents: Buffer.from(ARCHIVE, "base64") },
    ];
    const server = http.createServer((request, response) => {
      const id = /\/assets\/(\d)$/.exec(request.url ?? "")?.[1];
      if (id) {
        response.end(assets[Number(id)].contents);
      } else {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            tag_name: "v1.0.0",
            name: "Some release",
            assets: assets.map(({ name }, id) => ({
              id,
              name,
              browser_download_url: name,
            })),
          }),
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "action-"));
    const added = path.join(temp, "path");
    await fs.writeFile(added, "");
    const output = path.join(temp, "output");
    await fs.writeFile(output, "");

    vi.stubEnv("INPUT_VERSION", "latest");
    vi.stubEnv("INPUT_REPO", "some-user/some-repo");
    vi.stubEnv("INPUT_ASSETS", "- plain\n- archive.tgz");
    vi.stubEnv("INPUT_EXPECTED-MATCHING-ASSET-COUNT", "2");
    vi.stubEnv("INPUT_GITHUB-API-URL", `http://127.0.0.1:${port}`);
    vi.stubEnv("RUNNER_TEMP", temp);
    vi.stubEnv("GITHUB_PATH", added);
    vi.stubEnv("GITHUB_OUTPUT", output);
    // The action also extends the PATH of its own process.
    vi.stubEnv("PATH", process.env.PATH);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);

    try {
      // The module runs the action when it is imported.
      await import("../src/main.js");

      const [plain, archive] = (await fs.readFile(added, "utf8")).split(os.EOL);
      await fs.access(path.join(plain, "plain"), fs.constants.X_OK);
      await fs.access(path.join(archive, "packed"));

      // A value of a single line is on the line after its name.
      const lines = (await fs.readFile(output, "utf8")).split(os.EOL);
      const value = (name: string) =>
        lines[lines.findIndex((line) => line.startsWith(`${name}<<`)) + 1];
      expect(value("tag_name")).toBe("v1.0.0");
      expect(value("release_name")).toBe("Some release");
      expect(JSON.parse(value("downloaded_files"))).toEqual([
        path.join(plain, "plain"),
        archive,
      ]);
    } finally {
      server.close();
      await fs.rm(temp, { recursive: true });
    }
  });
});
