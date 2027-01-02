/**
 * make-release —— 发版打包脚本（ADR-0007 v2:免费分发,Releases 三渠道;§10.13 双通道）。
 *
 * 产物（dist/release/）：
 *  - stable: RoboATC_<ver>_universal.dmg + .app.tar.gz（后者 = updater 制品,签名后推 Releases）
 *  - beta:   常青名 RoboATC_beta_universal.{dmg,app.tar.gz}——随 beta 分支构建滚动,
 *            上传时 --clobber 覆盖,latest.json 的 url 恒指 /releases/download/beta/
 *  - latest.json（updater 端点文件——stable 推「最新」固定名下载位;beta 推 beta 标签位）
 *  - SHA256SUMS.txt
 * 前置：TAURI_SIGNING_PRIVATE_KEY 环境变量（或 .tauri/roboatc-updater.key 的内容）。
 * 运行：npm run release -- <版本号> [beta]（版本号写入 tauri.conf 后构建;
 *       beta 版本号须 > stable 现行版,且 > 上一个 beta 构建——semver pre-release 反而更小）
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 必须从 Contents/MacOS/ 迁入 Contents/Resources/ 的全部 Node CJS sidecar（与 prepare-sidecars.mjs 及 tauri.conf.json 对齐） */
const SIDECAR_CJS_FILES = ['roboatc-sim.cjs', 'roboatc-multids.cjs', 'roboatc-radio.cjs'];

/** 核对 sidecar 迁移清单与 prepare-sidecars.mjs / tauri.conf.json 严格一致，防新增 sidecar 漏迁致签名解包失败 */
function assertSidecarManifestConsistent(rootDir, tauriConf) {
  const prepPath = join(rootDir, 'scripts', 'prepare-sidecars.mjs');
  const prepSrc = readFileSync(prepPath, 'utf8');
  const prepCjs = [...prepSrc.matchAll(/name:\s*['"]([^'"]+\.cjs)['"]/g)].map((m) => m[1]);
  const confCjs = (tauriConf?.bundle?.externalBin ?? [])
    .map((entry) => basename(String(entry)))
    .filter((name) => name.endsWith('.cjs'));
  const expected = [...new Set([...prepCjs, ...confCjs])].sort();
  const actual = [...SIDECAR_CJS_FILES].sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error(
      `make-release.mjs sidecar 清单漂移：期望 ${JSON.stringify(expected)}（源自 prepare-sidecars.mjs + tauri.conf.json），实际 ${JSON.stringify(actual)}`,
    );
  }
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'dist', 'release');

const version = process.argv[2];
const channel = process.argv[3] === 'beta' ? 'beta' : 'stable';
if (!version) {
  console.error('用法: npm run release -- <版本号> [beta]   例: 0.1.1 / 0.2.1-pre.2 beta');
  process.exit(1);
}
// beta 通道资产名不带版本(常青,clobber 滚动);stable 保持版本名(历史 Release 可追溯)
const dmgName = channel === 'beta' ? 'RoboATC_beta_universal.dmg' : `RoboATC_${version}_universal.dmg`;

/**
 * 外围版本面回填（2026-09-18 补):Cargo.toml / Homebrew cask 过去靠手改,
 * 0.1.1→0.2.0 期间三处同时漂移（crate 停在 0.1.0、cask 停在 0.1.1 + _aarch64 资产名 + 旧仓库名大小写）。
 * 现在发版即回填,正则失配直接失败——宁可发版中断,也不要发布物与仓库描述各说各话。
 */
function replaceOnce(path, re, replacement, label) {
  const text = readFileSync(path, 'utf8');
  const m = text.match(re);
  if (!m) throw new Error(`${label}: 在 ${path} 中找不到匹配 ${re}——模板变了?`);
  writeFileSync(path, text.replace(re, replacement));
  console.log(`回填 ${label} → ${replacement.includes(version) ? version : 'ok'}`);
}

