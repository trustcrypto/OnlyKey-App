/**
 * Release packaging for OnlyKey App 6.0
 *
 * Usage (on the target OS):
 *   npm run release
 *   npm run release -- --skip-audit
 *
 * Windows → releases/OnlyKey_<ver>.exe  (NSIS; requires makensis)
 *           releases/OnlyKey_Portable_<ver>.exe  (no install, no admin rights)
 * Linux   → releases/OnlyKey_<ver>_amd64.deb  (requires fakeroot + dpkg-deb)
 *           with --flatpak: releases/OnlyKey_<ver>_x86_64.flatpak instead
 *           (requires flatpak-builder, or the org.flatpak.Builder flatpak)
 * macOS   → releases/OnlyKey_<ver>.dmg  (universal arm64+x64 via lipo; hdiutil UDZO)
 *
 * Always stages a runnable app bundle under tmp/release/<name>/ before packaging.
 * On macOS, app.nw is the app payload only (not a nested nwjs.app).
 *
 * After a successful artifact, prints the unsigned path. Hashing for the
 * update channel happens later, on the SIGNED installer:
 *   npm run update-manifest -- --artifact releases/OnlyKey_<ver>.exe
 * (see `update-manifest.mjs`). Signing changes bytes; do not publish a hash
 * of this unsigned build. Channel env:
 *   ONLYKEY_UPDATE_MANIFEST_URL  — packaged package.json `manifestUrl`
 *                                  (wins over repo `manifest.json`)
 *   ONLYKEY_UPDATE_BASE_URL      — package URL prefix + packaged `updateBaseUrl`
 *
 * Client fetches are fail-closed (`redirect: 'error'`). If a staging GET throws
 * TypeError, dump `Location`; do not follow HTTP.
 */
import { execFileSync, execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNwjsDir } from './nw-runtime.mjs';
import {
  ensureOfficialNwjsApps,
  mergeUniversalApp,
  officialNwVersion,
} from './mac-universal.mjs';
import {
  DEFAULT_UPDATE_MANIFEST_URL,
  normalizeManifestUrl,
  normalizeUpdateBaseUrl,
} from './update-manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const tmpDir = path.join(rootDir, 'tmp', 'release');
const releasesDir = path.join(rootDir, 'releases');

const args = new Set(process.argv.slice(2));
const skipAudit = args.has('--skip-audit');
const flatpak = args.has('--flatpak');

export const FLATPAK_APP_ID = 'to.crp.OnlyKey';

