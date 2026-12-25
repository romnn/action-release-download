import * as core from "@actions/core";
import { HttpClient } from "@actions/http-client";
import * as tc from "@actions/tool-cache";
import { Octokit } from "@octokit/core";
import { Endpoints } from "@octokit/types";
import * as fs from "fs/promises";
import * as path from "path";
import { Agent, fetch, type RequestInit } from "undici";

type GitHubRelease =
  Endpoints["GET /repos/{owner}/{repo}/releases/latest"]["response"];

type GitHubReleaseAsset =
  Endpoints["GET /repos/{owner}/{repo}/releases/latest"]["response"]["data"]["assets"][0];

const ACTION_REPO =
  process.env.GITHUB_ACTION_REPOSITORY_OVERRIDE ??
  process.env.GITHUB_ACTION_REPOSITORY;

const httpClient = new HttpClient();

/**
 * Sends each request of a lookup the way a download reaches the same host.
 *
 * `fetch` alone ignores the proxy variables.
 * The client that tool-cache downloads with names the proxy of each host, so lookups and downloads
 * agree, also after a redirect to another host.
 * A host without a proxy is reached through an agent of this module, because the global dispatcher
 * belongs to the importing program, and no download goes through it.
 */
const dispatcher = new Agent().compose((direct) => (options, handler) => {
  const proxy = httpClient.getAgentDispatcher(String(options.origin));
  return proxy ? proxy.dispatch(options, handler) : direct(options, handler);
});

/** How many times a release lookup is attempted before its failure is final. */
const RELEASE_LOOKUP_ATTEMPTS = 3;

/**
 * Runs a GitHub API request, retrying a failure that a later attempt can survive.
 *
 * A request that got no response, such as a connect timeout to api.github.com, which Octokit
 * reports with status 500, or one answered with a server error, is tried again after 1 s and
 * then 2 s.
 * Any other failure is final at once: a release that does not exist, and a rate limit, which
 * asks the caller to wait longer than these retries do.
 */
async function withRetries<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (err: unknown) {
      if (attempt >= RELEASE_LOOKUP_ATTEMPTS || !transient(err)) throw err;
      await new Promise((resolve) =>
        setTimeout(resolve, 1000 * 2 ** (attempt - 1)),
      );
    }
  }
}

/** Whether a failed request may succeed when tried again. */
function transient(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status >= 500;
}

export interface GitHubRepositoryName {
  repo: string;
  owner: string;
}

/**
 * The addresses that may precede `owner/repo`.
 *
 * The first segment of each holds a `:`, a `.` or an `@`, which no owner name does, so an address
 * is never read as an owner.
 * The host is only skipped, because the API URL is configured separately.
 */
const ADDRESS = [
  // A URL such as `https://host/`, also with a user, a password and a numeric port.
  String.raw`[\w+.-]+://(?:[^\s/?#@]+@)?[\w.-]+(?::\d+)?/`,
  // A host without a scheme such as `github.com/`, which needs its dot to differ from an owner.
  String.raw`[\w-]+\.[\w.-]+(?::\d+)?/`,
  // A git remote such as `git@host:`.
  // No longer path may follow, or `git@host:22/owner/repo` would read a port as the owner.
  String.raw`[\w.-]+@[\w.-]+:(?=[^/]+/[^/]+$)`,
].join("|");

/** An optional address, then an owner and a name that each fill a path segment, then any path. */
const REPOSITORY = new RegExp(
  String.raw`^(?:${ADDRESS})?([\w-]+)/([\w.-]+)(?:[/?#]\S*)?$`,
);

/**
 * Reads `owner/repo` from a plain name, a URL or a git remote, ignoring any longer path.
 *
 * The whole input has to fit one form, in which the owner and the name are the two segments right
 * after the address, so an input that fits none is an error and never a nearby repository.
 * A host without a dot needs a scheme, because `host/owner/repo` reads as `owner/repo/path`.
 *
 * @throws If the input fits no form.
 * The message leaves the input out, because a URL can hold a password.
 */
export function parseGithubRepo(repo: string): GitHubRepositoryName {
  const match = REPOSITORY.exec(repo.trim());
  // A clone URL ends in `.git`, which is never part of the name.
  const name = match?.[2].replace(/\.git$/, "");
  // GitHub reserves `.` and `..`, and allows no name that itself ends in `.git`.
  if (!match || !name || /^\.\.?$|\.git$/.test(name)) {
    throw new Error(
      "failed to parse github repository: expected owner/repo, a URL or a git remote",
    );
  }
  return { owner: match[1], repo: name };
}

export class Asset {
  public asset: GitHubReleaseAsset;
  public release: Release;

  constructor({
    release,
    asset,
  }: {
    release: Release;
    asset: GitHubReleaseAsset;
  }) {
    this.asset = asset;
    this.release = release;
  }

  downloadUrl(): string {
    return this.asset.browser_download_url;
  }
  name(): string {
    return this.asset.name;
  }
}

export interface Download {
  /** The asset as it was released. */
  file: string;
  /** The directory with the contents of the asset, if it is an archive that was unpacked. */
  unpacked?: string;
}