/** 同步 Rust crate 版本（package 段 + Cargo.lock 里 roboatc-console 那一条） */
function syncCrateVersions(ver) {
  const dir = join(ROOT, 'apps', 'console', 'src-tauri');
  replaceOnce(join(dir, 'Cargo.toml'), /^version = "[^"]*"/m, `version = "${ver}"`, 'Cargo.toml package.version');
  replaceOnce(
    join(dir, 'Cargo.lock'),
    /(name = "roboatc-console"\nversion = ")[^"]*(")/,
    `$1${ver}$2`,
    'Cargo.lock roboatc-console',
  );
}

/** 同步 Homebrew cask 的版本与 dmg 校验和（stable 通道专属——beta 走应用内更新,不进 cask） */
function syncHomebrewCask(ver, dmgSha256) {
  const p = join(ROOT, 'packaging', 'homebrew', 'roboatc.rb');
  replaceOnce(p, /^  version "[^"]*"/m, `  version "${ver}"`, 'cask version');
  replaceOnce(p, /^  sha256 "[^"]*"/m, `  sha256 "${dmgSha256}"`, 'cask sha256');
}

// 1) 版本号写入 tauri.conf（package 与 tauri.conf 的 version 同步）
const confPath = join(ROOT, 'apps', 'console', 'src-tauri', 'tauri.conf.json');
const conf = JSON.parse(readFileSync(confPath, 'utf8'));
assertSidecarManifestConsistent(ROOT, conf);
conf.version = version;
writeFileSync(confPath, JSON.stringify(conf, null, 2));
console.log(`版本 → ${version}`);
syncCrateVersions(version);

// 2) 构建（updater 制品由 createUpdaterArtifacts 生成,签名需私钥环境变量）
const primaryKeyPath = join(ROOT, '.tauri', 'roboatc-updater.key');
const legacyKeyPath = join(ROOT, '.tauri', 'ghpaths-updater.key');
const keyPath = existsSync(primaryKeyPath) ? primaryKeyPath : legacyKeyPath;
if (!process.env.TAURI_SIGNING_PRIVATE_KEY && existsSync(keyPath)) {
  process.env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(keyPath, 'utf8');
  process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = '';
}
// 只打 .app——dmg 由下方 hdiutil 自产（create-dmg 的 AppleScript 流程在无头会话不可靠,
// 且失败时会顺手删掉已存在的 dmg,故完全绕开）
// universal（Apple Silicon + Intel 双架构;2026-08-30 起首版即 universal 单产物）
const TGT = 'universal-apple-darwin';
const STU = join(ROOT, 'apps', 'console', 'src-tauri', 'target', TGT, 'release'); // 产物在 target/<triple>/release/
console.log(`构建 Tauri（--target ${TGT} --bundles app）…`);
execSync(`npx tauri build --target ${TGT} --bundles app`, { cwd: join(ROOT, 'apps', 'console'), stdio: 'inherit', env: process.env });

// 2026-09-07 修复:tauri 的 linker-signed adhoc 签名只 seal 主二进制,Resources(icon.icns 等)
// 在 seal 之外——quarantine 下 Gatekeeper 报"已损坏"而非"仍要打开"。
// 修复:--deep ad-hoc 重签,把 Resources 一并 seal 进签名。
const builtApp = join(STU, 'bundle', 'macos', 'RoboATC.app');
if (!existsSync(builtApp)) throw new Error(`构建产物缺失: ${builtApp}`);

// sidecar 脚本挪出 Contents/MacOS/(2026-09-27 密封加固):MacOS/ 里的非 Mach-O 文件会被
// --deep 写 com.apple.cs.* xattr 签名——updater 的 Rust tar 纯文件解包丢 xattr,装出的
// app 严格校验必挂("subcomponent not signed")。Resources/ 里它们只是哈希密封的资源;
// sidecar 由 bundled node 解释执行,不靠执行位/所在目录(lib.rs 已做 Resources 回退查找)。
const resDir = join(builtApp, 'Contents', 'Resources');
const macosDir = join(builtApp, 'Contents', 'MacOS');
mkdirSync(resDir, { recursive: true });
for (const f of SIDECAR_CJS_FILES) {
  const from = join(macosDir, f);
  if (existsSync(from)) {
    renameSync(from, join(resDir, f));
    console.log(`sidecar 挪位 → Resources/${f}（MacOS/ 只留内嵌签名的 Mach-O）`);
  }
}
const leftoverCjs = existsSync(macosDir) ? readdirSync(macosDir).filter((f) => f.endsWith('.cjs')) : [];
if (leftoverCjs.length > 0) {
  throw new Error(`Contents/MacOS/ 仍有未迁移的 .cjs sidecar（会触发 xattr 签名解包失败）: ${leftoverCjs.join(', ')}`);
}

// 注入浅/深双外观 AppIcon 目录（Assets.car + CFBundleIconName），让
// Finder/启动台/Dock 图标随系统外观切换（2026-11-17）。必须在下方
// codesign 重签之前执行，注入资源才会被密封进签名。
execSync(`zsh ${JSON.stringify(join(ROOT, 'scripts', 'apply-dark-icon.sh'))} ${JSON.stringify(builtApp)}`, { stdio: 'inherit' });

// 剥 FinderInfo(2026-09-27 固化 9-20 手工法):仓库在 iCloud 同步区,fileproviderd 会给
// 目录秒挂 com.apple.FinderInfo——它是 strict verify 的 disallowed xattr("detritus not
// allowed"),且会经 dmg 暂存/UDZO 带进发布物,装出即触发 Gatekeeper"已损坏"。
execSync(`xattr -dr com.apple.FinderInfo ${JSON.stringify(builtApp)} || true`);
console.log('codesign --deep 重签(修复 resources seal)…');
execSync(`codesign --force --deep --sign - ${JSON.stringify(builtApp)}`, { stdio: 'inherit' });
// 重签后严格校验门禁(2026-09-27):发版产物必须过 --deep --strict,不过即中断
execSync(`codesign --verify --deep --strict ${JSON.stringify(builtApp)}`, { stdio: 'inherit' });
console.log('重签后严格校验通过');

// 3) 收集产物
mkdirSync(OUT, { recursive: true });
let dmgSrc = join(STU, 'bundle', 'dmg', dmgName);
{
  // 2026-09-07 修复:无条件重打——此前 existsSync 判断会命中历史残留 dmg
  // (如 0.1.1),导致"发 0.2.0 实际装出 0.1.1"的错版事故
  console.log('hdiutil 打 dmg(含 RoboATC.app + Applications 符号链接)…');
  mkdirSync(dirname(dmgSrc), { recursive: true });
  // 2026-09-06 复查修复:兜底源必须是本次 universal 构建产物。此前指向 target/release
  // （宿主架构历史构建）,打出来的"universal" dmg 实为过期单架构旧版——Intel Mac 直接不可运行。
  const dmgAppSrc = join(STU, 'bundle', 'macos', 'RoboATC.app');
  if (!existsSync(dmgAppSrc)) throw new Error(`未找到 universal 构建产物 ${dmgAppSrc}`);
  // 2026-09-07 修复:先组装"RoboATC.app + Applications 符号链接"的暂存目录,
  // 用户打开 dmg 后可拖拽安装(此前只有裸 .app,无拖拽目标)。
  const dmgStage = join(STU, 'bundle', 'dmg', 'stage');
  rmSync(dmgStage, { recursive: true, force: true });
  mkdirSync(dmgStage, { recursive: true });
  execSync(`cp -R ${JSON.stringify(dmgAppSrc)} ${JSON.stringify(join(dmgStage, 'RoboATC.app'))}`);
  execSync(`xattr -dr com.apple.FinderInfo ${JSON.stringify(join(dmgStage, 'RoboATC.app'))} || true`); // iCloud 区再挂的 FinderInfo 不能进 dmg
  execSync(`ln -s /Applications ${JSON.stringify(join(dmgStage, 'Applications'))}`);
  execSync(
    `hdiutil create -volname RoboATC -srcfolder ${JSON.stringify(dmgStage)} -ov -format UDZO ${JSON.stringify(dmgSrc)}`,
    { stdio: 'inherit' },
  );
}
copyFileSync(dmgSrc, join(OUT, dmgName));

// dmg 内容校验（2026-09-06 补:tar.gz 一直有 lipo 断言,dmg 此前裸奔——装进 dmg 的
// 同样必须版本一致 + 双架构,防"文件名 universal、内容过期宿主构建"再次溜出去）
console.log('校验 dmg 内容（版本 + 双架构）…');
// 先卸载可能残留的同名旧卷(避免挂到 "RoboATC 1" 导致校验路径不匹配)
try { execSync('hdiutil detach -quiet /Volumes/RoboATC'); } catch { /* 没挂载就算了 */ }
execSync(`hdiutil attach -nobrowse -readonly -quiet ${JSON.stringify(join(OUT, dmgName))}`);
try {
  const dmgApp = '/Volumes/RoboATC/RoboATC.app';
  const dmgVer = execSync(`defaults read ${dmgApp}/Contents/Info.plist CFBundleShortVersionString`).toString().trim();
  const dmgArchs = execSync(`lipo -archs ${dmgApp}/Contents/MacOS/roboatc-console`).toString().trim();
  if (dmgVer !== version || !dmgArchs.includes('x86_64') || !dmgArchs.includes('arm64')) {
    throw new Error(`dmg 内容与产物不符: version=${dmgVer}(期望 ${version}) archs=${dmgArchs}`);
  }
  execSync(`codesign --verify --deep --strict ${dmgApp}`, { stdio: 'inherit' }); // 含 FinderInfo 污染检测
  console.log(`dmg 内容确认: ${dmgVer} ${dmgArchs}(严格校验过)`);
} finally {
  execSync('hdiutil detach -quiet /Volumes/RoboATC');
}

// updater 制品:自产（Tauri 的 createUpdaterArtifacts 在本机未产出——直接对 .app
// 打 tar.gz 并用 tauri signer 签名,即 updater 制品的定义）
const appDir = join(STU, 'bundle', 'macos', 'RoboATC.app');
if (!existsSync(appDir)) throw new Error(`未找到 ${appDir}`);
// 双架构断言:universal 产物必须同时含 arm64+x86_64
const lipo = execSync(`lipo -archs ${JSON.stringify(join(appDir, 'Contents', 'MacOS', 'roboatc-console'))}`).toString().trim();
if (!lipo.includes('x86_64') || !lipo.includes('arm64')) throw new Error(`非 universal 产物(archs=${lipo})`);
console.log(`双架构确认: ${lipo}`);
const tarSrc = join(STU, 'bundle', 'macos', 'RoboATC.app.tar.gz');
const sigSrc = tarSrc + '.sig';
console.log('生成 updater 制品（tar.gz + minisign 签名）…');
// COPYFILE_DISABLE=1(2026-09-27 E2E 实锤):macOS bsdtar 默认把签名等扩展属性存成
// ._* AppleDouble 成员——updater 的 Rust tar 解包器遇到 `._RoboATC.app` 直接 unpack
// 失败(静默装不上);9-18 起 codesign --deep 重签让载荷必带 12 条 ._ 成员,必须禁掉。
execSync(`tar -czf ${JSON.stringify(tarSrc)} -C ${JSON.stringify(join(STU, 'bundle', 'macos'))} RoboATC.app`, {
  env: { ...process.env, COPYFILE_DISABLE: '1' },
});
// 制品断言:tar 成员里不得有任何 AppleDouble 残留(tar -t 会隐藏 ._,必须走 python 原始列表)
const tarMembers = execSync(`python3 -c "import tarfile,sys;[sys.stdout.write(m.name+'\\n') for m in tarfile.open(sys.argv[1])]" ${JSON.stringify(tarSrc)}`)
  .toString().split('\n').filter(Boolean);
const appleDouble = tarMembers.filter((n) => n.startsWith('._') || n.includes('/._'));
if (appleDouble.length > 0) throw new Error(`updater 制品含 AppleDouble 成员 ${appleDouble.length} 条(首条 ${appleDouble[0]})——COPYFILE_DISABLE 未生效?`);
console.log(`制品断言通过: ${tarMembers.length} 成员,零 AppleDouble`);
const signEnv = { ...process.env };
delete signEnv.TAURI_SIGNING_PRIVATE_KEY; // 环境变量形式的私钥与 -f 路径互斥
execSync(
  `npx tauri signer sign -f ${JSON.stringify(keyPath)} --password "" ${JSON.stringify(tarSrc)}`,
  { cwd: join(ROOT, 'apps', 'console'), stdio: 'inherit', env: signEnv },
);
if (!existsSync(sigSrc)) throw new Error('签名文件未生成');
const tarName = channel === 'beta' ? 'RoboATC_beta_universal.app.tar.gz' : `RoboATC_${version}_universal.app.tar.gz`;
copyFileSync(tarSrc, join(OUT, tarName));
const signature = readFileSync(sigSrc, 'utf8').trim();

// 解包侧严格校验门禁(2026-09-27 密封加固):模拟 updater 的 Rust tar 纯文件解包
// (丢全部 xattr)后,codesign --deep --strict 必须仍通过——防"依赖 xattr 的签名"
// 再次溜进载荷(此前 .cjs 在 MacOS/ 下正是这么坏的)。
{
  // 解包校验必须在 iCloud 树外——Documents 内 fileproviderd 会给解出目录秒挂
  // FinderInfo,strict verify 必假阳性(2026-09-27 实测:删掉后秒被挂回)
  const sealtmp = mkdtempSync(join(tmpdir(), 'roboatc-sealcheck-'));
  execSync(`tar -xzf ${JSON.stringify(join(OUT, tarName))} -C ${JSON.stringify(sealtmp)}`);
  execSync(`codesign --verify --deep --strict ${JSON.stringify(join(sealtmp, 'RoboATC.app'))}`, { stdio: 'inherit' });
  rmSync(sealtmp, { recursive: true, force: true });
  console.log('解包侧严格校验通过(纯文件解包后仍满足密封)');
}

// 4) latest.json（端点文件;url 指向 Releases 固定下载名——版本无关,更新只改 json）
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
// notes 取 CHANGELOG.md 最新版本节（## <version> 到下一个 ## 之间）——发版说明与仓库 CHANGELOG 同源。
// 2026-09-06 复查修复:①\Z 在 JS 正则是字面量 Z 而非结尾锚——最末版本节取不到（静默兜底标题）、
// 节内出现大写 Z 会被截断,改用真结尾锚 $(?![\s\S]);②版本号加正则转义 + 边界断言,
// 防发 0.2.1 时误取排在前面的 0.2.1-pre 节。
const changelogPath = join(ROOT, 'CHANGELOG.md');
let notes = `RoboATC ${version}`;
if (existsSync(changelogPath)) {
  const cl = readFileSync(changelogPath, 'utf8');
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = cl.match(new RegExp(`^## ${esc}(?![\\w.+-])[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm'));
  if (m) notes = `${version} 更新:\n` + m[1].split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}
const latest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: Object.fromEntries(
    // 平台键多路并表(2026-09-27 E2E 实锤):tauri-plugin-updater 2.10.1 的回退链是
    // [`darwin-{arch}-app`, `darwin-{arch}`]——单写 darwin-universal 时 2.10.x 客户端
    // 直接 TargetsNotFound(更新静默失败);老代客户端(2.8-)又认 universal。五键同指
    // 同一 universal 制品,新老通吃:universal(老)+两架构(裸)+两架构(-app,新)。
    ['darwin-universal', 'darwin-aarch64', 'darwin-aarch64-app', 'darwin-x86_64', 'darwin-x86_64-app'].map((k) => [k, {
      signature,
      // stable 资产在 v<version> Release;beta 资产在常青 beta 标签 Release(clobber 滚动)
      url: channel === 'beta'
        ? `https://github.com/LYT259/RoboATC/releases/download/beta/${tarName}`
        : `https://github.com/LYT259/RoboATC/releases/download/v${version}/${tarName}`,
    }]),
  ),
};
writeFileSync(join(OUT, 'latest.json'), JSON.stringify(latest, null, 2));
writeFileSync(join(OUT, 'SHA256SUMS.txt'), [[dmgName, sha256(join(OUT, dmgName))], [tarName, sha256(join(OUT, tarName))]].map(([n, h]) => `${h}  ${n}`).join('\n') + '\n');

