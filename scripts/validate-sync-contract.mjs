import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const CATALOG_PATH = /^open-db\/[^/]+\/[^/]+\.json$/;
const RETRY_PATH = /^sync-retries\/\d+\.json$/;
const SYNC_WORKFLOW = "on-commit-to-main.yaml";
const REPOSITORY = "buildcores/buildcores-open-db";
const DATABASE_EXPORT_MESSAGE =
  /^\[skip ci\] Automated opendb sync - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function readPart(ref, file, cwd) {
  const part = JSON.parse(git(["show", `${ref}:${file}`], cwd));
  if (
    !part ||
    typeof part !== "object" ||
    Array.isArray(part) ||
    typeof part.opendb_id !== "string"
  ) {
    throw new Error(`Invalid catalog object: ${file}`);
  }
  return part;
}

// Use Git objects, not working-tree files or whitespace-delimited shell lists.
export function catalogChanges(base, head, cwd = process.cwd()) {
  const fields = git(
    ["diff", "--name-status", "-z", "-M", base, head, "--", "open-db/"],
    cwd,
  ).split("\0");
  const changes = [];
  for (let i = 0; i < fields.length - 1; ) {
    const status = fields[i++];
    const oldPath = fields[i++];
    const newPath = status.startsWith("R") ? fields[i++] : oldPath;
    const before =
      status !== "A" && CATALOG_PATH.test(oldPath) ? readPart(base, oldPath, cwd) : null;
    const after =
      status !== "D" && CATALOG_PATH.test(newPath) ? readPart(head, newPath, cwd) : null;
    if (before || after) changes.push({ oldPath, newPath, before, after });
  }
  return changes;
}

// Mirrors BuildCores' shared parts/legacy-identity.ts write guard. The canonical
// identifiers wrapper is handled separately by the API and must not be scanned.
export function legacyIdentityPaths(data, prefix = "") {
  if (!data || typeof data !== "object") return [];
  return Object.entries(data).flatMap(([key, value]) => {
    const current = prefix ? `${prefix}.${key}` : key;
    if (
      key
        .split(".")
        .some((segment) =>
          /^(asin|upc|ean|gtin|isbn|part_number|part_numbers|mpn|sku|skus|verified_skus)$|_(sku|skus|asin|upc|ean|gtin|mpn|part_number|part_numbers)$/.test(
            segment.trim().toLowerCase(),
          ),
        )
    )
      return [current];
    return legacyIdentityPaths(value, current);
  });
}

function baselineCommit(base, file, cwd) {
  return git(["log", "--first-parent", "-1", "--format=%H", base, "--", file], cwd).trim();
}

// An append-only retry plan is needed because correcting a failed addition
// produces a Git modification, while the product still needs create-part.
// Only the original creation with the deprecated mirror removed is replayable.
export function createRetries(base, head, changes, cwd = process.cwd()) {
  const fields = git(["diff", "--name-status", "-z", base, head, "--", "sync-retries/"], cwd).split(
    "\0",
  );
  const retries = new Map();
  for (let i = 0; i < fields.length - 1; ) {
    const status = fields[i++];
    const file = fields[i++];
    if (status !== "A" || !RETRY_PATH.test(file)) {
      throw new Error("Create retry plans must be new, run-numbered JSON files.");
    }
    const plan = JSON.parse(git(["show", `${head}:${file}`], cwd));
    if (
      !isDeepStrictEqual(Object.keys(plan).sort(), ["files", "source_commit", "source_run_id"]) ||
      !/^[a-f0-9]{40}$/.test(plan.source_commit ?? "") ||
      !Number.isSafeInteger(plan.source_run_id) ||
      plan.source_run_id < 1 ||
      file !== `sync-retries/${plan.source_run_id}.json` ||
      !Array.isArray(plan.files) ||
      plan.files.length === 0 ||
      plan.files.length > 100
    )
      throw new Error("Invalid create retry plan.");
    let sourceChanges;
    for (const target of plan.files) {
      const change = changes.find((entry) => entry.oldPath === target && entry.newPath === target);
      if (!CATALOG_PATH.test(target) || retries.has(target) || !change?.before || !change.after) {
        throw new Error("Each retry must target one modified catalog file exactly once.");
      }
      const before = structuredClone(change.before);
      if (!Object.hasOwn(before.metadata ?? {}, "part_numbers") || !before.identifiers) {
        throw new Error(
          "Retry requires the original canonical identity and deprecated part-number mirror.",
        );
      }
      delete before.metadata.part_numbers;
      const { identifiers: _identifiers, ...catalog } = change.after;
      if (!isDeepStrictEqual(before, change.after) || legacyIdentityPaths(catalog).length) {
        throw new Error(
          "Retry may only remove metadata.part_numbers; specs and canonical identity must be unchanged.",
        );
      }
      if (baselineCommit(base, target, cwd) !== plan.source_commit) {
        throw new Error("Retry source must be the trusted base commit that last changed the file.");
      }
      sourceChanges ??= catalogChanges(`${plan.source_commit}^`, plan.source_commit, cwd);
      if (
        !sourceChanges.some((entry) => entry.newPath === target && !entry.before && entry.after)
      ) {
        throw new Error(
          "Retry source must have added the file, not updated or renamed an existing product.",
        );
      }
      retries.set(target, plan);
    }
  }
  return retries;
}