export class Release {
  public release: GitHubRelease;
  public repo: Repo;

  constructor({ repo, release }: { repo: Repo; release: GitHubRelease }) {
    this.repo = repo;
    this.release = release;
  }

  tag(): string {
    return this.release.data.tag_name;
  }
  id(): string {
    return `${this.repo.fullName()}/${this.release.data.id}@${
      this.release.data.published_at
    }`;
  }

  assets(): Asset[] {
    return this.release.data.assets.map((asset) => {
      return new Asset({ release: this, asset });
    });
  }

  /**
   * Downloads an asset below the directory `dest`, by default `RUNNER_TEMP`, and unpacks it if it
   * is an archive.
   *
   * Each download gets a new directory of its own, because assets of different releases often have
   * the same name.
   */
  async download(
    asset: Asset,
    {
      dest = process.env.RUNNER_TEMP,
      unarchive = true,
    }: { dest?: string; unarchive?: boolean } = {},
  ): Promise<Download> {
    if (!dest) {
      throw new Error(
        "failed to determine destination path for download: not specified and the RUNNER_TEMP env variable is not defined.",
      );
    }
    // tool-cache unpacks a zip file from another working directory, so the path has to be absolute.
    const directory = await fs.mkdtemp(path.resolve(dest, "release-asset-"));

    // The asset's own repository serves it, whichever release it was passed to.
    const file = await asset.release.repo.downloadAsset(
      asset.asset.id,
      path.join(directory, asset.name()),
    );
    if (!unarchive) return { file };

    const unpacked = path.join(directory, "unpacked");
    if (file.endsWith(".zip")) {
      return { file, unpacked: await tc.extractZip(file, unpacked) };
    }
    // The flag `x` alone lets tar detect the format, and the tar of macOS and Windows also reads
    // `.7z`.
    if (/\.(tar|tar\.(gz|bz2|xz|zst)|tgz|tbz2|txz|tzst|7z)$/.test(file)) {
      return { file, unpacked: await tc.extractTar(file, unpacked, "x") };
    }
    return { file };
  }

  async downloadAsset(
    name: string,
    options: { dest?: string; unarchive?: boolean } = {},
  ): Promise<Download> {
    core.info(`downloading asset ${name}`);

    const assets = this.assets();
    const asset = assets.find((asset) => asset.name() === name);
    if (!asset) {
      const releaseName = `${this.repo.fullName()}/${this.tag()}`;
      core.error(`release ${releaseName} has no asset ${name}`);
      core.error(
        `available assets: ${assets.map((asset) => asset.name()).join(", ")}`,
      );
      throw new Error(`release ${releaseName} has no asset ${name}`);
    }
    return await this.download(asset, options);
  }
}

export class Repo {
  private api: Octokit;
  public repo: GitHubRepositoryName;

  fullName(): string {
    return `${this.owner()}/${this.name()}`;
  }

  name(): string {
    return this.repo.repo;
  }

  owner(): string {
    return this.repo.owner;
  }

  constructor({
    repo,
    token,
    githubApiBaseUrl,
  }: { repo?: string; token?: string; githubApiBaseUrl?: string } = {}) {
    if (!repo || repo === "") {
      repo = ACTION_REPO;
    }
    if (!repo || repo === "") {
      throw new Error("repository not specified");
    }
    this.repo = parseGithubRepo(repo);

    if (!token || token === "") {
      token = process.env.GITHUB_TOKEN;
    }
    this.api = new Octokit({
      auth: token,
      baseUrl: githubApiBaseUrl,
      request: {
        fetch: (url: string, options: RequestInit) =>
          fetch(url, { ...options, dispatcher }),
      },
    });
  }

  /**
   * Downloads the asset with the given id to the file `dest`, which must not exist yet, and
   * returns `dest`.
   *
   * The request goes to the API, because the public link to an asset of a private repository
   * answers an anonymous request with 404.
   */
  async downloadAsset(id: number, dest: string): Promise<string> {
    const { url } = this.api.request.endpoint(
      "GET /repos/{owner}/{repo}/releases/assets/{asset_id}",
      { ...this.repo, asset_id: id },
    );
    const { token } = (await this.api.auth()) as { token?: string };
    // GitHub accepts `Bearer` for every kind of token.
    // tool-cache drops it before it follows a redirect to another host, such as the one that
    // stores the asset.
    return await tc.downloadTool(url, dest, token && `Bearer ${token}`, {
      accept: "application/octet-stream",
    });
  }

  async getReleaseByTag(tag: string): Promise<Release> {
    const release = await withRetries(() =>
      this.api.request("GET /repos/{owner}/{repo}/releases/tags/{tag}", {
        tag,
        ...this.repo,
      }),
    );
    return new Release({ repo: this, release });
  }

  async getLatestRelease(): Promise<Release> {
    const release = await withRetries(() =>
      this.api.request("GET /repos/{owner}/{repo}/releases/latest", {
        ...this.repo,
      }),
    );
    return new Release({ repo: this, release });
  }
}
