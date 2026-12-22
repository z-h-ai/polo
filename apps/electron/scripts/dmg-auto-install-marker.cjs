const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// POO-485 — inject the double-click auto-install marker into a built DMG.
//
// electron-builder cannot add files to the DMG root, so the marker is written
// by repacking the finished image: convert to UDRW -> attach at a temporary
// mountpoint -> write the marker -> detach -> convert back to UDZO with
// zlib-level 9 (byte-compatible with electron-builder's own compression)
// -> read-only self-verification of the repacked image in the STAGING
// directory (marker present with expected content, no Applications link
// left over) -> only after verification succeeds is the repacked image
// renamed over the original artifact path, so a failed verification never
// destroys the built DMG. Fails the build loudly on any step, never silently.
//
// Ordering contract (PKG-D05): this MUST run before the outer-DMG
// notarization in afterAllArtifactBuild.cjs. Repacking rewrites the image and
// changes its file hash, which would invalidate an already stapled notary
// ticket.
//
// Marker convention (apps/electron/src/main/dmg-auto-install/context.ts):
// MARKER_FILE_NAME (:19) is detected by hasInstallMarker (:96), which only
// checks existence — the content is informational and mirrors the Today probe
// (facts.md §1): `polo-dmg-auto-install-v1`.
const MARKER_FILE_NAME = '.polo-dmg-auto-install';
const MARKER_CONTENT = 'polo-dmg-auto-install-v1\n';
const DMG_EXTENSION = '.dmg';
const HDIUTIL_TIMEOUT = 5 * 60_000;

// hdiutil detach fails while the volume is busy (Finder/Spotlight touching
// it): retry, then force-detach. A successful forced detach only warns — the
// final read-only self-verification still guards the artifact; only when even
// the forced detach fails does the build fail.
const DETACH_ATTEMPTS = 3;
const DETACH_RETRY_DELAY_SECONDS = '1.5';

// Falls back to the drag-to-install DMG when explicitly disabled; repack a
// build with POLO_DMG_AUTO_INSTALL=0 to ship a marker-less installer.
const MARKER_DISABLE_ENV = 'POLO_DMG_AUTO_INSTALL';

function runHdiutil(run, args, description) {
  const result = run('hdiutil', args, { encoding: 'utf8', timeout: HDIUTIL_TIMEOUT });
  if (result.error || result.status !== 0) {
    const failure = result.error?.message || `exit ${result.status}`;
    const output = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    throw new Error(
      `DMG auto-install marker: hdiutil ${args[0]} failed while ${description} (${failure})`
        + (output ? `:\n${output}` : ''),
    );
  }
  return result;
}

// `hdiutil attach -plist` reports the attached device on stdout (note: -quiet
// suppresses the plist too, so attaches must not pass -quiet); detaching by
// device entry in the finally block is the reliable unwind even when the
// mountpoint directory path is already unreadable.
function extractDeviceEntry(attachOutput) {
  const match = /<key>dev-entry<\/key>\s*<string>([^<]+)<\/string>/.exec(attachOutput || '');
  return match ? match[1] : null;
}

function bestEffortForceDetach(run, detachTarget) {
  const forced = run('hdiutil', ['detach', detachTarget, '-force', '-quiet'], { encoding: 'utf8', timeout: HDIUTIL_TIMEOUT });
  if (forced.error || forced.status !== 0) {
    // A still-attached volume is NOT picked up by macOS temp cleanup; it stays
    // mounted until detached manually or the machine reboots.
    console.warn(`DMG auto-install marker: volume still attached (${detachTarget}) after a forced detach; it remains mounted until detached manually (hdiutil detach ${detachTarget} -force) or the machine reboots.`);
  }
}

