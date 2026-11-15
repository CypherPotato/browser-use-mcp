const fs = require("node:fs/promises");
const path = require("node:path");
const { safeStorage } = require("electron");

const extension = ".bin";

function secretPath(dataDir, kind, name) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error(`Invalid ${kind} name '${name}'. Use letters, digits, '_' and '-'.`);
  }

  return path.join(dataDir, kind, `${name}${extension}`);
}

async function missingAsError(kind, name, operation) {
  try {
    return await operation();
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`No saved ${kind} named '${name}'.`);
    }

    throw error;
  }
}

async function writeSecret(dataDir, kind, name, value) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(`Cannot save ${kind}: operating system encryption is unavailable.`);
  }

  const file = secretPath(dataDir, kind, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, safeStorage.encryptString(JSON.stringify(value)));
}

function readSecret(dataDir, kind, name) {
  const file = secretPath(dataDir, kind, name);
  return missingAsError(kind, name, async () => JSON.parse(safeStorage.decryptString(await fs.readFile(file))));
}

async function listSecrets(dataDir, kind) {
  const folder = path.join(dataDir, kind);
  const files = (await fs.readdir(folder).catch(() => [])).filter(file => file.endsWith(extension));

  return await Promise.all(files.map(async file => {
    const stats = await fs.stat(path.join(folder, file));
    return { name: file.slice(0, -extension.length), size: stats.size, modified: stats.mtime.toISOString() };
  }));
}

function removeSecret(dataDir, kind, name) {
  return missingAsError(kind, name, () => fs.unlink(secretPath(dataDir, kind, name)));
}

async function renameSecret(dataDir, kind, from, to) {
  const target = secretPath(dataDir, kind, to);
  if (await fs.stat(target).then(() => true, () => false)) {
    throw new Error(`A saved ${kind} named '${to}' already exists.`);
  }

  return missingAsError(kind, from, () => fs.rename(secretPath(dataDir, kind, from), target));
}

module.exports = { listSecrets, readSecret, removeSecret, renameSecret, writeSecret };
