/**
 * Candidate artifact + repository resolution for the published N-1 gate:
 * reading the candidate version straight out of its tarball and resolving
 * the GitHub `owner/name` repository to qualify against.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { standaloneHostRelativePath } from "../standalone-runtime.mjs";
import { resolveTar, tarCommand } from "../server-host-tools.mjs";
import {
  ARCHIVE_LISTING_MAX_BUFFER,
  assertSafeTarballEntries,
} from "../server-release-install.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Read the expected identity from the archive itself, before installing it. */
export async function readCandidateArtifact(tarball, scratchRoot, target) {
  const host = standaloneHostRelativePath(target);
  const tar = (args, options = {}) =>
    execFileSync(...tarCommand(resolveTar(), args), {
      timeout: 120_000,
      ...options,
    });
  const listingOptions = { encoding: "utf8", maxBuffer: ARCHIVE_LISTING_MAX_BUFFER };
  const names = tar(["-tzf", tarball], listingOptions).split(/\r?\n/u).filter(Boolean);
  const verbose = tar(["-tvzf", tarball], listingOptions).split(/\r?\n/u).filter(Boolean);
  assertSafeTarballEntries(names, verbose);
  if (verbose.some((line) => !["-", "d"].includes(line.trimStart()[0]))) {
    throw new Error("candidate archive contains a non-file entry");
  }
  const members = ["package.json", host].map((required) => {
    const matches = names.filter(
      (name) => posix.normalize(name.replaceAll("\\", "/")).toLowerCase() === required,
    );
    if (matches.length !== 1 || ![required, `./${required}`].includes(matches[0])) {
      throw new Error(`candidate archive must contain exactly one ${required}`);
    }
    return matches[0];
  });
  const directory = mkdtempSync(join(scratchRoot, "candidate-identity-"));
  try {
    tar(["-xzf", tarball, "-C", directory, "--", ...members], { stdio: "pipe" });
    const packagePath = join(directory, "package.json");
    const entryPath = join(directory, ...host.split("/"));
    const packageInfo = lstatSync(packagePath);
    const entryInfo = lstatSync(entryPath);
    if (
      !packageInfo.isFile() ||
      packageInfo.size > 1024 * 1024 ||
      !entryInfo.isFile() ||
      entryInfo.size === 0
    ) {
      throw new Error("candidate archive has an invalid package or host");
    }
    const { name, version } = JSON.parse(readFileSync(packagePath, "utf8"));
    if (name !== "poracode-server" || typeof version !== "string" || !version) {
      throw new Error("candidate package identity is invalid");
    }
    return {
      version,
      entrypointSha256: await hashFile(entryPath),
      sha256: await hashFile(tarball),
    };
  } catch (error) {
    error.code ??= "CANDIDATE_INVALID";
    throw error;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function resolveRepo(options) {
  if (options.repo) return options.repo;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const remote = spawnSync("git", ["remote", "get-url", "origin"], {
    encoding: "utf8",
    cwd: REPO_ROOT,
  });
  const url = (remote.stdout ?? "").trim();
  const ssh = url.match(/^git@[^:]+:([^/]+)\/(.+?)(?:\.git)?$/u);
  const https = url.match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/u);
  const match = ssh ?? https;
  if (match) return `${match[1]}/${match[2]}`;
  throw new Error(
    "cannot resolve the GitHub repository: pass --repo owner/name or set GITHUB_REPOSITORY",
  );
}
