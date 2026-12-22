const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// POO-485 — inject the double-click auto-install marker into a built DMG.
//
// electron-builder cannot add files to the DMG root, so the marker is written
// by repacking the finished image: convert to UDRW -> attach at a temporary
// mountpoint -> write the marker -> detach -> convert back to UDZO (under a
// staging name, then moved over the original) -> read-only self-verification
// -> cleanup. Fails the build loudly on any step, never silently.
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
}

// hdiutil detach can fail while the volume is still busy (Finder/Spotlight
// touching it). Force-detach best-effort before surfacing the failure so the
// staging cleanup below is not blocked by a stuck mount.
function detachVolume(run, mountDir, description) {
  try {
    runHdiutil(run, ['detach', mountDir, '-quiet'], description);
  } catch (error) {
    const forced = run('hdiutil', ['detach', mountDir, '-force', '-quiet'], { encoding: 'utf8', timeout: HDIUTIL_TIMEOUT });
    if (forced.error || forced.status !== 0) {
      console.warn(`DMG auto-install marker: volume still mounted at ${mountDir}; macOS temp cleanup will remove it.`);
    }
    throw error;
  }
}

function bestEffortForceDetach(run, mountDir) {
  const forced = run('hdiutil', ['detach', mountDir, '-force', '-quiet'], { encoding: 'utf8', timeout: HDIUTIL_TIMEOUT });
  if (forced.error || forced.status !== 0) {
    console.warn(`DMG auto-install marker: volume still mounted at ${mountDir}; macOS temp cleanup will remove it.`);
  }
}

function lstatExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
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

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polo-dmg-marker-'));
  const mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polo-dmg-mount-'));
  const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polo-dmg-verify-'));
  const stem = basename.slice(0, -DMG_EXTENSION.length);
  const readWriteDmg = path.join(stagingDir, `${stem}.marker-rw.dmg`);
  const repackedDmg = path.join(stagingDir, `${stem}.marker-udzo.dmg`);

  // Mount flags track whether a volume may still be attached when unwinding,
  // so the finally block can force-detach instead of leaving mounts behind.
  let attachedDir = null;
  try {
    console.log(`Writing DMG auto-install marker into ${basename}`);
    runHdiutil(run, ['convert', dmgPath, '-format', 'UDRW', '-o', readWriteDmg], 'converting to read-write');
    runHdiutil(run, ['attach', readWriteDmg, '-mountpoint', mountDir, '-nobrowse', '-quiet'], 'attaching read-write copy');
    attachedDir = mountDir;
    try {
      fs.writeFileSync(path.join(mountDir, MARKER_FILE_NAME), MARKER_CONTENT, { encoding: 'utf8' });
    } catch (error) {
      throw new Error(`DMG auto-install marker: failed to write ${MARKER_FILE_NAME} into mounted ${basename}: ${error.message}`);
    }
    detachVolume(run, mountDir, 'detaching read-write copy');
    attachedDir = null;

    // hdiutil convert cannot overwrite its input, so recompress under a
    // staging name and move over the original artifact path.
    runHdiutil(run, ['convert', readWriteDmg, '-format', 'UDZO', '-o', repackedDmg], 'recompressing to UDZO');
    fs.renameSync(repackedDmg, dmgPath);
    console.log(`Repacked DMG with auto-install marker: ${basename}`);

    // Self-verify the shipped artifact on a read-only mount: marker present
    // with the expected content, and no Applications link left over from the
    // old drag-to-install layout (PKG-D02).
    runHdiutil(run, ['attach', dmgPath, '-readonly', '-mountpoint', verifyDir, '-nobrowse', '-quiet'], 'attaching repacked DMG for verification');
    attachedDir = verifyDir;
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
    detachVolume(run, verifyDir, 'detaching verification mount');
    attachedDir = null;
    console.log(`DMG auto-install marker verified: ${basename}`);
    return true;
  } finally {
    if (attachedDir) bestEffortForceDetach(run, attachedDir);
    fs.rmSync(stagingDir, { recursive: true, force: true });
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
