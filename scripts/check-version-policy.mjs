import { execFileSync } from "node:child_process";

const manifests = [
  "package.json",
  "packages/cli/package.json",
  "packages/core/package.json",
];

const [requestedBase, requestedHead = "HEAD"] = process.argv.slice(2);
const head = requestedHead || "HEAD";
const base =
  requestedBase && !/^0+$/.test(requestedBase)
    ? requestedBase
    : `${head}^`;

const commits = git("rev-list", "--reverse", `${base}..${head}`)
  .split("\n")
  .filter(Boolean);

if (commits.length === 0) {
  fail(`no commits found in ${base}..${head}`);
}

for (const commit of commits) {
  const [, parent] = git("rev-list", "--parents", "-n", "1", commit).split(
    /\s+/,
  );

  if (!parent) {
    fail(`cannot validate root commit ${short(commit)}`);
  }

  checkTransition(parent, commit);
}

console.log(
  `Version policy passed for ${commits.length} commit${commits.length === 1 ? "" : "s"}.`,
);

function checkTransition(previousRevision, currentRevision) {
  const previous = readSynchronizedVersion(previousRevision);
  const current = readSynchronizedVersion(currentRevision);

  if (current.major !== previous.major || current.minor !== previous.minor) {
    fail(
      `${short(currentRevision)} changes forbidden major/minor version ` +
        `${previous.raw} -> ${current.raw}`,
    );
  }

  if (current.patch !== previous.patch + 1) {
    fail(
      `${short(currentRevision)} must increment patch exactly once: ` +
        `expected ${previous.major}.${previous.minor}.${previous.patch + 1}, got ${current.raw}`,
    );
  }
}

function readSynchronizedVersion(revision) {
  const versions = manifests.map((path) => {
    const packageJson = JSON.parse(git("show", `${revision}:${path}`));
    return { path, version: packageJson.version };
  });
  const packageLock = JSON.parse(git("show", `${revision}:package-lock.json`));
  versions.push(
    { path: "package-lock.json", version: packageLock.version },
    { path: "package-lock.json#packages[\"\"]", version: packageLock.packages[""].version },
    {
      path: "package-lock.json#packages/cli",
      version: packageLock.packages["packages/cli"].version,
    },
    {
      path: "package-lock.json#packages/core",
      version: packageLock.packages["packages/core"].version,
    },
  );
  const uniqueVersions = new Set(versions.map(({ version }) => version));

  if (uniqueVersions.size !== 1) {
    fail(
      `${short(revision)} has unsynchronized versions: ` +
        versions.map(({ path, version }) => `${path}=${version}`).join(", "),
    );
  }

  return parseVersion(versions[0].version, revision);
}

function parseVersion(version, revision) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) {
    fail(`${short(revision)} has invalid SemVer version ${JSON.stringify(version)}`);
  }

  return {
    raw: version,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function short(revision) {
  try {
    return git("rev-parse", "--short", revision);
  } catch {
    return revision;
  }
}

function fail(message) {
  console.error(`Version policy failed: ${message}`);
  process.exit(1);
}
