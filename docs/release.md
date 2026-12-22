# GitHub Release distribution / GitHub Release 发行

Agent Plus is distributed via GitHub, not the npm registry. Keep the existing
`release` branch with its prebuilt automation runtime and versioned package.
Branch installs (`github:TNJ2026/dsh-plugin-agent-plus#release`) can continue
following that branch; archive installs follow the published GitHub Release.

## New stable releases

1. Follow [the automation build instructions](../automation/README.md), test
   the plugin, and prepare the existing release branch with the built runtime
   and release manifest. Set its package version to the new stable version.
2. Create the version tag on that release commit (not on main). From the main
   source checkout, run, for example:

   ```sh
   npm run pack:release -- v0.38.4
   ```

   The command packs the committed tag, checks the name/version and packaged
   automation runtime, and writes two byte-identical archives under
   `release-artifacts/v0.38.4/`:
   `dsh-plugin-agent-plus-0.38.4.tgz` (legacy/versioned) and
   `dsh-plugin-agent-plus.tgz` (fixed name). It does not publish anything.
3. Push the release commit and tag, then create a draft GitHub Release with
   **both** files and publish it as a stable release after upload. Do not publish to npm. Keep the fixed filename exactly the
   same in every stable release. Do not advertise the release until both
   assets are uploaded.
4. Verify the tag's package.json and the fixed-name asset at
   `https://github.com/TNJ2026/dsh-plugin-agent-plus/releases/latest/download/dsh-plugin-agent-plus.tgz`.

## Existing release migration

For an already published version, do not rebuild or replace the existing
versioned archive. Download the original asset, check its SHA-256, and upload
a byte-identical copy named `dsh-plugin-agent-plus.tgz` to the same release.
No new version is required for this alias. For example, after verifying the
original v0.38.3 artifact:

```sh
gh release upload v0.38.3 ./dsh-plugin-agent-plus.tgz --repo TNJ2026/dsh-plugin-agent-plus
```

## Plugin Market (dsh-market)

Once the fixed-name asset exists, change the Agent Plus catalog entry's
`tarball` to the following URL; do not introduce an npm mapping:

```yaml
tarball: https://github.com/TNJ2026/dsh-plugin-agent-plus/releases/latest/download/dsh-plugin-agent-plus.tgz
```

The catalog migration is a separate change in awesome-dsh-plugin. Verify
the published catalog, then enable update checks under Plugin Market →
Installed and test with a version-pinned GitHub Release installation.
The market resolves the latest published stable tag, verifies its manifest
and asset, and offers the pinned archive URL. An older versioned GitHub
archive URL can be recognized; local-file and Git-branch installs are
different sources. Do not uninstall existing users or change their data.

## 中文说明

- 保留现有 `release` 分支及预构建定时任务组件；先完成正常发行准备，再在
  发行提交上打稳定版 tag。不要直接从 main 的开发版本打发行包。
- 从 main 运行 `npm run pack:release -- vX.Y.Z`。校验 tag、包名、版本和必需
  运行文件，生成版本化文件及固定文件名两个内容完全相同的包。
- 每次 GitHub Release 同时上传两个文件，不发布 npm。已发布的旧版本直接复制
  原始版本化归档为固定文件名即可，无需升版本或替换原文件。
- 固定文件上传成功后，再提交社区目录 PR，将 tarball 改为上述 latest 地址。
  确认公开目录生效后，开启 dsh-market 的已安装页更新检查。
- GitHub 分支安装继续跟踪原分支；本地文件安装与 Release URL 安装来源不同。
