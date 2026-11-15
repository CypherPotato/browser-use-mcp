const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const registryDir = path.join(os.tmpdir(), "browser-mcp-electron-sessions");
const sentinelFile = path.join(registryDir, "sentinel.json");
const renameAttempts = 5;
const renameRetryDelayMs = 10;

function getRegistryFile(pid = process.pid) {
  return path.join(registryDir, `process-${pid}.json`);
}

let pendingWrite = Promise.resolve();

// Other processes read these files at any moment, so each one is replaced whole and writes never overlap.
function writeContextFile(file, context) {
  const write = async () => {
    await fs.mkdir(registryDir, { recursive: true });
    await fs.writeFile(`${file}.tmp`, JSON.stringify({
      ...context,
      updated_at: new Date().toISOString()
    }, null, 2));

    // Workaround: on Windows a rename fails with EPERM while another process has the target open, and readers open
    // it at any moment, so the rename is tried again instead of losing the write. It can be removed once readers and
    // writers take a lock on the file, or the registry stops being a set of files.
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(`${file}.tmp`, file);
        return;
      } catch (error) {
        if (error.code !== "EPERM" || attempt === renameAttempts) {
          throw error;
        }

        await new Promise(resolve => setTimeout(resolve, renameRetryDelayMs));
      }
    }
  };
  pendingWrite = pendingWrite.then(write, write);

  return pendingWrite;
}

function writeProcessContext(context) {
  return writeContextFile(getRegistryFile(context.process_id), context);
}

async function removeProcessContext(pid = process.pid) {
  await fs.rm(getRegistryFile(pid), { force: true });
}

function writeSentinelContext(context) {
  return writeContextFile(sentinelFile, context);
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