// 5) 外围回填:stable 发版把 cask 的版本 + 本次 dmg 校验和写进模板（beta 是常青预发布位,不进 brew）。
//    注意:cask 的 sha256 必须与**实际上传**的 dmg 字节一致——若事后重传产物,须重跑本步或手改。
if (channel === 'stable') syncHomebrewCask(version, sha256(join(OUT, dmgName)));

console.log(`\n发版产物 → dist/release/（通道: ${channel}）`);
for (const f of [dmgName, tarName, 'latest.json', 'SHA256SUMS.txt']) console.log(`  - ${f}`);
if (channel === 'beta') {
  console.log(`\n发布步骤（beta 通道,常青 beta 标签随 beta 分支滚动）:`);
  console.log(`  1. 首次: gh release create beta --target <beta分支顶> --prerelease dist/release/{${dmgName},${tarName},latest.json,SHA256SUMS.txt}`);
  console.log(`  2. 滚动: 重新打标签后 gh release upload beta dist/release/{${dmgName},${tarName},latest.json,SHA256SUMS.txt} --clobber`);
  console.log(`     （标签 beta 移到新提交: git push --force origin beta:refs/tags/beta）`);
  console.log(`  3. 版本号须 > stable 现行版且 > 上一 beta 构建（semver: 0.2.1-pre.2 > 0.2.1-pre > 0.2.0）`);
} else {
  console.log(`\n发布步骤（stable 通道）:`);
  console.log(`  1. tag v${version} 并推 Release,上传 dist/release/ 全部文件`);
  console.log(`  2. latest.json 同时作为 latest 资产固定名上传（updater 端点直达）`);
  console.log(`  3. Releases 页贴 docs/RELEASE.md 三渠道教程`);
}
