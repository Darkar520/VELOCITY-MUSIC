import { createHash } from 'node:crypto';
import process from 'node:process';
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, copyFileSync, existsSync, mkdirSync, constants } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ANDROID_APK, ANDROID_VERSION } from '../shared/androidRelease.js';
import { androidCode, releaseHistory } from '../shared/androidUpdates.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const file = name => join(root, name);
const metadata = file('frontend/public/android-releases.json');
const apk = file('frontend/public' + ANDROID_APK);
const digest = contents => createHash('sha256').update(contents).digest('hex');
const cert = '35b0d4cbe7d519209d94bc1655aed9d4ab7f17205398899a69025e9f1f15408a';
export const notes = JSON.parse(readFileSync(file('android/release.json'), 'utf8'));
export const history = releaseHistory(JSON.parse(readFileSync(metadata, 'utf8')));
export const nativeOutputDirectory = (env = process.env) =>
  env.VELOCITY_ANDROID_OUTPUT ? resolve(env.VELOCITY_ANDROID_OUTPUT) : file('android/out');

// Normalize text across Windows and Linux. Web bundles are intentionally independent.
// The Gradle layout is the native source of record: build scripts, every file
// under android/src (main, QA overlays and the JVM tests) and the app icon.
export function nativeDigest() {
  function list(folder) {
    return readdirSync(file(folder), { withFileTypes: true }).flatMap(entry => {
      const name = folder + '/' + entry.name;
      return entry.isDirectory() ? list(name) : [name];
    });
  }
  const files = ['android/Build.ps1', 'android/build.gradle.kts', 'android/settings.gradle.kts',
    'android/gradle.properties', 'android/proguard-rules.pro', 'frontend/public/icon-512.png',
    ...list('android/src')].sort();
  return digest(JSON.stringify(files.map(name => {
    const content = readFileSync(file(name));
    return [name, digest(/\.(java|xml|ps1|kts|pro|properties)$/.test(name) ? content.toString().replace(/\r\n/g, '\n') : content)];
  })));
}

function verifySignature(target) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw Error('ANDROID_HOME required');
  const tools = join(sdk, 'build-tools', '36.0.0');
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
  const signing = execFileSync(java, ['-jar', join(tools, 'lib', 'apksigner.jar'), 'verify', '--print-certs', target], { encoding: 'utf8' });
  const identities = [...signing.matchAll(/Signer #\d+ certificate SHA-256 digest: ([a-f0-9]+)/gi)];
  if (identities.length !== 1 || identities[0][1].toLowerCase() !== cert) throw Error('Unexpected Android signer');
  const info = execFileSync(join(tools, 'aapt2'), ['dump', 'badging', target], { encoding: 'utf8' });
  if (!info.startsWith("package: name='uk.velocitymusic.app' versionCode='" + androidCode(ANDROID_VERSION) +
      "' versionName='" + ANDROID_VERSION + "'")) throw Error('Wrong Android package or version');
  console.log('Verified Android identity, version and release signature', ANDROID_VERSION);
}

function release() {
  const current = history[0];
  if (notes.version !== ANDROID_VERSION || !androidCode(ANDROID_VERSION)) throw Error('Check android/release.json and shared/androidRelease.js');
  const native = nativeDigest();
  if (current.version === ANDROID_VERSION && current.native === native &&
      JSON.stringify(current.notes) === JSON.stringify(notes.notes) && digest(readFileSync(apk)) === current.sha256) {
    console.log('No Android changes. Keeping the signed APK', ANDROID_VERSION);
    return;
  }
  if (androidCode(current.version) >= androidCode(ANDROID_VERSION) || existsSync(apk)) {
    throw Error('Release versions are immutable. Increment shared/androidRelease.js and update android/release.json.');
  }
  if (process.platform !== 'win32') throw Error('Run on the Windows release host with its original DPAPI key.');
  const output = nativeOutputDirectory();
  mkdirSync(output, { recursive: true });
  const options = { cwd: root, stdio: 'inherit' };
  execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd --prefix frontend run build:pages'], options);
  // Windows PowerShell 5.1 must load its own DPAPI module even under a PowerShell 7 parent.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'));
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file('android/Build.ps1'),
    '-WebRoot', file('frontend/dist'), '-OutputDirectory', output], { ...options, env });
  const target = join(output, 'Velocity-Music-' + ANDROID_VERSION + '.apk');
  verifySignature(target);
  const bytes = readFileSync(target);
  const record = { version: ANDROID_VERSION, size: bytes.length, sha256: digest(bytes), native, notes: notes.notes };
  const releases = releaseHistory({ releases: [record, ...history.slice(0, 29)] });
  copyFileSync(target, apk, constants.COPYFILE_EXCL);
  writeFileSync(metadata, JSON.stringify({ releases }, null, 2) + '\n');
  console.log('Ready for verification and deployment', ANDROID_APK, record.size, record.sha256);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes('--verify')) verifySignature(apk);
  else release();
}
