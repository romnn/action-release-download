import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ARCHIVE =
  "H4sIAAAAAAACA+3RMQrCQBAF0Kk9hUfIqrt7nqBWNiHR+ztJmV5BfI8PH6aZ4k/j9XG/xUcNqbXL1mnfqUep5VTPmbbee6k9jkN8wWt5jnO+jP80bfsfAgAAAAAAAAAAgN/yBkY/MbwAKAAA";

describe("main", () => {
  let server: http.Server;
  let respond: http.RequestListener;
  let requests: (string | undefined)[];

  beforeEach(async () => {
    respond = (_, response) => response.writeHead(404).end();
    requests = [];
    server = http.createServer((request, response) => {
      requests.push(request.url);
      respond(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    vi.stubEnv("INPUT_VERSION", "v1.0.0");
    vi.stubEnv("INPUT_REPO", "some-user/some-repo");
    vi.stubEnv("INPUT_ASSETS", "some-asset");
    vi.stubEnv("INPUT_TOKEN", "t");
    vi.stubEnv("INPUT_EXPECTED-MATCHING-ASSET-COUNT", "1");
    vi.stubEnv("INPUT_GITHUB-API-URL", `http://127.0.0.1:${port}/api/v3`);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    // A failed action sets the exit code of the process, which here runs the tests.
    process.exitCode = undefined;
  });

  it("looks the release up at the configured API URL", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);

    // The module runs the action when it is imported.
    await import("../src/main.js");

    expect(requests).toEqual([
      "/api/v3/repos/some-user/some-repo/releases/tags/v1.0.0",
    ]);
  });

  it.each([
    ["VERSION", "", "the version input is blank"],
    ["VERSION", "  ", "the version input is blank"],
    ["EXPECTED-MATCHING-ASSET-COUNT", "", "is not a whole number"],
    ["EXPECTED-MATCHING-ASSET-COUNT", "two", "is not a whole number"],
    ["EXPECTED-MATCHING-ASSET-COUNT", "2x", "is not a whole number"],
    ["EXPECTED-MATCHING-ASSET-COUNT", "-1", "is not a whole number"],
  ])("rejects %s when it is %j", async (input, value, message) => {
    vi.stubEnv(`INPUT_${input}`, value);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    // The module runs the action when it is imported.
    await import("../src/main.js");

    expect(stdout.mock.calls.join()).toMatch(
      new RegExp(`::error::the ${input.toLowerCase()} input .*`),
    );
    expect(stdout.mock.calls.join()).toContain(message);
    expect(process.exitCode).toBe(1);
    expect(requests).toEqual([]);
  });

  it("puts plain and unpacked assets on PATH and sets the outputs", async () => {
    // The archive holds the file `packed`.
    const assets = [
      { name: "plain", contents: "plain" },
      { name: "archive.tgz", contents: Buffer.from(ARCHIVE, "base64") },
    ];
    respond = (request, response) => {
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
    };
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "action-"));
    const added = path.join(temp, "path");
    await fs.writeFile(added, "");
    const output = path.join(temp, "output");
    await fs.writeFile(output, "");

    vi.stubEnv("INPUT_VERSION", "latest");
    vi.stubEnv("INPUT_ASSETS", "- plain\n- archive.tgz");
    vi.stubEnv("INPUT_EXPECTED-MATCHING-ASSET-COUNT", "2");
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
      await fs.rm(temp, { recursive: true });
    }
  });
});
