## action-get-release

[<img alt="test status" src="https://img.shields.io/github/actions/workflow/status/romnn/action-release-download/test.yaml?label=test">](https://github.com/romnn/action-release-download/actions/workflows/test.yaml)
[![npm version](https://img.shields.io/npm/v/action-get-release)](https://www.npmjs.com/package/action-get-release)

Download GitHub release assets — as a GitHub Action or a Node library.

#### GitHub Action

```yaml
- uses: romnn/action-release-download@main
  with:
    repo: romnn/cargo-feature-combinations
    version: v0.10.0 # or "latest"
    assets: cargo-fc_*_linux_amd64.tar.gz
- run: cargo-fc --version
```

Archives are unpacked and any other asset is made executable, each in a new
directory that is added to `PATH`. Archives are `.zip`, `.pkg` on macOS, and what
the runner's `tar` can read of `.tar`, `.tar.gz`, `.tar.xz`, `.tar.bz2`,
`.tar.zst` and their short forms such as `.tgz`.

`assets` accepts a glob, a YAML list (to fetch several), or a template — see
below. For a private repository other than the one that runs the workflow, pass a
`token` that can read its contents.

The step sets the outputs `tag_name`, `release_name` and `downloaded_files`, a
JSON array with the directory of each unpacked archive and the path of any other
asset:

```yaml
- id: download
  uses: romnn/action-release-download@main
  with:
    repo: romnn/cargo-feature-combinations
    assets: cargo-fc_*_linux_amd64.tar.gz
- run: ls "${{ fromJSON(steps.download.outputs.downloaded_files)[0] }}"
```

#### Asset templates

Each pattern is rendered as a [Handlebars](https://handlebarsjs.com) template,
then matched against every asset name as a
[minimatch](https://github.com/isaacs/minimatch) glob. Available values:

| value                                                    | resolves to                                       |
| -------------------------------------------------------- | ------------------------------------------------- |
| `{{release.tag}}`                                        | the release tag, e.g. `v0.10.0`                   |
| `{{repo.owner}}` · `{{repo.name}}` · `{{repo.fullName}}` | `some-user` · `some-repo` · `some-user/some-repo` |
| `{{platform}}`                                           | `process.platform`: `linux` `darwin` `win32`      |
| `{{arch}}`                                               | `process.arch`: `x64` `arm64` `arm`               |

Helpers: `{{stripPrefix release.tag "v"}}` → `0.10.0`, `{{trim x}}`, and
`{{#switch v}}{{#case "a"}}…{{/case}}{{#default}}…{{/default}}{{/switch}}` to
remap a value. `{{~ ~}}` trims surrounding whitespace so a multi-line template
folds into one line.

```yaml
# -> mytool-2.40.0-linux-x64.tar.gz  (tag v2.40.0 on linux/x64)
assets: mytool-{{stripPrefix release.tag "v"}}-{{platform}}-{{arch}}.tar.gz
```

`platform`/`arch` are Node's raw values, so remap them to a release's naming per
OS (Linux/x64 → `*cargo-*linux_amd64*`):

```yaml
- uses: romnn/action-release-download@main
  with:
    repo: romnn/cargo-feature-combinations
    expected-matching-asset-count: 2
    # prettier-ignore
    assets: |
      - >-
        *cargo-*
        {{~#switch platform ~}}
          {{~#case "win32"~}}windows{{~/case~}}
          {{~#default~}}{{~platform~}}{{~/default~}}
        {{~/switch~}}
        _
        {{~#switch arch ~}}
          {{~#case "x64"~}}amd64{{~/case~}}
          {{~#default~}}{{~arch~}}{{~/default~}}
        {{~/switch~}}
        *
```

**Matching** is glob-based (`*`, `?`, `[abc]`, `{a,b}`). Escape a metacharacter
with `\` to match it literally (`app\*.zip`), and wrap patterns beginning with
`*` or `{` in the `- >-` block form above — bare, YAML misreads them.

#### Library

```bash
npm install action-get-release
```

```ts
import { Repo } from "action-get-release";

const repo = new Repo({
  repo: "romnn/cargo-feature-combinations",
  token: process.env.GITHUB_TOKEN,
});
const release = await repo.getReleaseByTag("v0.10.0"); // or repo.getLatestRelease()
const { file, unpacked } = await release.downloadAsset(
  "cargo-fc_0.10.0_linux_amd64.tar.gz",
  { dest: "downloads" }, // an existing directory, by default RUNNER_TEMP
);
```
