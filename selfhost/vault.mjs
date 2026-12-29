// Separate the server credential from the data directory and bind each sealed
// file to its purpose. Neither HTTP nor the dashboard receives this key.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  constants,
  closeSync,
  openSync,
  fstatSync,
  fsyncSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

function privateFile(path, sizeLimit) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    // On some systemd releases a root-owned LoadCredential file grants
    // read access via an ACL. Its ACL mask appears as a group read bit.
    const credentialACL =
      path === "/run/credentials/pulse5.service/recovery.key" &&
      s.uid === 0 &&
      (s.mode & 0o777) === 0o440;
    if (
      !s.isFile() ||
      (!credentialACL && s.mode & 0o077) ||
      s.nlink !== 1 ||
      s.size > sizeLimit
    )
      throw Error("Invalid private file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
function syncDirectory(dir) {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function remove(path) {
  try {
    unlinkSync(path);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
export function openVault(dir, credential) {
  const key = privateFile(credential, 32);
  if (key.length !== 32) throw Error("Invalid service credential");
  return function file(name) {
    const maxBytes = name === "openings" ? 1536 * 1024 : 65536;
    if (!["execution", "pushplus", "openings"].includes(name))
      throw Error("Unknown purpose");
    const path = join(dir, name + ".enc");
    const aad = Buffer.from("pulse5/linux/v1/" + name);
    const temp = path + ".tmp";
    // Incomplete writes never replace the last fsynced record.
    remove(temp);
    return {
      load() {
        let bytes;
        try {
          bytes = privateFile(path, maxBytes);
        } catch (e) {
          if (e.code === "ENOENT") return null;
          throw e;
        }
        if (bytes.length <= 28) throw Error("Incomplete record");
        const decrypt = createDecipheriv(
          "aes-256-gcm",
          key,
          bytes.subarray(0, 12),
        );
        decrypt.setAAD(aad);
        decrypt.setAuthTag(bytes.subarray(12, 28));
        const plain = Buffer.concat([
          decrypt.update(bytes.subarray(28)),
          decrypt.final(),
        ]);
        try {
          return JSON.parse(plain.toString("utf8"));
        } finally {
          plain.fill(0);
        }
      },
      save(value) {
        if (value === null) {
          remove(path);
          syncDirectory(dir);
          return;
        }
        const plain = Buffer.from(JSON.stringify(value));
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(aad);
        let bytes;
        try {
          const encrypted = Buffer.concat([
            cipher.update(plain),
            cipher.final(),
          ]);
          bytes = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
        } finally {
          plain.fill(0);
        }
        if (bytes.length > maxBytes) throw Error("Record too large");
        const fd = openSync(temp, "wx", 0o600);
        try {
          try {
            writeFileSync(fd, bytes);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          renameSync(temp, path);
          syncDirectory(dir);
        } catch (e) {
          remove(temp);
          throw e;
        }
      },
    };
  };
}