function detachVolume(run, detachTarget, description) {
  let lastFailure;
  for (let attempt = 1; attempt <= DETACH_ATTEMPTS; attempt += 1) {
    try {
      runHdiutil(run, ['detach', detachTarget, '-quiet'], description);
      return;
    } catch (error) {
      lastFailure = error;
      if (attempt < DETACH_ATTEMPTS) {
        const sleepResult = run('sleep', [DETACH_RETRY_DELAY_SECONDS], { encoding: 'utf8', timeout: 60_000 });
        if (sleepResult.error) throw sleepResult.error;
      }
    }
  }
  const forced = run('hdiutil', ['detach', detachTarget, '-force', '-quiet'], { encoding: 'utf8', timeout: HDIUTIL_TIMEOUT });
  if (forced.error || forced.status !== 0) {
    throw new Error(
      `DMG auto-install marker: hdiutil detach failed while ${description} `
      + `after ${DETACH_ATTEMPTS} attempts and a forced detach (${lastFailure.message})`,
    );
  }
  console.warn(`DMG auto-install marker: detach of ${detachTarget} needed -force while ${description}; continuing (final self-verification still applies).`);
}

function lstatExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

// Staging lives beside the artifact (release/), NOT in os.tmpdir(), so a
// process killed between staging creation and the finally-block cleanup leaves
// a full-size UDRW copy there that macOS temp cleanup will never remove.
// Sweep same-prefix leftovers from earlier runs before staging a new copy;
// failures only warn — stale copies do not affect the correctness of this run.
function removeStaleStagingDirs(dmgDir, prefix) {
  let entries;
  try {
    entries = fs.readdirSync(dmgDir);
  } catch {
    return; // artifact dir unreadable — the mkdtemp below fails loudly anyway
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const stalePath = path.join(dmgDir, entry);
    try {
      fs.rmSync(stalePath, { recursive: true, force: true });
      console.log(`Removed stale DMG marker staging dir: ${entry}`);
    } catch (error) {
      console.warn(`DMG auto-install marker: failed to remove stale staging dir ${stalePath}: ${error.message}`);
    }
  }
}

/**
 * Repack `dmgPath` with the auto-install marker in its root. Returns true
 * when the marker was written, false when the run was skipped (disabled via
 * env or a non-DMG artifact). Throws on any hdiutil/fs failure — the build
 * must not continue with an unverified artifact.
 */