function version(snapshot) {
  return typeof snapshot?.expected_version === "number"
    ? snapshot.expected_version
    : snapshot?.version;
}

export function validateChanges(changes) {
  const errors = [];
  const previousPaths = new Map();
  for (const { oldPath, before } of changes) {
    if (!before) continue;
    if (!previousPaths.has(before.opendb_id)) previousPaths.set(before.opendb_id, []);
    previousPaths.get(before.opendb_id).push(oldPath);
  }
  // Git may split a heavily edited move into D + A. Match identities across
  // the entire diff before either one-sided operation can be skipped.
  for (const { newPath, after } of changes) {
    if (!after) continue;
    const source = previousPaths
      .get(after.opendb_id)
      ?.find((oldPath) => oldPath.split("/")[1] !== newPath.split("/")[1]);
    if (source) {
      errors.push(
        `${newPath}: same-ID category moves require review (${source}). The importer does not safely move parts between categories; a failed destination create can still be followed by deletion of the original.`,
      );
    }
  }
  let deletes = 0;
  for (const { oldPath, newPath, before, after } of changes) {
    if (
      after &&
      ((!before && !previousPaths.has(after.opendb_id)) ||
        (before && oldPath !== newPath && before.opendb_id !== after.opendb_id))
    ) {
      const { identifiers: _identifiers, ...catalog } = after;
      const legacy = legacyIdentityPaths(catalog);
      if (legacy.length)
        errors.push(
          `${newPath}: new parts cannot contain legacy identity fields (${legacy.join(", ")}); use identifiers.identifiers and identifiers.retailer_listings.`,
        );
      if (
        Object.hasOwn(after.identifiers ?? {}, "revision") &&
        after.identifiers.revision !== null
      ) {
        errors.push(`${newPath}: new parts require a null identity revision.`);
      }
    }
    if (before && !after) {
      deletes++;
      continue;
    }
    if (!before || !after) continue;
    if (oldPath === newPath && before.opendb_id !== after.opendb_id) {
      errors.push(
        `${newPath}: opendb_id cannot change in an update; use an explicit delete/create.`,
      );
      continue;
    }
    if (before.opendb_id !== after.opendb_id) {
      deletes++;
      continue; // The main importer treats this rename as create + delete.
    }
    if (oldPath.split("/")[1] !== newPath.split("/")[1]) {
      continue;
    }
    const incoming = after.identifiers;
    const baseIdentity = before.identifiers;
    if (incoming != null && Object.hasOwn(incoming, "revision")) {
      const revision = incoming.revision;
      if (revision !== null && typeof revision !== "string") {
        errors.push(`${newPath}: identifiers.revision must be a timestamp or null.`);
      } else if (
        Object.hasOwn(baseIdentity ?? {}, "revision") &&
        revision !== baseIdentity.revision
      ) {
        errors.push(
          `${newPath}: identity revision differs from base. Refresh from main; keep the exported revision when editing.`,
        );
      }
      // A legacy file has no timestamp to compare. The importer checks the current revision.
    } else if (incoming != null) {
      const expected = version(incoming);
      const baseVersion = baseIdentity?.version;
      if (!Number.isInteger(expected) || expected < 0) {
        errors.push(
          `${newPath}: update requires a non-negative integer identifiers.expected_version or identifiers.version.`,
        );
      } else if (!Number.isInteger(baseVersion) || baseVersion < 0) {
        errors.push(
          `${newPath}: base has no identity version; reconcile the base snapshot before editing identity.`,
        );
      } else if (expected !== baseVersion) {
        errors.push(
          `${newPath}: identity version differs from base: expected ${expected}, base ${baseVersion}. Refresh from main; do not guess or increment the version.`,
        );
      }
    } else if (
      !isDeepStrictEqual(before.metadata?.part_numbers ?? [], after.metadata?.part_numbers ?? [])
    ) {
      errors.push(
        `${newPath}: changing metadata.part_numbers requires the full identifiers snapshot and its current revision or version.`,
      );
    }
  }
  return { errors, deletes };
}

function isDatabaseExport(sha, cwd) {
  const [authorName, authorEmail, committerName, committerEmail, message] = git(
    ["show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce%x00%B", sha],
    cwd,
  )
    .trimEnd()
    .split("\0");
  // Matches BuildCoresBase's push_open_db_seed.ts producer. These unsigned
  // fields are a convention, not authentication: only inspect trusted base
  // history selected below, never the PR head's claim to be an export.
  return (
    authorName === "BuildCores Bot" &&
    authorEmail === "bot@buildcores.com" &&
    committerName === authorName &&
    committerEmail === authorEmail &&
    DATABASE_EXPORT_MESSAGE.test(message)
  );
}

