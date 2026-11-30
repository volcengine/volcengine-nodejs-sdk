#!/usr/bin/env node
// ============================================================
// check-package-metadata.js
// 发布前元数据卡点：根包与全部 workspace 子包必须带
// description/homepage/bugs/repository(含 url + directory)/keywords，
// 每个 workspace 子包目录还必须有非空 README.md（npm 包页正文）；
// 缺字段、缺 README 或指向不一致则退出码 1，发版流水线据此失败。
// 修复方式：node scripts/sync-package-metadata.js
// ============================================================

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const REPO_URL = "git+https://github.com/volcengine/volcengine-nodejs-sdk.git";
const HOMEPAGE = "https://github.com/volcengine/volcengine-nodejs-sdk#readme";
const BUGS_URL = "https://github.com/volcengine/volcengine-nodejs-sdk/issues";
const WORKSPACE_GROUPS = ["packages", "service"];
const REQUIRED_FIELDS = ["description", "homepage", "bugs", "repository", "keywords"];

function listPackageDirs() {
  const dirs = [];
  for (const group of WORKSPACE_GROUPS) {
    const groupDir = path.join(ROOT, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relDir = path.posix.join(group, entry.name);
      if (fs.existsSync(path.join(groupDir, entry.name, "package.json"))) {
        dirs.push(relDir);
      }
    }
  }
  return dirs;
}

function checkRoot(errors) {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"),
  );
  for (const field of REQUIRED_FIELDS) {
    const value = pkg[field];
    if (value === undefined || value === null || value === "" ||
        (Array.isArray(value) && value.length === 0)) {
      errors.push(`root package.json: missing or empty ${field}`);
    }
  }
  const repository = pkg.repository || {};
  if (repository.type !== "git") {
    errors.push('root package.json: repository.type must be "git"');
  }
  if (repository.url !== REPO_URL) {
    errors.push("root package.json: repository.url must be " + REPO_URL);
  }
  if (pkg.homepage !== HOMEPAGE) {
    errors.push("root package.json: homepage must be " + HOMEPAGE);
  }
  if (!pkg.bugs || pkg.bugs.url !== BUGS_URL) {
    errors.push("root package.json: bugs.url must be " + BUGS_URL);
  }
}

function checkOne(relDir, errors) {
  const file = path.join(ROOT, relDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(file, "utf-8"));
  const label = pkg.name || relDir;
  for (const field of REQUIRED_FIELDS) {
    const value = pkg[field];
    if (value === undefined || value === null || value === "" ||
        (Array.isArray(value) && value.length === 0)) {
      errors.push(`${label} (${relDir}): missing or empty ${field}`);
    }
  }
  const repository = pkg.repository || {};
  if (repository.type !== "git") {
    errors.push(`${label}: repository.type must be "git"`);
  }
  if (repository.url !== REPO_URL) {
    errors.push(`${label}: repository.url must be ${REPO_URL}`);
  }
  if (repository.directory !== relDir) {
    errors.push(
      `${label}: repository.directory must be "${relDir}" (monorepo subpackage)`,
    );
  }
  if (pkg.homepage !== HOMEPAGE) {
    errors.push(`${label}: homepage must be ${HOMEPAGE}`);
  }
  if (!pkg.bugs || pkg.bugs.url !== BUGS_URL) {
    errors.push(`${label}: bugs.url must be ${BUGS_URL}`);
  }
  const readme = path.join(ROOT, relDir, "README.md");
  if (!fs.existsSync(readme) || fs.readFileSync(readme, "utf-8").trim() === "") {
    errors.push(`${label}: missing or empty README.md (shown on the npm package page)`);
  }
}

function main() {
  const errors = [];
  checkRoot(errors);
  const dirs = listPackageDirs();
  for (const relDir of dirs) {
    checkOne(relDir, errors);
  }
  if (errors.length > 0) {
    const hasRootError = errors.some((issue) => issue.startsWith("root package.json:"));
    const hasWorkspaceError = errors.some((issue) => !issue.startsWith("root package.json:"));
    const hints = [];
    if (hasRootError) hints.push("fix root package.json manually");
    if (hasWorkspaceError) hints.push("run `node scripts/sync-package-metadata.js`");
    console.error(
      `[metadata-check] FAILED with ${errors.length} issue(s). ${hints.join("; ")}.`,
    );
    for (const issue of errors) {
      console.error(`  - ${issue}`);
    }
    process.exit(1);
  }
  console.log(`[metadata-check] OK: root + ${dirs.length} workspace packages`);
}

main();
