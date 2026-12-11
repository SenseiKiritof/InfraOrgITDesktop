#!/usr/bin/env node
/**
 * Signs the packaged macOS app with a stable Developer ID / Apple Development
 * identity so the keychain ACL matches between builds.
 *
 * Nothing to do on other platforms or when no identity is available: the
 * package stays ad-hoc, exactly as before, and the build keeps working.
 */
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const IDENTITY_PREFIXES = ["Developer ID Application", "Apple Development"];
const SIDECAR = path.join("Resources", "standalone", "InfraOrgIt.Api");

/**
 * Picks the first signing identity out of `security find-identity -v -p codesigning`
 * output. Pure so the unit tests do not need a keychain.
 */
function pickIdentity(output, prefixes = IDENTITY_PREFIXES) {
  for (const prefix of prefixes) {
    const match = String(output || "")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.includes(`"${prefix}`));
    const quoted = match && match.match(/"([^"]+)"/);
    if (quoted) return quoted[1];
  }
  return null;
}

function findIdentity() {
  if (process.env.MACOS_SIGN_IDENTITY) return process.env.MACOS_SIGN_IDENTITY;
  let output = "";
  try {
    output = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], {
      encoding: "utf8",
    });
  } catch {
    return null;
  }
  return pickIdentity(output);
}

async function signApp(appPath, { identity = findIdentity() } = {}) {
  if (!identity) {
    console.warn(
      "Nessuna identità di firma trovata: pacchetto lasciato ad-hoc (i prompt keychain possono ripresentarsi a ogni build).",
    );
    return false;
  }
  const { sign } = require("@electron/osx-sign");
  await sign({
    app: appPath,
    platform: "darwin",
    identity,
    // The sidecar is a flat binary under Contents/Resources, so osx-sign hands
    // it the Electron defaults; the .NET host needs the hardening exceptions.
    optionsForFile: (filePath) =>
      filePath.endsWith(SIDECAR)
        ? {
            entitlements: path.join(__dirname, "entitlements.mac.plist"),
            hardenedRuntime: true,
          }
        : {},
  });
  const details = execFileSync("codesign", ["-dv", appPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  console.log(`Firmato con ${identity}`);
  console.log(details.trim());
  execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], {
    stdio: "inherit",
  });
  return true;
}

module.exports = { findIdentity, pickIdentity, signApp };

if (require.main === module) {
  const appPath = process.argv[2];
  if (!appPath) {
    console.error("Uso: node scripts/sign-mac.js <path/to/InfraOrgIT.app>");
    process.exit(2);
  }
  signApp(path.resolve(appPath)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
