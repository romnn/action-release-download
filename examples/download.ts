import * as core from "@actions/core";
import * as exec from "@actions/exec";
import { Repo, RustTarget } from "action-get-release";
import * as path from "path";
import { promises as fs } from "fs";

async function run(): Promise<void> {
  const version = "latest" as string;
  const dest = path.resolve(__dirname, "tmp");
  await fs.mkdir(dest, { recursive: true });

  const repo = new Repo({ repo: "romnn/publish-crates" });
  const release =
    version === "" || version === "latest"
      ? await repo.getLatestRelease()
      : await repo.getReleaseByTag(version);
  core.debug(
    `found ${
      release.assets().length
    } assets for ${version} release of ${repo.fullName()}`,
  );

  const { platform, arch } = new RustTarget();
  core.debug(`host system: platform=${platform} arch=${arch}`);

  // publish-crates-action-x86_64-unknown-linux-gnu.tar.gz
  const bin = "publish-crates-action";
  const asset = `${bin}-${arch}-unknown-${platform}-gnu.tar.gz`;
  const { file, unpacked } = await release.downloadAsset(asset, { dest });
  const directory = unpacked ?? path.dirname(file);
  core.addPath(directory);
  const executable = path.join(directory, bin);
  await exec.exec(executable);
}

run().catch((error) => core.setFailed(error.message));
