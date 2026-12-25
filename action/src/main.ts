import * as core from "@actions/core";
import * as fs from "fs/promises";
import * as path from "path";
import type { Asset, Download, Release } from "action-get-release";
import { Repo } from "action-get-release";
import { getArchitecture, getPlatform } from "action-get-release/platform";
import type { TemplateContext } from "./assets.js";
import { matchAssets, parseAssets, templateAsset } from "./assets.js";
import { errorMessage } from "./utils.js";

async function download(release: Release, asset: string): Promise<Download> {
  try {
    return await release.downloadAsset(asset);
  } catch (err: unknown) {
    throw new Error(`failed to download asset ${asset}: ${errorMessage(err)}`, {
      cause: err,
    });
  }
}

function bulletPointList(assets: Asset[]): string {
  return assets.map((asset) => ` - ${asset.name()}`).join("\n");
}

function resolveAssets({
  repo,
  release,
  assetTemplate,
}: {
  repo: Repo;
  release: Release;
  assetTemplate: string;
}): { matched: Asset[]; pattern: string } {
  // Template the asset name
  const context: TemplateContext = {
    release: {
      tag: release.tag().trim(),
      id: release.id().trim(),
    },
    repo: {
      owner: repo.owner().trim(),
      name: repo.name().trim(),
      fullName: repo.fullName().trim(),
    },
    arch: getArchitecture(),
    platform: getPlatform(),
  };

  core.debug(`asset[template]=${assetTemplate}`);

  const assetPattern = templateAsset(assetTemplate, context);
  core.debug(`asset[pattern]=${assetPattern}`);

  const assets = matchAssets(release.assets(), assetPattern);
  for (const asset of assets) {
    core.debug(`asset[match]=${asset.name()}`);
  }

  return { matched: assets, pattern: assetPattern };
}

function expectedMatchingAssetCount(): number {
  const input = core.getInput("expected-matching-asset-count");
  // A blank count is usually an expression that evaluated to nothing.
  if (!/^\d+$/.test(input)) {
    throw new Error(
      `the expected-matching-asset-count input is not a whole number: "${input}". Leave it out for 1`,
    );
  }
  return Number(input);
}

async function run(): Promise<void> {
  const config = {
      repo: core.getInput("repo"),
      assets: core.getInput("assets"),
      token: core.getInput("token"),
      version: core.getInput("version"),
      githubApiUrl: core.getInput("github-api-url"),
      expectedMatchingAssetCount: expectedMatchingAssetCount(),
    } as const,
    repo = new Repo({
      repo: config.repo,
      token: config.token,
      githubApiBaseUrl: config.githubApiUrl,
    });

  core.debug(`repo = ${repo.fullName()}`);
  core.debug(`version = ${config.version}`);

  // A blank version is usually an expression that evaluated to nothing.
  // Leaving the input out already means `latest`.
  if (config.version === "") {
    throw new Error(
      "the version input is blank: set it to a release tag or `latest`, or leave it out for `latest`",
    );
  }

  let release: Release;
  try {
    release =
      config.version === "latest"
        ? await repo.getLatestRelease()
        : await repo.getReleaseByTag(config.version);
  } catch (err: unknown) {
    throw new Error(
      `failed to fetch ${config.version} release for ${repo.fullName()}: ${errorMessage(err)}`,
      { cause: err },
    );
  }

  const assets = release.assets();

  core.info(`
Found ${assets.length} assets in release ${release.tag()} (${release.id()}):
${bulletPointList(assets)}
    `);

  const assetTemplates = parseAssets(config.assets),
    resolvedAssets = assetTemplates.flatMap((assetTemplate) => {
      const { matched, pattern } = resolveAssets({
        assetTemplate,
        repo,
        release,
      });
      if (config.expectedMatchingAssetCount > 0 && matched.length < 1) {
        core.warning(`${pattern} did not match any release asset
Template:
${assetTemplate}

Pattern:
${pattern}
  `);
      }
      return matched;
    }),
    uniqueAssets = resolvedAssets.filter(
      (value, index, self) =>
        index ===
        self.findIndex((asset) => asset.downloadUrl() === value.downloadUrl()),
    );

  if (config.expectedMatchingAssetCount > 0 && uniqueAssets.length < 1) {
    throw new Error(`did not match any release asset`);
  }

  if (config.expectedMatchingAssetCount != uniqueAssets.length) {
    core.warning(
      `expected to match ${config.expectedMatchingAssetCount} release assets, but matched ${uniqueAssets.length}:

Matching assets in release ${release.tag()} (${release.id()}):
${bulletPointList(uniqueAssets)}
`,
    );
  }

  const downloads = await Promise.all(
    uniqueAssets.map(async (asset) => download(release, asset.name())),
  );
  for (const { file, unpacked } of downloads) {
    // A release does not keep file permissions, so a plain binary arrives without them.
    if (!unpacked) await fs.chmod(file, 0o755);
    core.addPath(unpacked ?? path.dirname(file));
  }

  core.setOutput("tag_name", release.tag());
  core.setOutput("release_name", release.release.data.name);
  core.setOutput(
    "downloaded_files",
    downloads.map(({ file, unpacked }) => unpacked ?? file),
  );
}

async function main() {
  try {
    await run();
  } catch (error: unknown) {
    core.setFailed(errorMessage(error));
  }
}

void (await main());