function run(cmd, opts = {}) {
  console.log(`> ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd: rootDir, ...opts });
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
    } else if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * NW.js tarballs ship lib/*.so and pak files as mode 600/700. When those land
 * in /opt/OnlyKey owned by root, normal users cannot load libnw.so and the
 * desktop launcher does nothing. Force world-readable (+ executable where
 * needed) on the staged tree before packaging.
 */
function ensureWorldReadableTree(dir) {
  const walk = (p) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      fs.chmodSync(p, 0o755);
      for (const entry of fs.readdirSync(p)) walk(path.join(p, entry));
      return;
    }
    const base = path.basename(p);
    const ext = path.extname(p).toLowerCase();
    const needsExec =
      base === 'nw' ||
      base === 'nw.exe' ||
      base === 'chrome_crashpad_handler' ||
      ext === '.so' ||
      /^lib.+\.so(\.\d+)*$/.test(base) ||
      (st.mode & 0o111) !== 0;
    fs.chmodSync(p, needsExec ? 0o755 : 0o644);
  };
  walk(dir);
}

function replaceTemplate(str, vars) {
  return Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(`{{${k}}}`, String(v)), str);
}

function toVersionQuad(version) {
  const parts = String(version).split('.').map((part) => Number.parseInt(part, 10) || 0);
  while (parts.length < 4) parts.push(0);
  return parts.slice(0, 4).join('.');
}

function resolveCompanyName(manifest) {
  const author = manifest.author;
  if (typeof author === 'string') return author.replace(/\s*<.*>$/, '').trim();
  if (author && typeof author === 'object' && author.name) return author.name;
  return 'CryptoTrust';
}

function dirSizeKiB(dir) {
  let total = 0;
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else total += fs.statSync(full).size;
    }
  };
  walk(dir);
  return Math.max(1, Math.round(total / 1024));
}

function resolveMakensis() {
  if (process.env.MAKENSIS) return process.env.MAKENSIS;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\NSIS\\makensis.exe',
          'C:\\Program Files\\NSIS\\makensis.exe',
          'makensis',
        ]
      : ['makensis'];
  for (const candidate of candidates) {
    if (candidate === 'makensis' || fs.existsSync(candidate)) return candidate;
  }
  return 'makensis';
}

export function buildProductionPackageJson(source) {
  let manifestUrl = process.env.ONLYKEY_UPDATE_MANIFEST_URL;
  if (!manifestUrl) {
    try {
      const updateManifest = JSON.parse(
        fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8')
      );
      if (updateManifest.manifestUrl) manifestUrl = updateManifest.manifestUrl;
    } catch {
      /* optional */
    }
  }
  manifestUrl = normalizeManifestUrl(manifestUrl || DEFAULT_UPDATE_MANIFEST_URL);
  const updateBaseUrl = normalizeUpdateBaseUrl(process.env.ONLYKEY_UPDATE_BASE_URL);

  return {
    name: source.name,
    productName: source.productName,
    version: source.version,
    version_name: source.version_name || source.version,
    description: source.description,
    main: 'dist/index.html',
    manifestUrl,
    ...(updateBaseUrl ? { updateBaseUrl } : {}),
    'chromium-args': source['chromium-args'],
    window: {
      ...source.window,
      toolbar: false,
      inject_js_start: source.window?.inject_js_start || 'desktopInject.js',
    },
  };
}

/** Files that must ship next to package.json for desktop shell. */
export const DESKTOP_SHELL_FILES = [
  'userPreferences.cjs',
  'desktopBg.cjs',
  'desktopInject.js',
  'loginAutostart.cjs',
  'flatpakPortal.cjs',
];

/**
 * Names that belong in Contents/Resources/app.nw. Everything else in the
 * staged tree (nwjs.app, Chromium locales, credits.html, …) is runtime and
 * must not be nested inside the .app payload.
 */
export const APP_NW_ALLOWLIST = new Set([
  'dist',
  'icon.png',
  'package.json',
  'resources',
  'node_modules',
  ...DESKTOP_SHELL_FILES,
]);

/**
 * Vite bundles react, react-dom, zustand, openpgp, and js-sha256 into dist/.
 * Only sshpk is loaded via require() at runtime (externalized in vite.config.ts).
 * Login autostart is loginAutostart.cjs in the desktop shell; it does not use
 * the auto-launch package (that package registered Windows startup as "nw"
 * and piled up macOS login items).
 */
export const RUNTIME_DEPS = ['sshpk'];

/**
 * Every package the RUNTIME_DEPS load, as package-lock.json `packages` keys
 * (`node_modules/x`, or a nested `node_modules/a/node_modules/x`).
 *
 * Copying the package name alone ships it WITHOUT its own dependencies.
 * sshpk needs asn1 and the rest of its tree; a missing one throws inside the
 * packaged app.
 *
 * Resolution follows node's: the nearest node_modules above the requiring
 * package first, then the top level. A dependency the lock does not have is
 * an error unless it is optional.
 */
export function runtimeDependencyClosure(lock, roots = RUNTIME_DEPS) {
  const pkgs = (lock && lock.packages) || {};
  const found = new Set();
  const queue = roots.map((name) => `node_modules/${name}`);
  while (queue.length) {
    const key = queue.shift();
    if (found.has(key)) continue;
    if (!pkgs[key]) throw new Error(`release: ${key} is not in package-lock.json`);
    found.add(key);
    const meta = pkgs[key];
    const optional = meta.optionalDependencies || {};
    for (const dep of Object.keys({ ...(meta.dependencies || {}), ...optional })) {
      let at = key;
      let resolved = null;
      for (;;) {
        const candidate = `${at}/node_modules/${dep}`;
        if (pkgs[candidate]) { resolved = candidate; break; }
        const cut = at.lastIndexOf('/node_modules/');
        if (cut < 0) break;
        at = at.slice(0, cut);
      }
      if (!resolved && pkgs[`node_modules/${dep}`]) resolved = `node_modules/${dep}`;
      if (!resolved) {
        if (dep in optional) continue;
        throw new Error(`release: ${key} needs ${dep}, which package-lock.json does not have`);
      }
      queue.push(resolved);
    }
  }
  return [...found].sort();
}

/**
 * Load every RUNTIME_DEP from the staged payload, in a child node, and fail
 * unless everything it loaded came from inside the payload. The payload sits
 * under the repo (tmp/release), so a missing package would otherwise be found
 * by node walking up to the repo's own node_modules and the check would pass.
 */
export function verifyStagedRuntimeDeps(destDir, roots = RUNTIME_DEPS) {
  const script = [
    "const path = require('node:path');",
    "const { createRequire } = require('node:module');",
    // realpath: require.cache keys are real paths (macOS /tmp is /private/tmp).
    "const dir = require('node:fs').realpathSync(path.resolve(process.argv[1]));",
    "const req = createRequire(path.join(dir, 'package.json'));",
    'for (const dep of JSON.parse(process.argv[2])) req(dep);',
    'const outside = Object.keys(require.cache).filter((f) => !f.startsWith(dir + path.sep));',
    "if (outside.length) { console.error('loaded from outside the app payload:\\n  ' + outside.join('\\n  ')); process.exit(1); }",
  ].join('\n');
  execFileSync(process.execPath, ['-e', script, destDir, JSON.stringify(roots)], { stdio: 'inherit' });
}

// Keep only English locale files. Handles Windows/Linux locales/,
// macOS .app bundle Contents/Resources/locales/, macOS framework
// Contents/Frameworks/*.framework/Libraries/Languages/ (incl. Versions/A/),
// and a recursive scan fallback.
function stripLocaleDir(dirPath) {
  if (!fs.existsSync(dirPath)) return false;
  const keep = new Set(['en-US.pak', 'en-US.pak.info']);
  for (const entry of fs.readdirSync(dirPath)) {
    if (!keep.has(entry)) {
      fs.unlinkSync(path.join(dirPath, entry));
    }
  }
  return true;
}

function findLocaleDirs(root, dirs = []) {
  if (!fs.existsSync(root)) return dirs;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'locales' || entry.name === 'Languages') {
        dirs.push(full);
      }
      if (entry.name === 'Frameworks' || entry.name === 'Versions' || entry.name === 'Contents') {
        findLocaleDirs(full, dirs);
      }
    }
  }
  return dirs;
}

function stripLocales(targetDir) {
  const candidates = [path.join(targetDir, 'locales')];

  // macOS: if nwjs.app exists as a subdirectory, base paths on it;
  // otherwise treat targetDir itself as the .app bundle root (Contents/ at top).
  const nwjsAppRoot = path.join(targetDir, 'nwjs.app');
  const macBase = fs.existsSync(path.join(nwjsAppRoot, 'Contents'))
    ? nwjsAppRoot
    : (fs.existsSync(path.join(targetDir, 'Contents')) ? targetDir : nwjsAppRoot);

  const contentsDir = path.join(macBase, 'Contents');
  if (fs.existsSync(contentsDir)) {
    candidates.push(path.join(contentsDir, 'Resources', 'locales'));
    const fwDir = path.join(contentsDir, 'Frameworks');
    if (fs.existsSync(fwDir)) {
      for (const fw of fs.readdirSync(fwDir)) {
        if (fw.endsWith('.framework')) {
          const fwPath = path.join(fwDir, fw);
          candidates.push(path.join(fwPath, 'Libraries', 'Languages'));
          const versionsPath = path.join(fwPath, 'Versions');
          if (fs.existsSync(versionsPath)) {
            for (const v of fs.readdirSync(versionsPath)) {
              candidates.push(path.join(versionsPath, v, 'Libraries', 'Languages'));
            }
          }
        }
      }
    }
  }

  // Fallback: recursively find any "locales" or "Languages" directories
  const recursiveDirs = findLocaleDirs(targetDir);
  for (const dir of recursiveDirs) {
    if (!candidates.includes(dir)) {
      candidates.push(dir);
    }
  }

  let stripped = 0;
  for (const dir of candidates) {
    if (stripLocaleDir(dir)) stripped++;
  }
  if (stripped > 0) {
    console.log(`Stripped non-English locales from ${stripped} locale directory(ies) (en-US.pak retained).`);
  }
}

export function copyAllowlistedAppPayload(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of APP_NW_ALLOWLIST) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(destDir, name);
    const st = fs.lstatSync(src);
    if (st.isDirectory()) copyDir(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

function copyAppPayloadFromRepo(destDir, manifest) {
  fs.mkdirSync(destDir, { recursive: true });
  copyDir(path.join(rootDir, 'dist'), path.join(destDir, 'dist'));
  fs.copyFileSync(path.join(rootDir, 'icon.png'), path.join(destDir, 'icon.png'));

  // Only copy runtime-needed resources (tray icon); platform-specific packaging
  // files (NSIS scripts, DMG backgrounds, deb control, etc.) are consumed
  // directly from rootDir/resources/ by the OS-specific build steps.
  const trayIconSrc = path.join(rootDir, 'resources', 'ok-tray-logo.png');
  if (fs.existsSync(trayIconSrc)) {
    const resourcesDest = path.join(destDir, 'resources');
    fs.mkdirSync(resourcesDest, { recursive: true });
    fs.copyFileSync(trayIconSrc, path.join(resourcesDest, 'ok-tray-logo.png'));
  }

  for (const desktopFile of DESKTOP_SHELL_FILES) {
    const src = path.join(rootDir, desktopFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(destDir, desktopFile));
    }
  }

  fs.writeFileSync(
    path.join(destDir, 'package.json'),
    `${JSON.stringify(buildProductionPackageJson(manifest), null, 2)}\n`
  );

  fs.mkdirSync(path.join(destDir, 'node_modules'), { recursive: true });
  const lock = JSON.parse(fs.readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8'));
  const closure = runtimeDependencyClosure(lock);
  for (const key of closure) {
    const src = path.join(rootDir, key);
    if (!fs.existsSync(src)) throw new Error(`release: ${key} is not installed - run npm ci first`);
    copyDir(src, path.join(destDir, key));
  }
  console.log(`Runtime modules staged: ${closure.map((k) => k.replace(/^.*node_modules\//, '')).join(', ')}`);
  verifyStagedRuntimeDeps(destDir);
}

function stageApplication(manifest) {
  const appDir = path.join(tmpDir, manifest.name);
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(releasesDir, { recursive: true });

  // On macOS the official runtime is merged separately into a universal .app.
  // Copying the host nwjs.app into the payload tree is what bloated the DMG.
  if (process.platform !== 'darwin') {
    console.log('Staging NW.js runtime + app…');
    copyDir(resolveNwjsDir(), appDir);
    stripLocales(appDir);
  } else {
    console.log('Staging app payload (NW.js runtime merged as a universal .app)…');
  }
  copyAppPayloadFromRepo(appDir, manifest);

  // Critical: NW runtime files often arrive mode 600/700; fix before package.
  ensureWorldReadableTree(appDir);

  return appDir;
}

async function buildWindowsInstaller(appDir, manifest) {
  const iconDest = path.join(appDir, 'icon.ico');
  fs.copyFileSync(path.join(rootDir, 'resources', 'windows', 'icon.ico'), iconDest);

  const finalName = `${manifest.name}_${manifest.version}.exe`;
  const nsiTemplate = fs.readFileSync(
    path.join(rootDir, 'resources', 'windows', 'installer.nsi'),
    'utf8'
  );
  const nsi = replaceTemplate(nsiTemplate, {
    name: manifest.name,
    productName: manifest.productName,
    version: manifest.version,
    versionQuad: toVersionQuad(manifest.version),
    companyName: resolveCompanyName(manifest),
    src: appDir.replace(/\\/g, '\\\\'),
    dest: path.join(releasesDir, finalName).replace(/\\/g, '\\\\'),
    icon: iconDest.replace(/\\/g, '\\\\'),
    setupIcon: path
      .join(rootDir, 'resources', 'windows', 'setup-icon.ico')
      .replace(/\\/g, '\\\\'),
    banner: path
      .join(rootDir, 'resources', 'windows', 'setup-banner.bmp')
      .replace(/\\/g, '\\\\'),
    prepareScript: path
      .join(rootDir, 'resources', 'windows', 'prepare-install.ps1')
      .replace(/\\/g, '\\\\'),
  });
  const nsiPath = path.join(tmpDir, 'installer.nsi');
  fs.writeFileSync(nsiPath, nsi);

  const destPath = path.join(releasesDir, finalName);
  if (fs.existsSync(destPath)) fs.unlinkSync(destPath);

  const makensis = resolveMakensis();
  console.log(`Building Windows installer with NSIS (${makensis})…`);
  await new Promise((resolve, reject) => {
    const proc = spawn(makensis, [nsiPath], { stdio: 'inherit' });
    proc.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`NSIS exited with code ${code}`))
    );
    proc.on('error', reject);
  });
  console.log(`Installer ready: ${destPath}`);
  return destPath;
}

/**
 * The portable .exe: an NSIS launcher that unpacks the same staged app into
 * %LOCALAPPDATA%\OnlyKey Portable\<version> and runs it, with
 * RequestExecutionLevel user, so no admin rights are needed (issue #266).
 * Run after buildWindowsInstaller(), which puts icon.ico into appDir.
 */
async function buildWindowsPortable(appDir, manifest) {
  const iconDest = path.join(appDir, 'icon.ico');
  if (!fs.existsSync(iconDest)) {
    fs.copyFileSync(path.join(rootDir, 'resources', 'windows', 'icon.ico'), iconDest);
  }
  const finalName = `${manifest.name}_Portable_${manifest.version}.exe`;
  const nsiTemplate = fs.readFileSync(
    path.join(rootDir, 'resources', 'windows', 'portable.nsi'),
    'utf8'
  );
  const nsi = replaceTemplate(nsiTemplate, {
    name: manifest.name,
    productName: manifest.productName,
    version: manifest.version,
    versionQuad: toVersionQuad(manifest.version),
    companyName: resolveCompanyName(manifest),
    src: appDir.replace(/\\/g, '\\\\'),
    dest: path.join(releasesDir, finalName).replace(/\\/g, '\\\\'),
    icon: iconDest.replace(/\\/g, '\\\\'),
  });
  const nsiPath = path.join(tmpDir, 'portable.nsi');
  fs.writeFileSync(nsiPath, nsi);

  const destPath = path.join(releasesDir, finalName);
  if (fs.existsSync(destPath)) fs.unlinkSync(destPath);

  const makensis = resolveMakensis();
  console.log(`Building Windows portable launcher with NSIS (${makensis})…`);
  await new Promise((resolve, reject) => {
    const proc = spawn(makensis, [nsiPath], { stdio: 'inherit' });
    proc.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`NSIS (portable) exited with code ${code}`))
    );
    proc.on('error', reject);
  });
  console.log(`Portable exe ready: ${destPath}`);
  return destPath;
}

