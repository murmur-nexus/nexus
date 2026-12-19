#!/usr/bin/env node
// A loopback stand-in for the part of the GitHub REST API `mur install` reads when
// it resolves an artifact from a scope's source: the repo's owner and repository ids, its latest
// release (or one by tag), and that release's asset bytes. Every regular file in
// <release-dir> is one asset, artifacts-index.json included — the directory
// murmur-artifacts' package-artifact.sh and index-release.sh fill.
//
// Usage:   node scripts/fake-artifact-source.mjs <release-dir> --release <tag>
//            [--repo murmur-nexus/murmur-artifacts] [--owner-id 190196424]
//            [--repo-id 1306492899]
//          --repo-id is the id mur holds an attestation's certificate to; the default is
//          murmur-nexus/murmur-artifacts's, which its releases' attestations carry.
// Output:  one stdout line, MUR_GITHUB_API_BASE=http://127.0.0.1:<port>, once it
//          listens. Point mur at it by exporting that line.
// Runs until SIGINT or SIGTERM.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error(
    "usage: node scripts/fake-artifact-source.mjs <release-dir> --release <tag> [--repo <owner/repo>] [--owner-id <id>] [--repo-id <id>]",
  );
  process.exit(2);
}

let releaseDir;
let tag;
let repo = "murmur-nexus/murmur-artifacts";
let ownerId = "190196424";
let repoId = "1306492899";
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  const value = () => {
    const next = args[++i];
    if (next === undefined) usage(`${arg} needs a value`);
    return next;
  };
  if (arg === "--release") tag = value();
  else if (arg === "--repo") repo = value();
  else if (arg === "--owner-id") ownerId = value();
  else if (arg === "--repo-id") repoId = value();
  else if (arg === "-h" || arg === "--help") usage();
  else if (arg.startsWith("-")) usage(`unknown flag ${arg}`);
  else if (releaseDir === undefined) releaseDir = arg;
  else usage(`unexpected argument ${arg}`);
}
if (releaseDir === undefined) usage("<release-dir> is required");
if (tag === undefined) usage("--release <tag> is required");
if (!/^\d+$/.test(ownerId)) usage("--owner-id must be a number");
if (!/^\d+$/.test(repoId)) usage("--repo-id must be a number");
if (!fs.statSync(releaseDir, { throwIfNoEntry: false })?.isDirectory()) usage(`${releaseDir} is not a directory`);

const files = fs
  .readdirSync(releaseDir)
  .filter((name) => fs.statSync(path.join(releaseDir, name)).isFile())
  .sort();
const byId = new Map(files.map((name, i) => [String(i + 1), name]));
const prefix = `/repos/${repo}`;

function send(res, status, body, contentType = "application/json") {
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  res.writeHead(status, { "content-type": contentType, "content-length": bytes.length });
  res.end(bytes);
}

const server = http.createServer((req, res) => {
  const base = `http://${req.headers.host}`;
  const urlPath = (req.url ?? "/").split("?", 1)[0];
  if (req.method !== "GET") return send(res, 404, '{"message":"Not Found"}');
  if (urlPath === prefix) {
    return send(res, 200, JSON.stringify({ id: Number(repoId), owner: { id: Number(ownerId) } }));
  }
  if (urlPath === `${prefix}/releases/latest` || urlPath === `${prefix}/releases/tags/${tag}`) {
    const assets = files.map((name, i) => ({
      id: i + 1,
      name,
      url: `${base}${prefix}/releases/assets/${i + 1}`,
      browser_download_url: `${base}/${repo}/releases/download/${tag}/${name}`,
    }));
    return send(res, 200, JSON.stringify({ tag_name: tag, assets }));
  }
  if (urlPath.startsWith(`${prefix}/releases/assets/`)) {
    const name = byId.get(urlPath.slice(`${prefix}/releases/assets/`.length));
    if (name !== undefined) {
      return send(res, 200, fs.readFileSync(path.join(releaseDir, name)), "application/octet-stream");
    }
  }
  return send(res, 404, '{"message":"Not Found"}');
});

server.listen(0, "127.0.0.1", () => {
  console.log(`MUR_GITHUB_API_BASE=http://127.0.0.1:${server.address().port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
