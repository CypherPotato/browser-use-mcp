const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const registryDir = path.join(os.tmpdir(), "browser-mcp-electron-sessions");
const sentinelFile = path.join(registryDir, "sentinel.json");

function getRegistryFile(pid = process.pid) {
  return path.join(registryDir, `process-${pid}.json`);
}

async function writeProcessContext(context) {
  await fs.mkdir(registryDir, { recursive: true });
  await fs.writeFile(getRegistryFile(context.process_id), JSON.stringify({
    ...context,
    updated_at: new Date().toISOString()
  }, null, 2));
}

async function removeProcessContext(pid = process.pid) {
  await fs.rm(getRegistryFile(pid), { force: true });
}

async function writeSentinelContext(context) {
  await fs.mkdir(registryDir, { recursive: true });
  await fs.writeFile(sentinelFile, JSON.stringify({
    ...context,
    updated_at: new Date().toISOString()
  }, null, 2));
}

async function readSentinelContext() {
  let context = null;
  try {
    context = JSON.parse(await fs.readFile(sentinelFile, "utf8"));
  } catch {
    return null;
  }

  if (!context?.process_id || !context?.url || !isFresh(context.updated_at) || !isProcessRunning(context.process_id)) {
    await fs.rm(sentinelFile, { force: true }).catch(() => {});
    return null;
  }

  return context;
}

async function removeSentinelContext() {
  await fs.rm(sentinelFile, { force: true });
}

async function readAllProcessContexts() {
  let files = [];
  try {
    files = await fs.readdir(registryDir);
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const contexts = await Promise.all(files
    .filter(file => /^process-\d+\.json$/.test(file))
    .map(file => readProcessContext(path.join(registryDir, file))));

  return contexts.filter(Boolean);
}

async function readProcessContext(file) {
  let context = null;
  try {
    context = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }

  if (!context?.process_id || !isFresh(context.updated_at) || !isProcessRunning(context.process_id)) {
    await fs.rm(file, { force: true }).catch(() => {});
    return null;
  }

  return context;
}

function isFresh(value) {
  const updatedAt = Date.parse(value);
  return Number.isFinite(updatedAt) && Date.now() - updatedAt < 30000;
}

function isProcessRunning(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  readSentinelContext,
  readAllProcessContexts,
  removeSentinelContext,
  removeProcessContext,
  writeSentinelContext,
  writeProcessContext
};