async function buildLinuxDeb(appDir, manifest) {
  const packName = `${manifest.name}_${manifest.version}`;
  const packDir = path.join(tmpDir, `${packName}_deb`);
  const optApp = path.join(packDir, 'opt', manifest.name);

  fs.mkdirSync(optApp, { recursive: true });
  copyDir(appDir, optApp);

  // User-facing launcher wrapper (second-instance show + stale singleton cleanup)
  const launchSrc = path.join(rootDir, 'resources', 'linux', 'onlykey-launch');
  if (fs.existsSync(launchSrc)) {
    const launchDest = path.join(optApp, 'onlykey-launch');
    fs.copyFileSync(launchSrc, launchDest);
    fs.chmodSync(launchDest, 0o755);
  }

  // Desktop entry
  const desktopTpl = fs.readFileSync(path.join(rootDir, 'resources', 'linux', 'app.desktop'), 'utf8');
  const desktop = replaceTemplate(desktopTpl, {
    name: manifest.name,
    productName: manifest.productName,
    description: manifest.description,
    version: manifest.version,
    author: manifest.author,
  });
  const appsDir = path.join(packDir, 'usr', 'share', 'applications');
  fs.mkdirSync(appsDir, { recursive: true });
  fs.writeFileSync(path.join(appsDir, `${manifest.name}.desktop`), desktop);

  // udev rules
  const rulesSrc = path.join(rootDir, 'resources', 'linux', '49-onlykey.rules');
  if (fs.existsSync(rulesSrc)) {
    const rulesDir = path.join(packDir, 'etc', 'udev', 'rules.d');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.copyFileSync(rulesSrc, path.join(rulesDir, '49-onlykey.rules'));
  }

  // DEBIAN control + postinst
  const debianDir = path.join(packDir, 'DEBIAN');
  fs.mkdirSync(debianDir, { recursive: true });
  const controlTpl = fs.readFileSync(
    path.join(rootDir, 'resources', 'linux', 'DEBIAN', 'control'),
    'utf8'
  );
  const control = replaceTemplate(controlTpl, {
    name: manifest.name,
    description: manifest.description,
    version: manifest.version,
    author: manifest.author,
    size: dirSizeKiB(optApp),
  });
  fs.writeFileSync(path.join(debianDir, 'control'), control);

  const postinstSrc = path.join(rootDir, 'resources', 'linux', 'postinst');
  if (fs.existsSync(postinstSrc)) {
    const postinstDest = path.join(debianDir, 'postinst');
    fs.copyFileSync(postinstSrc, postinstDest);
    fs.chmodSync(postinstDest, 0o755);
  }

  // Re-apply world-readable perms after deb tree copy (copyFileSync preserves modes).
  ensureWorldReadableTree(optApp);
  const nwBin = path.join(optApp, 'nw');
  if (fs.existsSync(nwBin)) fs.chmodSync(nwBin, 0o755);

  const debFileName = `${packName}_amd64.deb`;
  const debPath = path.join(releasesDir, debFileName);
  if (fs.existsSync(debPath)) fs.unlinkSync(debPath);

  console.log('Building Debian package…');
  try {
    run(`fakeroot dpkg-deb -Zxz --build "${packDir}" "${debPath}"`);
    console.log(`DEB package ready: ${debPath}`);
    return debPath;
  } catch (err) {
    console.warn('dpkg-deb failed — is fakeroot/dpkg-deb installed?');
    console.warn('Staged package tree kept at:', packDir);
    throw err;
  }
}

