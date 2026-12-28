# 发布流程（插件 npm + Helper APK）

本项目有两个独立版本序列：

- **插件**：`dsh-android-control` 的 npm 版本（根 `package.json` / `plugin/package.json` 保持一致），tag 为 `v<版本>`。
- **Helper APK**：`helper/build.gradle` 的 `versionName` / `versionCode`，tag 为 `helper-v<版本>`；Android `applicationId` 固定为 `com.magiccrazyman.dsh.androidcontrol`，`versionCode` 每次发布必须递增。

发布由两个 GitHub Actions workflow 完成：

- `.github/workflows/release-helper.yml`：构建、签名并发布 helper APK；创建 `helper-v<版本>` GitHub Release，上传签名 APK、`helper-manifest.json` 和 `SHA256SUMS`。
- `.github/workflows/release-plugin.yml`：校验 tag 与版本；从 `helper-v<版本>` Release 下载并校验 APK 与 manifest，注入 npm 包的 `plugin/assets/`；运行离线检查、发布 npm、创建插件 GitHub Release。

本地/Agent 负责准备版本、CHANGELOG、构建 client、提交和推送 tag；签名密钥不放在本地 agent 环境里。签名 APK 与 manifest 不提交到 git，只存在于 GitHub Release 和 npm 发布包中。

## 一次性配置

在 GitHub 仓库 `Settings → Secrets and variables → Actions` 中配置：

| 名称 | 类型 | 内容 |
|---|---|---|
| `DSH_HELPER_KEYSTORE_B64` | Secret | 正式 keystore（`.p12`/`.jks`）的 base64 |
| `DSH_HELPER_KEYSTORE_PASSWORD` | Secret | keystore 密码 |
| `DSH_HELPER_KEY_PASSWORD` | Secret | 私钥密码（PKCS12 通常与 keystore 密码相同） |
| `DSH_HELPER_KEY_ALIAS` | Variable | keystore 中的 key alias |
| `NPM_TOKEN` | Secret | 可发布 `dsh-android-control` 的 npm token（建议 granular token，仅发布权限） |

本机已有 keystore 时，可用 `gh` CLI 在不回显内容的情况下写入。先确认 alias（会安全提示输入 keystore 密码）：

```bash
keytool -list -keystore /home/magiccrazyman/.secrets/dsh-android-control/helper-apk-release/keystore.p12
```

写入 keystore base64 与 alias：

```bash
base64 -w0 /home/magiccrazyman/.secrets/dsh-android-control/helper-apk-release/keystore.p12 \
  | gh secret set DSH_HELPER_KEYSTORE_B64 --repo MagicCrazyMan/dsh-android-control
gh variable set DSH_HELPER_KEY_ALIAS --body '<keystore 中的 alias>' \
  --repo MagicCrazyMan/dsh-android-control
```

密码和 npm token 用交互式 `read` + stdin 写入（不放进命令行参数、不写入 shell 历史、不打印）：

```bash
read -rsp "Keystore password: " V; echo
printf '%s' "$V" | gh secret set DSH_HELPER_KEYSTORE_PASSWORD --repo MagicCrazyMan/dsh-android-control
unset V
read -rsp "Key password: " V; echo
printf '%s' "$V" | gh secret set DSH_HELPER_KEY_PASSWORD --repo MagicCrazyMan/dsh-android-control
unset V
read -rsp "npm token: " V; echo
printf '%s' "$V" | gh secret set NPM_TOKEN --repo MagicCrazyMan/dsh-android-control
unset V
```

密钥只保存在本地安全目录和 GitHub 加密 secret 中；不要提交 keystore、密码、`.env` 或生成的文件。可在仓库设置中保护 `main` 与 `helper-v*`/`v*` tag，避免非发布提交触发正式发布。

## 发布 Helper

仅在 helper 代码或版本变化时执行，并且必须先于插件发布：

1. 在 `helper/build.gradle` 中递增 `versionCode`、更新 `versionName`（例如 `'0.2.1'`）。
2. 更新 `CHANGELOG.md` 与 helper 文档；运行完整离线测试和真机验证。
3. 按功能分支流程合并到 `main`（squash），确认 `main` 干净。
4. 在 `main` 上创建并推送 tag：

   ```bash
   git switch main
   git pull --ff-only
   git tag -a helper-v0.2.1 -m "Helper APK 0.2.1"
   git push origin helper-v0.2.1
   ```

5. 等待并确认 workflow：

   ```bash
   gh run list --repo MagicCrazyMan/dsh-android-control --workflow "Release Helper APK"
   gh run watch <run-id> --repo MagicCrazyMan/dsh-android-control
   ```

   成功后 GitHub Release `helper-v0.2.1` 应包含 `dsh-android-control-helper-0.2.1.apk`、`helper-manifest.json`、`SHA256SUMS`。已有 release 的版本不会被覆盖；需要重发时先确认是否需要递增版本。

## 发布插件

