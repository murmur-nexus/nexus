// The pure helpers of scripts/pack-release.mjs. The script itself needs network (the
// scratch install downloads from the npm registry and GitHub), so npm test does not run it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkTarballListing,
  checkVersionReport,
  lockedVersion,
  parseOptions,
  publishCommands,
  releasePackageJson,
  sha256Line,
  shrinkwrapFrom,
  tarballFileName,
} from "../scripts/pack-release-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));

test("releasePackageJson keeps what a host needs and drops scripts, devDependencies and the SDK", () => {
  const pkg = releasePackageJson({ ...rootPkg, private: true, dependencies: { ...rootPkg.dependencies, "murmur-sdk-ts": "file:../x" } });
  assert.deepEqual(Object.keys(pkg), [
    "name", "version", "description", "keywords", "homepage", "bugs", "repository", "license",
    "type", "bin", "engines", "publishConfig", "dependencies", "files",
  ]);
  assert.equal(pkg.name, "@murmur-nexus/nexus-cli");
  assert.equal(pkg.version, rootPkg.version);
  assert.deepEqual(pkg.publishConfig, { access: "public" });
  assert.deepEqual(pkg.bin, { nexus: "./dist/index.js" });
  assert.deepEqual(pkg.files, ["dist", "npm-shrinkwrap.json"]);
  assert.deepEqual(pkg.repository, { type: "git", url: "git+https://github.com/murmur-nexus/nexus.git" });
  assert.equal(pkg.scripts, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.dependencies["murmur-sdk-ts"], undefined);
  assert.deepEqual(pkg.dependencies, rootPkg.dependencies);
  assert.ok(!JSON.stringify(pkg).includes("murmur-sdk-ts"));
  assert.equal(pkg.license, "Apache-2.0");
});

test("shrinkwrapFrom drops dev entries, rewrites the root and keeps the native pins", () => {
  const pkg = releasePackageJson(rootPkg);
  const wrap = shrinkwrapFrom(lock, pkg);
  assert.equal(wrap.lockfileVersion, lock.lockfileVersion);
  assert.equal(wrap.name, "@murmur-nexus/nexus-cli");
  assert.deepEqual(wrap.packages[""], { name: "@murmur-nexus/nexus-cli", version: pkg.version, license: pkg.license, dependencies: pkg.dependencies, bin: pkg.bin, engines: pkg.engines });
  const entries = Object.entries(wrap.packages as Record<string, { dev?: boolean }>);
  assert.ok(entries.every(([, e]) => e.dev !== true), "no dev entry is left");
  const devCount = Object.values(lock.packages as Record<string, { dev?: boolean }>).filter((e) => e.dev === true).length;
  assert.equal(entries.length, Object.keys(lock.packages).length - devCount);
  assert.equal(wrap.packages["node_modules/tsup"], undefined);
  assert.equal(wrap.packages["node_modules/doltlite-control"], undefined);
  for (const name of ["better-sqlite3", "@dolthub/doltlite", "meow"]) {
    assert.deepEqual(wrap.packages[`node_modules/${name}`], lock.packages[`node_modules/${name}`], name);
  }
  assert.equal(lockedVersion(wrap, "@dolthub/doltlite"), lockedVersion(lock, "@dolthub/doltlite"));
  assert.equal(lockedVersion(lock, "no-such-package"), null);
  const withSdk = { ...lock, packages: { ...lock.packages, "node_modules/murmur-sdk-ts": { version: "0.1.0" } } };
  assert.equal(shrinkwrapFrom(withSdk, pkg).packages["node_modules/murmur-sdk-ts"], undefined);
});

