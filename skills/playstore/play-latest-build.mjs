#!/usr/bin/env node
// Prints the highest versionCode currently reserved for a package on Google
// Play — across ALL tracks' releases AND every uploaded bundle (assigned or
// not). The Publishing API rejects a duplicate or non-increasing versionCode,
// and a versionCode is "used" the moment a bundle is uploaded, even if it was
// never assigned to a track or the release was later halted. Querying both
// surfaces is the only reliable source for "what to bump past".
//
// GENERIC / app-agnostic: nothing about a specific app is baked in. Per-project
// values come from CLI flags or environment (set by scripts/android-config.sh):
//   --package=<applicationId>   or  $ANDROID_APPLICATION_ID
//   --service-account=<path>    or  $ANDROID_PLAY_SERVICE_ACCOUNT_JSON
//
// Usage:
//   node <skill-dir>/play-latest-build.mjs
//   node <skill-dir>/play-latest-build.mjs --package=com.foo.bar --service-account=/path/sa.json
//   node <skill-dir>/play-latest-build.mjs --json     # machine-readable output
//
// Output (human): the highest versionCode + where it came from.
// Output (--json): { "highestVersionCode": N, "byTrack": {...}, "uploadedBundles": [...] }
//
// Read-only: it inserts an edit to query, then abandons it (never commits).

import { loadAndroidPublisher, parseCommonArgs, fail } from "./play-lib.mjs";

// Numeric per-component compare, highest first ("1.11" sorts above "1.9").
function compareVersionsDesc(a, b) {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

const { args, packageName, serviceAccount, json } = parseCommonArgs(process.argv.slice(2));

const androidpublisher = await loadAndroidPublisher(serviceAccount);

let editId;
try {
  const edit = await androidpublisher.edits.insert({ packageName });
  editId = edit.data.id;

  const byTrack = {};
  const versionNamesByTrack = {};
  let highest = 0;

  // 1) versionCodes live in each track's releases
  const tracks = await androidpublisher.edits.tracks.list({ packageName, editId });
  for (const t of tracks.data.tracks ?? []) {
    const codes = (t.releases ?? []).flatMap(r => (r.versionCodes ?? []).map(Number));
    if (codes.length) {
      byTrack[t.track] = codes.sort((a, b) => b - a);
      highest = Math.max(highest, ...codes);
    }
    // Play names a release after its versionName, either "<versionName>" or
    // "<versionCode> (<versionName>)". Pull the versionName out so callers can
    // keep the marketing version moving forward (and in lockstep with iOS)
    // instead of re-shipping an already-live name.
    const names = (t.releases ?? [])
      .map(r => {
        const name = (r.name ?? "").trim();
        return /\((\d+(?:\.\d+)+)\)$/.exec(name)?.[1] ?? (/^\d+(?:\.\d+)+$/.test(name) ? name : undefined);
      })
      .filter(Boolean);
    if (names.length) versionNamesByTrack[t.track] = [...new Set(names)].sort(compareVersionsDesc);
  }

  // 2) bundles.list returns every uploaded .aab — a versionCode is reserved at
  //    upload time even if it was never assigned to a track. Without this an
  //    uploaded-but-unassigned bundle would collide on the next upload.
  let uploadedBundles = [];
  try {
    const bundles = await androidpublisher.edits.bundles.list({ packageName, editId });
    uploadedBundles = (bundles.data.bundles ?? []).map(b => Number(b.versionCode)).sort((a, b) => b - a);
    if (uploadedBundles.length) highest = Math.max(highest, ...uploadedBundles);
  } catch {
    // bundles.list can 404 on a brand-new app with no uploads yet — fine.
  }

  if (json) {
    console.log(JSON.stringify({ highestVersionCode: highest, byTrack, versionNamesByTrack, uploadedBundles }, null, 2));
  } else {
    console.log(`package:           ${packageName}`);
    console.log(`highest versionCode: ${highest || "(none — no releases or uploads yet)"}`);
    for (const [track, codes] of Object.entries(byTrack)) {
      const names = versionNamesByTrack[track];
      console.log(`  track ${track}: ${codes.join(", ")}${names ? `  (versionName ${names.join(", ")})` : ""}`);
    }
    if (uploadedBundles.length) console.log(`  uploaded bundles: ${uploadedBundles.join(", ")}`);
    console.log(`\nnext build: bump versionCode to a value greater than ${highest || 0}.`);
    const prod = versionNamesByTrack.production?.[0];
    if (prod) console.log(`production versionName: ${prod} (the next production release needs a higher versionName, equal to the iOS marketing version).`);
  }
  // Read-only — discard the edit so it never lingers / accidentally commits.
  if (editId) {
    try { await androidpublisher.edits.delete({ packageName, editId }); editId = null; } catch { /* best effort */ }
  }
} catch (e) {
  // fail() calls process.exit(), which skips finally — abandon the edit here.
  if (editId) {
    try { await androidpublisher.edits.delete({ packageName, editId }); } catch { /* best effort */ }
  }
  fail(e, packageName);
}
