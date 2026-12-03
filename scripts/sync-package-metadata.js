#!/usr/bin/env node
// ============================================================
// sync-package-metadata.js
// 批量同步 monorepo 子包的发布元数据（description/homepage/bugs/
// repository/keywords），保证 npm 上每个 @volcengine/* 包都能链回
// 官方仓库。幂等：只覆盖本脚本管理的字段，其余字段保持不变；
// codegen 重新生成 service 包后直接重跑本脚本即可。
// 同时为每个子包生成 npm 包页使用的 README.md（带生成标记）；
// 已有且不带生成标记的手写 README 不会被覆盖。
// ============================================================

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const REPO_URL = "git+https://github.com/volcengine/volcengine-nodejs-sdk.git";
const HOMEPAGE = "https://github.com/volcengine/volcengine-nodejs-sdk#readme";
const BUGS_URL = "https://github.com/volcengine/volcengine-nodejs-sdk/issues";
const WORKSPACE_GROUPS = ["packages", "service"];
const GITHUB_BLOB = "https://github.com/volcengine/volcengine-nodejs-sdk/blob/master";
const README_MARKER =
  "<!-- Generated package README; edit the template instead of this file. -->";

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

function buildDescription(pkgName) {
  const service = pkgName.replace(/^@volcengine\//, "");
  if (service === "sdk-core") {
    return "Core runtime for the unified Volcengine Node.js SDK (@volcengine/*): request signing, HTTP transport, retries and shared clients.";
  }
  if (service === "ark-runtime") {
    return "Volcengine Ark Runtime SDK for Node.js — data-plane client for model inference on Volcengine Ark, part of the unified Volcengine Node.js SDK (@volcengine/*).";
  }
  return `Volcengine ${service} SDK for Node.js — part of the unified Volcengine Node.js SDK (@volcengine/*). New projects: install @volcengine/sdk-core together with this package.`;
}

function syncOne(relDir) {
  const file = path.join(ROOT, relDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(file, "utf-8"));
  if (!pkg.name) {
    throw new Error(`${relDir}/package.json has no name field`);
  }
  const service = pkg.name.replace(/^@volcengine\//, "");
  pkg.description = buildDescription(pkg.name);
  pkg.homepage = HOMEPAGE;
  pkg.bugs = { url: BUGS_URL };
  pkg.repository = {
    type: "git",
    url: REPO_URL,
    directory: relDir,
  };
  pkg.keywords = ["volcengine", "cloud", "sdk", "nodejs", service];
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  return syncReadme(relDir, pkg);
}

// npm 包页只展示包目录里的 README。生成的 README 带标记，可重复覆盖；
// 不带标记的视为手写，保留不动。
function syncReadme(relDir, pkg) {
  const file = path.join(ROOT, relDir, "README.md");
  if (fs.existsSync(file) && !fs.readFileSync(file, "utf-8").includes(README_MARKER)) {
    return "kept";
  }
  const nodeRange = (pkg.engines && pkg.engines.node) || null;
  const content =
    pkg.name === "@volcengine/sdk-core"
      ? buildCoreReadme(pkg, nodeRange)
      : buildServiceReadme(pkg, relDir, nodeRange);
  fs.writeFileSync(file, content);
  return "generated";
}

function linksSection(relDir) {
  return [
    "## Links / 链接",
    "",
    `- Source / 源码: [${relDir}](${GITHUB_BLOB.replace("/blob/", "/tree/")}/${relDir})`,
    `- SDK guide / 接入文档: [English](${GITHUB_BLOB}/docs/0-Overview.md) | [中文](${GITHUB_BLOB}/docs/0-Overview-zh.md)`,
    `- More examples / 更多示例: [SDK Integration](${GITHUB_BLOB}/SDK_Integration.md) | [中文](${GITHUB_BLOB}/SDK_Integration_zh.md)`,
    `- Issues: ${BUGS_URL}`,
    "",
  ].join("\n");
}

function requirementLine(nodeRange) {
  return nodeRange ? `Requires Node.js ${nodeRange}. / 需要 Node.js ${nodeRange}。\n\n` : "";
}

function buildServiceReadme(pkg, relDir, nodeRange) {
  const service = pkg.name.replace(/^@volcengine\//, "");
  return `${README_MARKER}

# ${pkg.name}

Volcengine ${service} SDK for Node.js, part of the unified Volcengine Node.js SDK (\`@volcengine/*\`) generated from the Volcengine OpenAPI.

火山引擎 ${service} 服务的 Node.js SDK，属于火山引擎统一 Node.js SDK（\`@volcengine/*\`），基于 OpenAPI 生成。

## Install / 安装

\`\`\`bash
npm install @volcengine/sdk-core ${pkg.name}
\`\`\`

${requirementLine(nodeRange)}## Usage / 用法

Credentials are read from the \`VOLCSTACK_ACCESS_KEY_ID\` and \`VOLCSTACK_SECRET_ACCESS_KEY\` environment variables, or passed to the client as \`accessKeyId\` / \`secretAccessKey\`. Every API action is exported as a \`<Action>Command\` class and sent with \`client.send()\`. See the [Quick Start](${GITHUB_BLOB}/README.EN.md#quick-start) for a complete example.

凭证默认读取环境变量 \`VOLCSTACK_ACCESS_KEY_ID\`、\`VOLCSTACK_SECRET_ACCESS_KEY\`，也可以在创建 client 时传入 \`accessKeyId\` / \`secretAccessKey\`。每个 API 都导出为 \`<Action>Command\` 类，通过 \`client.send()\` 发送。完整示例见[快速开始](${GITHUB_BLOB}/README.md#快速开始)。

${linksSection(relDir)}`;
}

function buildCoreReadme(pkg, nodeRange) {
  return `${README_MARKER}

# ${pkg.name}

Core runtime for the unified Volcengine Node.js SDK (\`@volcengine/*\`): request signing, HTTP transport, retries and shared clients. Install it together with the service packages you use, such as \`@volcengine/ecs\`.

火山引擎统一 Node.js SDK（\`@volcengine/*\`）的核心运行时，负责请求签名、HTTP 传输、重试和公共 client。与要用的服务包一起安装，例如 \`@volcengine/ecs\`。

## Install / 安装

\`\`\`bash
npm install @volcengine/sdk-core @volcengine/ecs
\`\`\`

${requirementLine(nodeRange)}See the [quick start](${GITHUB_BLOB}/README.EN.md#quick-start) for a complete example. / 完整示例见[快速开始](${GITHUB_BLOB}/README.md#快速开始)。

${linksSection("packages/sdk-core")}`;
}

function main() {
  const dirs = listPackageDirs();
  const kept = [];
  for (const relDir of dirs) {
    const readme = syncOne(relDir);
    if (readme === "kept") kept.push(relDir);
    console.log(`[sync-metadata] ${relDir}`);
  }
  console.log(`[sync-metadata] synced ${dirs.length} packages`);
  if (kept.length > 0) {
    console.log(`[sync-metadata] kept hand-written README: ${kept.join(", ")}`);
  }
}

main();
