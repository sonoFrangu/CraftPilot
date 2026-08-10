const { execFileSync } = require("node:child_process");
const path = require("node:path");

/**
 * Signs the macOS bundle ad-hoc and refuses to continue if the result does not
 * verify.
 *
 * Skipping signing entirely (CSC_IDENTITY_AUTO_DISCOVERY=false) leaves only the
 * linker-applied signature on the main binary. Nothing seals the Resources that
 * electron-builder adds afterwards, so `codesign --verify` reports "code has no
 * resources but signature indicates they must be present" and macOS tells the
 * user the download is damaged. Re-signing here produces a valid ad-hoc
 * signature; Gatekeeper still warns about an unidentified developer, but the app
 * opens instead of being rejected outright.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;

  // A universal build packs x64 and arm64 into `<outDir>-<arch>-temp` first, lipos
  // them together, and only then calls this hook again on the merged app.
  // @electron/universal requires every non-binary file to be byte-identical across
  // the two inputs, and signing them would give each a different
  // _CodeSignature/CodeResources. Sign the merged bundle, never the halves.
  if (context.appOutDir.endsWith("-temp")) return;

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);

  // Extended attributes picked up from the build machine (quarantine, provenance,
  // Finder info) make codesign refuse the bundle with "resource fork ... not allowed".
  execFileSync("xattr", ["-cr", appPath], { stdio: "inherit" });

  execFileSync("codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", appPath], { stdio: "inherit" });

  try {
    execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
  } catch (error) {
    const details = error.stderr ? error.stderr.toString() : error.message;
    throw new Error(`La firma ad-hoc di ${appName} non supera la verifica:\n${details}`);
  }

  console.log(`  • firma ad-hoc verificata  ${appName}`);
};