/** `flatpak-builder` from PATH, else the Flathub org.flatpak.Builder app. */
function resolveFlatpakBuilder() {
  if (process.env.FLATPAK_BUILDER) return [process.env.FLATPAK_BUILDER];
  try {
    execFileSync('flatpak-builder', ['--version'], { stdio: 'ignore' });
    return ['flatpak-builder'];
  } catch {
    /* not on PATH */
  }
  try {
    execFileSync('flatpak', ['info', 'org.flatpak.Builder'], { stdio: 'ignore' });
    return ['flatpak', 'run', 'org.flatpak.Builder'];
  } catch {
    /* not installed */
  }
  throw new Error(
    'flatpak-builder not found. Install it (dnf/apt install flatpak-builder) or run:\n' +
      '  flatpak install --user flathub org.flatpak.Builder'
  );
}

async function buildLinuxFlatpak(appDir, manifest) {
  const flatpakSrc = path.join(rootDir, 'resources', 'linux', 'flatpak');
  const workDir = path.join(tmpDir, 'flatpak');
  fs.mkdirSync(workDir, { recursive: true });

  copyDir(appDir, path.join(workDir, 'app'));
  ensureWorldReadableTree(path.join(workDir, 'app'));
  for (const name of [`${FLATPAK_APP_ID}.yml`, `${FLATPAK_APP_ID}.desktop`, 'onlykey']) {
    fs.copyFileSync(path.join(flatpakSrc, name), path.join(workDir, name));
  }
  fs.chmodSync(path.join(workDir, 'onlykey'), 0o755);
  const metainfo = replaceTemplate(
    fs.readFileSync(path.join(flatpakSrc, `${FLATPAK_APP_ID}.metainfo.xml`), 'utf8'),
    { version: manifest.version, date: new Date().toISOString().slice(0, 10) }
  );
  fs.writeFileSync(path.join(workDir, `${FLATPAK_APP_ID}.metainfo.xml`), metainfo);
  fs.copyFileSync(path.join(rootDir, 'icon.png'), path.join(workDir, 'icon.png'));
  fs.copyFileSync(
    path.join(rootDir, 'resources', 'linux', '49-onlykey.rules'),
    path.join(workDir, '49-onlykey.rules')
  );

  const repoDir = path.join(workDir, 'repo');
  const builder = resolveFlatpakBuilder();
  const builderArgs = [
    ...builder.slice(1),
    '--user',
    '--force-clean',
    '--install-deps-from=flathub',
    `--state-dir=${path.join(workDir, '.flatpak-builder')}`,
    `--repo=${repoDir}`,
    path.join(workDir, 'build'),
    path.join(workDir, `${FLATPAK_APP_ID}.yml`),
  ];
  console.log(`Building Flatpak with ${builder.join(' ')}…`);
  execFileSync(builder[0], builderArgs, { stdio: 'inherit', cwd: workDir });

  const bundleName = `${manifest.name}_${manifest.version}_x86_64.flatpak`;
  const bundlePath = path.join(releasesDir, bundleName);
  if (fs.existsSync(bundlePath)) fs.unlinkSync(bundlePath);
  // --runtime-repo lets `flatpak install` fetch the runtime from Flathub.
  execFileSync(
    'flatpak',
    [
      'build-bundle',
      '--runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo',
      repoDir,
      bundlePath,
      FLATPAK_APP_ID,
    ],
    { stdio: 'inherit' }
  );
  console.log(`Flatpak bundle ready: ${bundlePath}`);
  return bundlePath;
}