test("checkVersionReport names each mismatch", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const expected = { name: "@murmur-nexus/nexus-cli", version: "1.2.3", commit: A, dirty: false, sdkCommit: B, sdkDirty: false };
  const good = { name: "@murmur-nexus/nexus-cli", version: "1.2.3", commit: A, dirty: false, sdk: { name: "@murmur-nexus/murmur-sdk-ts", version: "0.1.0", commit: B, dirty: false } };
  assert.deepEqual(checkVersionReport(good, expected), []);
  assert.deepEqual(checkVersionReport({ ...good, name: "nexus" }, expected), ['name is "nexus", expected "@murmur-nexus/nexus-cli"']);
  assert.deepEqual(checkVersionReport({ ...good, version: "1.2.4" }, expected), ['version is "1.2.4", expected "1.2.3"']);
  assert.deepEqual(checkVersionReport({ ...good, commit: null }, expected), [`commit is null, expected "${A}"`]);
  assert.deepEqual(checkVersionReport({ ...good, dirty: true }, expected), ["dirty is true, expected false"]);
  assert.deepEqual(checkVersionReport({ ...good, sdk: { ...good.sdk, commit: A } }, expected), [`sdk.commit is "${A}", expected "${B}"`]);
  assert.deepEqual(checkVersionReport({ ...good, sdk: { ...good.sdk, dirty: true } }, expected), ["sdk.dirty is true, expected false"]);
  assert.deepEqual(checkVersionReport({ ...good, sdk: undefined }, expected), ["sdk is missing"]);
  assert.deepEqual(checkVersionReport(null, expected), ["the report is not a JSON object"]);
});

test("checkTarballListing accepts the release's files and refuses anything else", () => {
  const good = ["package/package.json", "package/README.md", "package/LICENSE", "package/npm-shrinkwrap.json", "package/dist/index.js", "package/dist/App-X1.js"];
  assert.deepEqual(checkTarballListing(good), []);
  assert.deepEqual(checkTarballListing([...good, "package/src/x.ts"]), ["package/src/x.ts is not package.json, README.md, LICENSE, npm-shrinkwrap.json or under dist/"]);
  assert.deepEqual(checkTarballListing([...good, "package/dist/index.d.ts"]), ["package/dist/index.d.ts is a type declaration; a release holds no .d.ts"]);
  assert.deepEqual(checkTarballListing([...good, "package/dist/doltlite.node"]), ["package/dist/doltlite.node is a native addon; addons come from the dependencies"]);
  assert.deepEqual(checkTarballListing(good.filter((e) => e !== "package/dist/index.js")), ["package/dist/index.js is missing"]);
  assert.deepEqual(checkTarballListing(good.filter((e) => e !== "package/LICENSE")), ["package/LICENSE is missing"]);
  assert.deepEqual(checkTarballListing([...good, "other/README.md"]), ["other/README.md is outside package/"]);
});

test("a release holds no preset: presets/ stays in the repository", () => {
  const good = ["package/package.json", "package/README.md", "package/LICENSE", "package/npm-shrinkwrap.json", "package/dist/index.js"];
  const preset = "package/presets/transit/research/preset.yaml";
  assert.deepEqual(checkTarballListing([...good, preset]), [`${preset} is not package.json, README.md, LICENSE, npm-shrinkwrap.json or under dist/`]);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "scripts", "pack-release.mjs"), "utf8"), /'presets'/);
});

test("the options, the sha256 line and the publish commands", () => {
  assert.deepEqual(parseOptions([]), { out: null, allowDirty: false });
  assert.deepEqual(parseOptions(["--out", "/x", "--allow-dirty"]), { out: "/x", allowDirty: true });
  assert.deepEqual(parseOptions(["--out=/y"]), { out: "/y", allowDirty: false });
  assert.throws(() => parseOptions(["--out"]), /--out needs a directory/);
  assert.throws(() => parseOptions(["--publish"]), /unknown option --publish/);
  assert.equal(tarballFileName("@murmur-nexus/nexus-cli", "1.2.3"), "murmur-nexus-nexus-cli-1.2.3.tgz");
  assert.equal(tarballFileName("plain", "1.2.3"), "plain-1.2.3.tgz");
  assert.equal(sha256Line("ab", "murmur-nexus-nexus-cli-1.2.3.tgz"), "ab  murmur-nexus-nexus-cli-1.2.3.tgz\n");
  const commit = "a".repeat(40);
  assert.deepEqual(publishCommands("1.2.3", "/r/murmur-nexus-nexus-cli-1.2.3.tgz", commit), [
    `git tag -a v1.2.3 -m "nexus 1.2.3" ${commit}`,
    "git push origin v1.2.3",
    "npm publish /r/murmur-nexus-nexus-cli-1.2.3.tgz --access public",
    "gh release create v1.2.3 --verify-tag /r/murmur-nexus-nexus-cli-1.2.3.tgz /r/murmur-nexus-nexus-cli-1.2.3.tgz.sha256",
  ]);
});
