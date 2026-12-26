import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Directory holding the host sockets, wrapper script and log. */
export function socketDir() {
  return process.env.PI_BROWSER_DIR || path.join(os.homedir(), ".pi", "browser");
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Create the directory 0700 and drop sockets whose host process is gone. */
export function prepareSocketDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".sock")) continue;
    const pid = Number.parseInt(name, 10);
    if (Number.isNaN(pid) || !pidAlive(pid)) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/** Socket paths, newest first. */
export function listSockets(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".sock"))
    .map((name) => {
      const file = path.join(dir, name);
      let mtime = 0;
      try {
        mtime = fs.lstatSync(file).mtimeMs;
      } catch {}
      return { file, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .map((entry) => entry.file);
}

/** Refuse to dial a socket someone else could have planted. */
export function assertSecureSocket(file) {
  const uid = process.getuid?.();
  const dirStat = fs.lstatSync(path.dirname(file));
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("socket directory is not a plain directory");
  if ((dirStat.mode & 0o077) !== 0) throw new Error("socket directory is accessible to other users");
  if (uid !== undefined && dirStat.uid !== uid) throw new Error("socket directory is owned by another user");
  const stat = fs.lstatSync(file);
  if (!stat.isSocket()) throw new Error("path is not a socket");
  if (uid !== undefined && stat.uid !== uid) throw new Error("socket is owned by another user");
}
