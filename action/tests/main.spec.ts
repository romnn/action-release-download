import { afterEach, describe, expect, it, vi } from "vitest";

describe("main", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    // A failed action sets the exit code of the process, which here runs the tests.
    process.exitCode = undefined;
  });

  it.each([
    "https://github.example.com/api/v3",
    "https://github.example.com/api/v3/",
  ])("looks the release up at the API URL %s", async (url) => {
    vi.stubEnv("INPUT_VERSION", "v1.0.0");
    vi.stubEnv("INPUT_REPO", "some-user/some-repo");
    vi.stubEnv("INPUT_ASSETS", "some-asset");
    vi.stubEnv("INPUT_TOKEN", "t");
    vi.stubEnv("INPUT_GITHUB-API-URL", url);
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);

    // The module runs the action when it is imported.
    await import("../src/main.js");

    expect(fetch.mock.calls.map(([request]) => String(request))).toEqual([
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
});
