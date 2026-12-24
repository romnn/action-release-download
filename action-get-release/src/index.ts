import * as core from "@actions/core";
import * as tc from "@actions/tool-cache";
import { Octokit } from "@octokit/core";
import { Endpoints } from "@octokit/types";
import { createWriteStream } from "fs";
import * as path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream } from "stream/web";
import { dirExists, stripExtension } from "./utils.js";

type GitHubRelease =
  Endpoints["GET /repos/{owner}/{repo}/releases/latest"]["response"];

type GitHubReleaseAsset =
  Endpoints["GET /repos/{owner}/{repo}/releases/latest"]["response"]["data"]["assets"][0];

const ACTION_REPO =
  process.env.GITHUB_ACTION_REPOSITORY_OVERRIDE ??
  process.env.GITHUB_ACTION_REPOSITORY;

/** How many times a request is attempted before its failure is final. */
const REQUEST_ATTEMPTS = 3;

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
      if (attempt >= REQUEST_ATTEMPTS || !transient(err)) throw err;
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

  id(): string {
    return `${this.release.repo.fullName()}/asset/${this.asset.id}@${
      this.asset.updated_at
    }`;
  }
  downloadUrl(): string {
    return this.asset.browser_download_url;
  }
  name(): string {
    return this.asset.name;
  }
}

function ensureCacheToolKey(key?: string): string {
  if (!key || key === "") {
    throw new Error(
      `cannot determine key for the cache. The GITHUB_ACTION_REPOSITORY env variable is not defined and cacheToolKey is not set.`,
    );
  }
  return key;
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

  async download(
    asset: Asset,
    { dest, unarchive }: { dest?: string; unarchive?: boolean } = {},
  ): Promise<string> {
    if (!dest || !(await dirExists(dest))) {
      dest = process.env.RUNNER_TEMP;
    }

    if (!dest || !(await dirExists(dest))) {
      throw new Error(
        "failed to determine destination path for download: not specified and the RUNNER_TEMP env variable is not defined.",
      );
    }

    const downloaded = path.join(dest, asset.name());
    await this.repo.fetchAsset(asset, downloaded);

    if (unarchive ?? true) {
      const ext = path.extname(asset.name());
      core.debug(`unarchiving ${downloaded} based on file extension ${ext}`);

      const unarchiveDest = stripExtension(path.join(dest, asset.name()));
      switch (ext) {
        case ".pkg":
          return await tc.extractXar(downloaded, unarchiveDest);
        case ".zip":
          return await tc.extractZip(downloaded, unarchiveDest);
        case ".tar":
        case ".gz":
          return await tc.extractTar(downloaded, unarchiveDest);
        case ".7z":
          return await tc.extract7z(downloaded, unarchiveDest);
        default:
      }
    }
    return downloaded;
  }

  async downloadAsset(
    name: string,
    {
      dest,
      cache,
      cacheToolKey,
      unarchive,
    }: {
      dest?: string;
      cache?: boolean;
      cacheToolKey?: string;
      unarchive?: boolean;
    } = {},
  ): Promise<string> {
    const useCache = cache ?? true;

    if (!cacheToolKey || cacheToolKey === "") {
      cacheToolKey = ACTION_REPO;
    }

    core.info(`downloading asset ${name}`);

    const releaseKey = this.id();

    const asset = this.assets().find((asset) => asset.name() === name);
    if (!asset) {
      const releaseName = `${this.repo.fullName()}/${this.tag()}`;
      core.error(`release ${releaseName} has no asset ${name}`);
      core.error(`available assets: ${JSON.stringify(this.assets())}`);
      throw new Error(`release ${releaseName} has no asset ${name}`);
    }

    const assetKey = asset.id();
    let downloaded: string | undefined = undefined;
    if (useCache) {
      downloaded = tc.find(
        ensureCacheToolKey(cacheToolKey),
        releaseKey,
        assetKey,
      );
    }
    if (!downloaded) {
      downloaded = await this.download(asset, { dest, unarchive });
      if (useCache) {
        downloaded = await tc.cacheDir(
          downloaded,
          ensureCacheToolKey(cacheToolKey),
          releaseKey,
          assetKey,
        );
      }
    }
    return downloaded;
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
    this.api = new Octokit({ auth: token, baseUrl: githubApiBaseUrl });
  }

  /**
   * Downloads an asset to the file `dest` through the API.
   *
   * Unlike the asset's public download URL, the API also serves private repositories.
   */
  async fetchAsset(asset: Asset, dest: string): Promise<void> {
    await withRetries(async () => {
      const response = await this.api.request(
        "GET /repos/{owner}/{repo}/releases/assets/{asset_id}",
        {
          asset_id: asset.asset.id,
          ...this.repo,
          headers: { accept: "application/octet-stream" },
          request: { parseSuccessResponseBody: false },
        },
      );
      // The endpoint's type describes the asset as JSON, which this request does not ask for.
      const body = response.data as unknown as ReadableStream;
      await pipeline(Readable.fromWeb(body), createWriteStream(dest));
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