export function validateSyncBaseline(runs, sha, databaseExport = false) {
  if (!Array.isArray(runs)) throw new Error("GitHub returned an invalid workflow-run response.");
  const matching = runs
    .filter((run) => run.head_sha === sha && run.event === "push" && run.head_branch === "main")
    .sort((a, b) => b.id - a.id);
  const latest = matching[0];
  // DB -> repo exports intentionally skip the reverse API import. Only its
  // absence is expected; an actual failed/pending run must still block.
  if (!latest && databaseExport) return null;
  if (!latest || latest.status !== "completed" || latest.conclusion !== "success") {
    const state = latest ? `${latest.status}/${latest.conclusion ?? "pending"}` : "missing";
    return `Main API sync for ${sha.slice(0, 12)} is ${state}. Repository presence and identity versions are not a confirmed sync baseline. Resolve the failed/pending main sync before merging catalog changes (including deletes).`;
  }
  return null;
}

function validateRetryBaseline(runs, sha, runId) {
  if (!Array.isArray(runs)) throw new Error("GitHub returned an invalid workflow-run response.");
  const latest = runs
    .filter((run) => run.head_sha === sha && run.event === "push" && run.head_branch === "main")
    .sort((a, b) => b.id - a.id)[0];
  return latest?.id === runId && latest.status === "completed" && latest.conclusion === "failure"
    ? null
    : "Create retry requires the specified latest completed failed main import; missing, pending, successful or unrelated runs cannot be bypassed.";
}

export async function getSyncRuns(sha, request = fetch) {
  const url = new URL(
    `https://api.github.com/repos/${REPOSITORY}/actions/workflows/${SYNC_WORKFLOW}/runs`,
  );
  url.search = new URLSearchParams({
    head_sha: sha,
    branch: "main",
    event: "push",
    per_page: "100",
  });
  const response = await request(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "OpenDB-PR-sync-preflight",
      ...(process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
    },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(
      `Cannot verify main sync: GitHub HTTP ${response.status}. Retry when GitHub is available.`,
    );
  const body = await response.json();
  if (body.total_count > 100)
    throw new Error("Too many matching sync runs to establish a baseline.");
  return body.workflow_runs;
}

export async function check({ base, head, cwd = process.cwd(), loadRuns = getSyncRuns }) {
  for (const ref of [base, head]) {
    if (!/^[a-f0-9]{40}$/.test(ref ?? ""))
      throw new Error("Base and head must be full commit SHAs.");
  }
  const changes = catalogChanges(base, head, cwd);
  const retries = createRetries(base, head, changes, cwd);
  if (changes.length === 0) return { errors: [], deletes: 0, count: 0 };
  const result = validateChanges(changes);
  // Check the import or DB export that established each touched file, not just
  // the newest workflow: an unrelated success must not hide a failed creation.
  // CI supplies base from github.event.pull_request.base.sha on main.
  const baselines = new Map();
  for (const change of changes) {
    if (!change.before) continue;
    const sha = baselineCommit(base, change.oldPath, cwd);
    if (!sha) throw new Error("Cannot find the base catalog commit.");
    if (!baselines.has(sha)) baselines.set(sha, []);
    baselines.get(sha).push(change.oldPath);
  }
  if (baselines.size > 100)
    throw new Error("Split this PR: more than 100 distinct import baselines need verification.");
  for (const [sha, files] of baselines) {
    const runs = await loadRuns(sha);
    const retryRunIds = new Set(
      files.filter((file) => retries.has(file)).map((file) => retries.get(file).source_run_id),
    );
    for (const runId of retryRunIds) {
      const error = validateRetryBaseline(runs, sha, runId);
      if (error) result.errors.push(error);
    }
    const ordinaryFiles = files.filter((file) => !retries.has(file));
    if (!ordinaryFiles.length) continue;
    const baselineError = validateSyncBaseline(runs, sha, isDatabaseExport(sha, cwd));
    if (baselineError)
      result.errors.push(
        `${baselineError} Affects ${ordinaryFiles.length} touched base files, including ${ordinaryFiles[0]}.`,
      );
  }
  return {
    ...result,
    count: changes.length,
    ...(retries.size ? { createRetries: [...retries.keys()] } : {}),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await check({ base: process.argv[2], head: process.argv[3] });
    console.log(
      `Sync preflight: ${result.count} catalog changes, ${result.deletes} deletes, ${result.errors.length} errors.`,
    );
    for (const error of result.errors) console.log(JSON.stringify(error));
    if (process.argv[4] === "--create-retries-file" && process.argv[5] && !result.errors.length) {
      writeFileSync(
        process.argv[5],
        (result.createRetries ?? []).map((file) => `${file}\n`).join(""),
      );
    }
    if (result.count > 0) {
      console.log(
        "Repository/CI preflight only: no production API calls. Live existence, out-of-band identity changes and post-check races are not verified.",
      );
    }
    process.exitCode = result.errors.length ? 1 : 0;
  } catch {
    // Never print raw transport errors, headers, tokens, or untrusted response bodies.
    console.error(
      "Sync preflight could not complete. Check commit inputs, catalog JSON, and GitHub Actions availability; retry rather than bypassing this check.",
    );
    process.exitCode = 1;
  }
}