async function buildMacDmg(appDir, manifest) {
  const appBundleName = `${manifest.productName}.app`;
  const finalAppDir = path.join(tmpDir, appBundleName);
  const nwVersion = officialNwVersion(manifest);

  console.log(`Assembling universal macOS .app (NW.js ${nwVersion} arm64+x64)…`);
  const { arm64App, x64App } = await ensureOfficialNwjsApps(nwVersion);
  mergeUniversalApp(x64App, arm64App, finalAppDir);
  stripLocales(finalAppDir);
  const appNw = path.join(finalAppDir, 'Contents', 'Resources', 'app.nw');
  if (fs.existsSync(appNw)) fs.rmSync(appNw, { recursive: true, force: true });
  copyAllowlistedAppPayload(appDir, appNw);

  // Info.plist + icon
  const infoTpl = fs.readFileSync(path.join(rootDir, 'resources', 'osx', 'Info.plist'), 'utf8');
  const info = replaceTemplate(infoTpl, {
    productName: manifest.productName,
    version: manifest.version,
  });
  fs.writeFileSync(path.join(finalAppDir, 'Contents', 'Info.plist'), info);
  fs.copyFileSync(
    path.join(rootDir, 'resources', 'osx', 'icon.icns'),
    path.join(finalAppDir, 'Contents', 'Resources', 'icon.icns')
  );

  const macOsDir = path.join(finalAppDir, 'Contents', 'MacOS');
  const nwjsBin = path.join(macOsDir, 'nwjs');
  const niceBin = path.join(macOsDir, manifest.productName);
  if (fs.existsSync(nwjsBin) && !fs.existsSync(niceBin)) {
    fs.renameSync(nwjsBin, niceBin);
  }

  const dmgName = `${manifest.name}_${manifest.version}.dmg`;
  const dmgPath = path.join(releasesDir, dmgName);
  if (fs.existsSync(dmgPath)) fs.unlinkSync(dmgPath);
  fs.mkdirSync(releasesDir, { recursive: true });

  const dmgStage = path.join(tmpDir, 'dmg-root');
  if (fs.existsSync(dmgStage)) fs.rmSync(dmgStage, { recursive: true, force: true });
  fs.mkdirSync(dmgStage, { recursive: true });
  copyDir(finalAppDir, path.join(dmgStage, appBundleName));
  fs.symlinkSync('/Applications', path.join(dmgStage, 'Applications'));

  console.log('Building DMG with hdiutil…');
  try {
    run(
      `hdiutil create -volname "${manifest.productName}" -srcfolder "${dmgStage}" -ov -format UDZO "${dmgPath}"`
    );
    console.log(`DMG ready: ${dmgPath}`);
    return dmgPath;
  } catch (err) {
    console.warn('hdiutil failed — staged .app kept at:', finalAppDir);
    throw err;
  }
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const platform =
    process.platform === 'darwin' ? 'osx' : process.platform === 'linux' ? 'linux' : 'windows';

  console.log(`OnlyKey App ${manifest.version} — release packaging (${platform})`);

  if (!skipAudit) {
    run('npm audit --omit=optional');
  } else {
    console.log('Skipping npm audit (--skip-audit)');
  }
  run('npm run build');

  if (flatpak && platform !== 'linux') {
    throw new Error('--flatpak builds on Linux only');
  }

  const appDir = stageApplication(manifest);
  console.log('Staged app:', appDir);

  let artifact = null;
  let portable = null;
  if (platform === 'windows') {
    artifact = await buildWindowsInstaller(appDir, manifest);
    portable = await buildWindowsPortable(appDir, manifest);
  } else if (platform === 'osx') {
    artifact = await buildMacDmg(appDir, manifest);
  } else if (flatpak) {
    artifact = await buildLinuxFlatpak(appDir, manifest);
  } else {
    artifact = await buildLinuxDeb(appDir, manifest);
  }

  // Keep releases/; drop staging clutter on success
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows file locks */
  }

  console.log('Release build complete.');
  if (artifact && flatpak) {
    // The in-app updater stays off inside Flatpak (updater.ts); the bundle is
    // not listed in the update manifest.
    console.log('Flatpak bundle:', artifact);
    console.log(`Install with: flatpak install --user "${artifact}"`);
  } else if (artifact) {
    console.log('Unsigned installer:', artifact);
    console.log('Sign this file in place (Authenticode / notarize), then hash the signed copy:');
    console.log(`  npm run update-manifest -- --artifact "${artifact}"`);
    console.log('Do not upload an unsigned installer or a SHA-256 taken before signing.');
  }
  if (portable) {
    console.log('Unsigned portable exe:', portable);
    console.log('Sign it too. It is not listed in the update manifest.');
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      path.normalize(fileURLToPath(import.meta.url)).toLowerCase() ===
      path.normalize(path.resolve(entry)).toLowerCase()
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