function writeDmgAutoInstallMarker(dmgPath, { env = process.env, run = spawnSync } = {}) {
  const basename = path.basename(dmgPath);
  if (env[MARKER_DISABLE_ENV] === '0') {
    console.log(`${MARKER_DISABLE_ENV}=0: skipping auto-install marker for ${basename} (drag-to-install fallback)`);
    return false;
  }
  if (path.extname(dmgPath).toLowerCase() !== DMG_EXTENSION) {
    console.log(`Skipping auto-install marker for non-DMG artifact: ${basename}`);
    return false;
  }

  // Staging happens beside the artifact: rename back must not cross volumes
  // (EXDEV) when os.tmpdir() lives on another disk than the release dir.
  const stagingPrefix = `${basename}.polo-dmg-marker-`;
  removeStaleStagingDirs(path.dirname(dmgPath), stagingPrefix);
  const stagingDir = fs.mkdtempSync(path.join(path.dirname(dmgPath), stagingPrefix));
  const mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polo-dmg-mount-'));
  const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polo-dmg-verify-'));
  const stem = basename.slice(0, -DMG_EXTENSION.length);
  const readWriteDmg = path.join(stagingDir, `${stem}.marker-rw.dmg`);
  const repackedDmg = path.join(stagingDir, `${stem}.marker-udzo.dmg`);

  // Attached-device flags track whether a volume may still be attached when
  // unwinding, so the finally block can force-detach (by device entry when it
  // was captured, else by mountpoint) instead of leaving mounts behind.
  let attachedDevice = null;
  let attachedMountDir = null;
  try {
    console.log(`Writing DMG auto-install marker into ${basename}`);
    runHdiutil(run, ['convert', dmgPath, '-format', 'UDRW', '-o', readWriteDmg], 'converting to read-write');
    const attachResult = runHdiutil(run, ['attach', readWriteDmg, '-plist', '-mountpoint', mountDir, '-nobrowse'], 'attaching read-write copy');
    attachedDevice = extractDeviceEntry(attachResult.stdout);
    attachedMountDir = mountDir;
    try {
      fs.writeFileSync(path.join(mountDir, MARKER_FILE_NAME), MARKER_CONTENT, { encoding: 'utf8' });
    } catch (error) {
      throw new Error(`DMG auto-install marker: failed to write ${MARKER_FILE_NAME} into mounted ${basename}: ${error.message}`);
    }
    detachVolume(run, attachedDevice || mountDir, 'detaching read-write copy');
    attachedDevice = null;
    attachedMountDir = null;

    // hdiutil convert cannot overwrite its input, so recompress under a
    // staging name. zlib-level 9 matches the compression electron-builder
    // itself applies to UDZO DMGs.
    runHdiutil(run, ['convert', readWriteDmg, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', repackedDmg], 'recompressing to UDZO');

    // Self-verify the REPACKED image on a read-only mount BEFORE it replaces
    // the original: marker present with the expected content, and no
    // Applications link left over from the old drag-to-install layout
    // (PKG-D02). Only a verified image is renamed over the artifact path.
    const verifyResult = runHdiutil(run, ['attach', repackedDmg, '-readonly', '-plist', '-mountpoint', verifyDir, '-nobrowse'], 'attaching repacked DMG for verification');
    attachedDevice = extractDeviceEntry(verifyResult.stdout);
    attachedMountDir = verifyDir;
    const markerPath = path.join(verifyDir, MARKER_FILE_NAME);
    let markerContent;
    try {
      markerContent = fs.readFileSync(markerPath, { encoding: 'utf8' });
    } catch (error) {
      throw new Error(`DMG auto-install marker self-verification failed: ${MARKER_FILE_NAME} missing from repacked ${basename}: ${error.message}`);
    }
    if (markerContent !== MARKER_CONTENT) {
      throw new Error(`DMG auto-install marker self-verification failed: unexpected marker content in ${basename}: ${JSON.stringify(markerContent)}`);
    }
    if (lstatExists(path.join(verifyDir, 'Applications'))) {
      throw new Error(`DMG auto-install marker self-verification failed: ${basename} still contains an Applications entry; remove the dmg.contents link in electron-builder.yml`);
    }
    detachVolume(run, attachedDevice || verifyDir, 'detaching verification mount');
    attachedDevice = null;
    attachedMountDir = null;

    fs.renameSync(repackedDmg, dmgPath);
    console.log(`Repacked DMG with auto-install marker (verified before replace): ${basename}`);
    return true;
  } finally {
    if (attachedDevice) bestEffortForceDetach(run, attachedDevice);
    else if (attachedMountDir) bestEffortForceDetach(run, attachedMountDir);
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch (error) {
      // Never mask the original failure with a staging cleanup error.
      console.warn(`DMG auto-install marker: failed to remove staging dir ${stagingDir}: ${error.message}`);
    }
    for (const tempDir of [mountDir, verifyDir]) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Still mounted (best-effort detach failed) — leave for OS cleanup.
      }
    }
  }
}

function runCommandLine(argv) {
  if (argv.length === 0) {
    console.error('Usage: node dmg-auto-install-marker.cjs <dmg>...');
    process.exitCode = 1;
    return;
  }
  let failures = 0;
  for (const dmgPath of argv) {
    try {
      writeDmgAutoInstallMarker(dmgPath);
    } catch (error) {
      console.error(`DMG auto-install marker failed for ${dmgPath}: ${error.message}`);
      failures += 1;
    }
  }
  if (failures > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  runCommandLine(process.argv.slice(2));
}

module.exports = { writeDmgAutoInstallMarker, MARKER_FILE_NAME, MARKER_CONTENT };