1. 按 `AGENTS.md` 更新根 `package.json` 与 `plugin/package.json` 版本（保持一致）、README 当前版本与 `CHANGELOG.md`；运行 `npm run build:client` 并提交构建产物。
2. 确认当前 helper 的 `versionName` 对应一个已存在的 `helper-v<版本>` Release（helper 无变化时复用既有 release）。
3. 按功能分支流程合并到 `main`；在 `main` 上创建并推送 tag：

   ```bash
   git switch main
   git pull --ff-only
   git tag -a v0.24.0 -m "dsh-android-control 0.24.0"
   git push origin v0.24.0
   ```

4. 等待并检查：

   ```bash
   gh run list --repo MagicCrazyMan/dsh-android-control --workflow "Release Plugin"
   gh run watch <run-id> --repo MagicCrazyMan/dsh-android-control
   npm view dsh-android-control version
   gh release view v0.24.0 --repo MagicCrazyMan/dsh-android-control
   ```

workflow 会校验 tag/版本/签名/manifest sha256，把 APK 与 manifest 注入 npm 包后发布；如果 npm 版本已发布或 GitHub Release 已存在，会跳过对应步骤，便于失败后安全重跑。

## 本地构建与检查（不发布）

本地调试仍可构建 debug APK，或使用临时环境变量构建未签名的 release 变体；它们都不能作为发布资产：

```bash
export ANDROID_HOME=/path/to/android-sdk
./helper/gradlew -p helper testDebugUnitTest assembleDebug
./helper/gradlew -p helper assembleRelease   # 无签名 secret 时产物为 *-unsigned.apk
```

如需本地应急正式签名构建，密钥密码只在当前受信任终端通过 `read -rsp` 注入环境变量，使用 `--no-daemon`，构建完立即 `unset`；不要写进仓库或命令历史。发布前用 `apksigner verify`、`aapt dump badging` 和 helper 单元测试确认包名、版本、签名与 `com.magiccrazyman.dsh.androidcontrol` 一致。

### 临时正式签名 APK（不发布，可原地升级）

需要让已使用正式签名包名的手机提前验证修复、又希望后续正式版本可直接覆盖安装时，必须
使用与正式发布相同的签名密钥（本机为
`/home/magiccrazyman/.secrets/dsh-android-control/helper-apk-release/keystore.p12`），
并保持 `applicationId=com.magiccrazyman.dsh.androidcontrol`。临时包的 `versionCode`
必须高于手机当前版本、且低于下一次正式发布的 `versionCode`（例如临时
`versionCode 4` / `versionName '0.3.1-temp'`，正式 `0.3.1` 使用 `versionCode 5`）。
构建时临时修改 `helper/build.gradle` 的版本行，构建完成立即恢复，不要提交版本号变更：

```bash
cp helper/build.gradle /tmp/helper.build.gradle.orig
sed -i "s/versionCode 3/versionCode 4/; s/versionName '0.3.0'/versionName '0.3.1-temp'/" helper/build.gradle

export ANDROID_HOME=/mnt/nvme1t/magiccrazyman/dsh_control_android/.android-build-tools/android-sdk
export GRADLE_USER_HOME=/mnt/nvme1t/magiccrazyman/dsh_control_android/.android-build-tools/gradle-user-home
export DSH_HELPER_KEYSTORE=/home/magiccrazyman/.secrets/dsh-android-control/helper-apk-release/keystore.p12
# 用 keytool -list -keystore "$DSH_HELPER_KEYSTORE" 确认 alias
export DSH_HELPER_KEY_ALIAS='<keystore alias>'
read -rsp 'Keystore password: ' DSH_HELPER_KEYSTORE_PASSWORD; echo
read -rsp 'Key password: ' DSH_HELPER_KEY_PASSWORD; echo
export DSH_HELPER_KEYSTORE_PASSWORD DSH_HELPER_KEY_PASSWORD

./helper/gradlew -p helper testDebugUnitTest assembleRelease --no-daemon --console=plain
unset DSH_HELPER_KEYSTORE_PASSWORD DSH_HELPER_KEY_PASSWORD
cp /tmp/helper.build.gradle.orig helper/build.gradle
```

构建后用 `.android-build-tools/buildtools-unpack/android-15/apksigner verify --print-certs`
确认证书为 `CN=DSH Android Helper`、SHA-256 以 `3e7ba185...` 开头，并用 `aapt dump badging`
确认包名、`versionCode 4` 与 `0.3.1-temp`。若手机连接了 adb，使用
`adb -s <serial> install -r <apk>` 原位覆盖；否则把 APK 传到手机后通过系统安装器更新。
原位更新不会清除现有配对、Android Keystore 设备密钥、Shizuku 授权、无障碍启用状态和
电池优化白名单，但会杀掉 helper 进程导致 APP 连接短暂掉线，更新后重新打开 helper 并点
“启用并连接”即可。下一次正式包只要使用同一签名密钥且 `versionCode` 更高，就能直接升级。
