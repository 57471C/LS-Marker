import { exec, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import tar from "tar-stream";
import {
  getDb as getPgDb,
  getDbConnectionInfo,
  testDbConnection,
  updateDbConnectionString,
} from "./db.mjs";
import { loadExportClassMapping, resolveExportPartType } from "./export-class-mapping.mjs";
import { migrateDatabaseDimensions } from "./migrate-dimensions.mjs";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

/**
 * Local labelling API. Vite middleware so `npm run dev` is one process on 8080.
 *
 * classes(id, ic, des, color) — id is the YOLO class index and is not reused.
 * color is assigned automatically and is not written into the label files.
 * image_claims(rel_path, claimed_by, claimed_at) — reserved, unused.
 */

const CLASS_PALETTE = [
  "#d7263d",
  "#e07a14",
  "#1f8a4c",
  "#2c6fbb",
  "#7b3ff2",
  "#c43e8a",
  "#8a5a12",
  "#0e7490",
];
const MAX_IMAGES = 5000;
const CONFIG_NAME = "labelling.config.json";
const ADMIN_PASSWORD = "admin";
const SESSION_MS = 14 * 24 * 60 * 60 * 1000;
const ADMIN_MS = 12 * 60 * 60 * 1000;
const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"]);

/** @type {{ at: number, dir: string }} */
let imageDirCache = { at: 0, dir: "" };

/** @type {Set<string>} */
const projectFolders = new Set();

/**
 * @param {string} folder
 */
export function rememberProjectFolder(folder) {
  if (typeof folder === "string" && folder) projectFolders.add(path.resolve(folder));
}

/**
 * @param {string} root
 * @param {string} dir
 * @param {string} file
 */
function insideFolder(root, dir, file) {
  const fromRoot = path.relative(root, dir);
  if (!fromRoot || fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) return false;
  const fromDir = path.relative(dir, file);
  return fromDir === "" || (!fromDir.startsWith("..") && !path.isAbsolute(fromDir));
}

/**
 * Photo folders live inside the project by default (`samples`). Vite would
 * otherwise treat every saved .txt as a source change and reload the app.
 * @param {string} file
 */
export function ignoreLabelFolder(file) {
  const root = process.cwd();
  const now = Date.now();
  if (now - imageDirCache.at > 2000 || !imageDirCache.dir) {
    let dir = path.resolve(root, "samples");
    try {
      const config = JSON.parse(fs.readFileSync(path.join(root, CONFIG_NAME), "utf8"));
      if (config && typeof config.imageFolder === "string" && config.imageFolder.trim()) {
        dir = path.resolve(root, config.imageFolder.trim());
      }
    } catch {
      /* default samples */
    }
    imageDirCache = { at: now, dir };
  }
  if (insideFolder(root, imageDirCache.dir, file)) return true;
  for (const dir of projectFolders) {
    if (insideFolder(root, dir, file)) return true;
  }
  return false;
}

class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** @type {Promise<any> | null} */
let dbPromise = null;

/**
 * @param {string} root
 */
export async function getDb(root) {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await getPgDb(root);
      await ensureDefaultProject(db, root);
      try {
        const dimensionsMigrated = await getSystemSetting(db, "dimensions_migrated", "0");
        if (dimensionsMigrated !== "1") {
          await migrateDatabaseDimensions(db, "Database", false);
          await setSystemSetting(db, "dimensions_migrated", "1");
        }
      } catch (err) {
        console.warn("[auto-migration] Dimension migration check skipped:", err.message);
      }
      const projects = await db.prepare("SELECT id, folder FROM projects").all();
      for (const project of projects) {
        await assignMissingColors(db, project.id);
        rememberProjectFolder(path.resolve(root, project.folder));
        try {
          await syncProjectImages(db, root, project);
        } catch {
          /* folder may not be ready */
        }
      }
      return db;
    })().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

const DEMO_CLASSES = [
  [0, "HX-M8", "Hex bolt M8"],
  [1, "HX-M10", "Hex bolt M10"],
  [2, "NUT-M8", "Hex nut M8"],
  [3, "WSH-M8", "Flat washer M8"],
  [4, "CSK-M6", "Countersunk screw M6"],
];

/**
 * @param {any} db
 * @param {number} projectId
 */
async function seedProject(db, projectId) {
  const insert = db.prepare("INSERT INTO classes (project_id, id, ic, des) VALUES (?, ?, ?, ?)");
  const tx = db.transaction(async () => {
    for (const row of DEMO_CLASSES) await insert.run(projectId, row[0], row[1], row[2]);
  });
  await tx();
}

/**
 * First launch: the configured folder becomes the Samples project.
 * @param {any} db
 * @param {string} root
 */
async function ensureDefaultProject(db, root) {
  const count = await db.prepare("SELECT COUNT(*) AS n FROM projects").get();
  if (count && count.n > 0) return;
  const config = readConfig(root);
  const folder = config.imageFolder;
  const base = path.basename(path.resolve(root, folder)) || "Project";
  const name = base.toLowerCase() === "samples" ? "Samples" : base;
  const info = await db
    .prepare("INSERT INTO projects (name, folder, created_at) VALUES (?, ?, ?)")
    .run(name, folder, new Date().toISOString());
  if (name === "Samples") await seedProject(db, Number(info.lastInsertRowid));
}

/**
 * Standardize file path separators to POSIX forward slashes.
 * @param {string} p
 */
export const normalizePath = (p) => {
  if (!p || typeof p !== "string") return "";
  return path.normalize(p).replace(/\\/g, "/");
};

/**
 * True when two project folders are the same path after normalization.
 * Compares both the stored text and the path resolved against the app root.
 * @param {string} root
 * @param {string} a
 * @param {string} b
 */
function sameProjectFolder(root, a, b) {
  const left = normalizePath(a);
  const right = normalizePath(b);
  if (left && left === right) return true;
  return normalizePath(path.resolve(root, a)) === normalizePath(path.resolve(root, b));
}

/**
 * Safe, zero-risk rescan and synchronization of project images.
 * @param {any} db
 * @param {string} root
 * @param {{ id: number, name?: string, folder: string }} project
 */
export async function rescanProjectImages(db, root, project) {
  const resolvedFolder = path.resolve(root, project.folder);
  const error = folderError(resolvedFolder);
  if (error) {
    throw new HttpError(400, `Sync aborted: Folder error (${error}). No changes made.`);
  }

  const rawDiskFiles = listImages(resolvedFolder, Infinity);
  const diskNormalized = rawDiskFiles.map((p) => normalizePath(p));
  const diskSet = new Set(diskNormalized);

  const existingRows = await db
    .prepare(
      "SELECT id, project_id, file_path, name, status, reviewed_at FROM images WHERE project_id = ?",
    )
    .all(project.id);

  // Circuit breaker: Never modify database if disk returns 0 images but DB has >0 images
  if (diskNormalized.length === 0 && existingRows.length > 0) {
    throw new HttpError(
      400,
      "Sync aborted: Disk directory appears empty or unmounted. No changes made.",
    );
  }

  const existingMap = new Map();
  for (const row of existingRows) {
    existingMap.set(normalizePath(row.file_path), row);
  }

  let newlyAdded = 0;
  let prunedUnlabeled = 0;
  let missingCompleted = 0;
  let restored = 0;

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO images (project_id, file_path, name, status)
    VALUES (?, ?, ?, 'unlabeled')
  `);

  const deleteStmt = db.prepare("DELETE FROM images WHERE id = ?");
  const deleteClaimStmt = db.prepare(
    "DELETE FROM image_claims WHERE project_id = ? AND rel_path = ?",
  );
  const updateStatusStmt = db.prepare("UPDATE images SET status = ? WHERE id = ?");
  const updatePathStmt = db.prepare("UPDATE images SET file_path = ?, name = ? WHERE id = ?");

  const tx = db.transaction(async () => {
    // 1. Add New Files
    for (const diskPath of diskSet) {
      if (!existingMap.has(diskPath)) {
        const info = await insertStmt.run(project.id, diskPath, diskPath);
        if (info.changes > 0) {
          newlyAdded++;
        }
      }
    }

    // 2. Handle Removed Unlabeled & 3. Protect Completed / Approved
    for (const row of existingRows) {
      const normPath = normalizePath(row.file_path);
      const onDisk = diskSet.has(normPath);

      // Standardize Windows path separators if needed
      if (row.file_path !== normPath) {
        try {
          await updatePathStmt.run(normPath, normPath, row.id);
        } catch {
          /* ignore duplicate constraint if already normalized */
        }
      }

      if (!onDisk) {
        if (row.status === "unlabeled") {
          await deleteStmt.run(row.id);
          await deleteClaimStmt.run(project.id, row.file_path);
          await deleteClaimStmt.run(project.id, normPath);
          prunedUnlabeled++;
        } else if (row.status === "completed" || row.status === "approved") {
          await updateStatusStmt.run("missing", row.id);
          missingCompleted++;
        } else if (row.status === "missing") {
          missingCompleted++;
        }
      } else {
        if (row.status === "missing") {
          const restoredStatus = row.reviewed_at ? "approved" : "completed";
          await updateStatusStmt.run(restoredStatus, row.id);
          restored++;
        }
      }
    }
  });

  await tx();

  const countRow = await db
    .prepare("SELECT COUNT(*) AS count FROM images WHERE project_id = ? AND status != 'missing'")
    .get(project.id);
  const totalActive = countRow?.count ?? 0;

  return {
    ok: true,
    projectName: project.name || "Project",
    projectId: project.id,
    newlyAdded,
    pruned: prunedUnlabeled,
    prunedUnlabeled,
    missingCompleted,
    restored,
    totalInProject: totalActive,
  };
}

/**
 * Synchronize images from the project folder into the images table.
 * @param {any} db
 * @param {string} root
 * @param {{ id: number, folder: string }} project
 */
export async function syncProjectImages(db, root, project) {
  try {
    await rescanProjectImages(db, root, project);
  } catch (err) {
    if (err instanceof HttpError) return [];
    throw err;
  }
  const resolvedFolder = path.resolve(root, project.folder);
  return listImages(resolvedFolder);
}

/**
 * Computes SHA-256 hash of a file on disk using streaming buffers.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", (err) => reject(err));
  });
}

/**
 * Detects duplicate images in a project based on exact SHA-256 hashes.
 * For each duplicate set, determines the best image to keep (prioritizing approved/completed
 * annotations, box count, and shallower paths) and lists extras for cleanup.
 * @param {string} root
 * @param {{ id: number, folder: string, name?: string }} project
 * @param {import("./db.mjs").PostgresDatabase} db
 */
export async function detectProjectDuplicates(root, project, db) {
  const resolvedFolder = path.resolve(root, project.folder);
  const error = folderError(resolvedFolder);
  if (error) throw new HttpError(400, error);

  const rawImages = listImages(resolvedFolder, Infinity);
  if (rawImages.length === 0) {
    return { duplicateSets: 0, totalDuplicates: 0, totalTxtFiles: 0, groups: [] };
  }

  // Load image rows from DB for status checking
  const dbRows = await db
    .prepare("SELECT file_path, status, reviewed_at FROM images WHERE project_id = ?")
    .all(project.id);
  const statusMap = new Map();
  for (const r of dbRows) {
    statusMap.set(normalizePath(r.file_path), r.status);
  }

  const concurrency = 16;
  /** @type {Map<string, Array<{ relPath: string, fullPath: string, size: number, status: string, hasTxt: boolean, boxesCount: number }>>} */
  const hashMap = new Map();

  let index = 0;
  async function worker() {
    while (index < rawImages.length) {
      const i = index++;
      const relPath = rawImages[i];
      const fullPath = resolveInside(resolvedFolder, relPath);
      try {
        if (!fs.existsSync(fullPath)) continue;
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        const hash = await hashFileSha256(fullPath);
        const normRel = normalizePath(relPath);
        const status = statusMap.get(normRel) || "unlabeled";
        const txtPath = labelFileFor(fullPath);
        const hasTxt = fs.existsSync(txtPath);
        const boxes = hasTxt ? readBoxes(txtPath) : [];

        const fileMeta = {
          relPath: normRel,
          fullPath,
          size: stat.size,
          status,
          hasTxt,
          boxesCount: boxes.length,
        };

        const existing = hashMap.get(hash);
        if (existing) {
          existing.push(fileMeta);
        } else {
          hashMap.set(hash, [fileMeta]);
        }
      } catch (err) {
        console.error(`[duplicates] Failed to hash ${relPath}:`, err);
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, rawImages.length) }, () => worker());
  await Promise.all(workers);

  const groups = [];
  let totalDuplicates = 0;
  let totalTxtFiles = 0;

  for (const [hash, files] of hashMap.entries()) {
    if (files.length <= 1) continue;

    // Pick best file to KEEP:
    // 1. approved > completed > unlabeled
    // 2. most boxes > fewer boxes
    // 3. hasTxt > noTxt
    // 4. shallower path (fewer '/' separators)
    // 5. alphabetical by relPath
    files.sort((a, b) => {
      const statusWeight = (s) => (s === "approved" ? 3 : s === "completed" ? 2 : 1);
      const swDiff = statusWeight(b.status) - statusWeight(a.status);
      if (swDiff !== 0) return swDiff;

      const boxDiff = b.boxesCount - a.boxesCount;
      if (boxDiff !== 0) return boxDiff;

      if (a.hasTxt !== b.hasTxt) return b.hasTxt ? 1 : -1;

      const aDepth = a.relPath.split("/").length;
      const bDepth = b.relPath.split("/").length;
      if (aDepth !== bDepth) return aDepth - bDepth;

      return a.relPath.localeCompare(b.relPath);
    });

    const kept = files[0];
    const extras = files.slice(1);

    totalDuplicates += extras.length;
    for (const e of extras) {
      if (e.hasTxt) totalTxtFiles++;
    }

    groups.push({
      hash,
      kept: {
        relPath: kept.relPath,
        status: kept.status,
        boxesCount: kept.boxesCount,
        hasTxt: kept.hasTxt,
        size: kept.size,
      },
      extras: extras.map((e) => ({
        relPath: e.relPath,
        status: e.status,
        boxesCount: e.boxesCount,
        hasTxt: e.hasTxt,
        size: e.size,
      })),
    });
  }

  return {
    duplicateSets: groups.length,
    totalDuplicates,
    totalTxtFiles,
    groups,
  };
}

/**
 * Removes duplicate images and their corresponding .txt label files on disk and in database.
 * Preserves the single best image in each duplicate set.
 * @param {string} root
 * @param {{ id: number, folder: string, name?: string }} project
 * @param {import("./db.mjs").PostgresDatabase} db
 */
export async function cleanupProjectDuplicates(root, project, db) {
  const resolvedFolder = path.resolve(root, project.folder);
  const error = folderError(resolvedFolder);
  if (error) throw new HttpError(400, error);

  const { groups } = await detectProjectDuplicates(root, project, db);
  if (groups.length === 0) {
    return { ok: true, removedCount: 0, removed: [], message: "No duplicates found." };
  }

  const removed = [];

  const deleteImageStmt = db.prepare("DELETE FROM images WHERE project_id = ? AND file_path = ?");
  const deleteClaimStmt = db.prepare(
    "DELETE FROM image_claims WHERE project_id = ? AND rel_path = ?",
  );

  const tx = db.transaction(async () => {
    for (const group of groups) {
      const keptNorm = group.kept.relPath;
      for (const extra of group.extras) {
        const extraNorm = extra.relPath;
        if (extraNorm === keptNorm) continue;

        const imageFull = resolveInside(resolvedFolder, extraNorm);
        const labelFull = labelFileFor(imageFull);
        const cropMeta = `${imageFull}.crop.json`;

        let imageDeleted = false;
        let labelDeleted = false;

        if (fs.existsSync(imageFull)) {
          try {
            fs.unlinkSync(imageFull);
            imageDeleted = true;
          } catch (err) {
            console.error(`[duplicates] Failed to delete image ${imageFull}:`, err);
          }
        }

        if (fs.existsSync(labelFull)) {
          try {
            fs.unlinkSync(labelFull);
            labelDeleted = true;
          } catch (err) {
            console.error(`[duplicates] Failed to delete label ${labelFull}:`, err);
          }
        }

        if (fs.existsSync(cropMeta)) {
          try {
            fs.unlinkSync(cropMeta);
          } catch {
            /* ignore */
          }
        }

        await deleteImageStmt.run(project.id, extraNorm);
        await deleteImageStmt.run(project.id, extraNorm.replace(/\//g, "\\"));
        await deleteClaimStmt.run(project.id, extraNorm);
        await deleteClaimStmt.run(project.id, extraNorm.replace(/\//g, "\\"));

        removed.push({
          relPath: extraNorm,
          imageDeleted,
          labelDeleted,
          hasTxt: extra.hasTxt,
          status: extra.status,
          kept: keptNorm,
          hash: group.hash,
        });
      }
    }
  });

  await tx();

  try {
    await rescanProjectImages(db, root, project);
  } catch (err) {
    console.error("[duplicates] Post-cleanup rescan failed:", err);
  }

  return {
    ok: true,
    removedCount: removed.length,
    removed,
    message: `Successfully removed ${removed.length} duplicate image(s) and their associated files.`,
  };
}

function isHexColor(value) {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

function shuffle(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function hslToHex(hue, sat, light) {
  const s = sat / 100;
  const l = light / 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + hue / 30) % 12;
    const channel = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * channel)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/**
 * @param {Set<string>} used
 * @param {number} id
 */
function spareColor(used, id) {
  for (let step = 0; step < 360; step += 1) {
    const hue = Math.round((id * 137.508 + step * 47) % 360);
    const color = hslToHex(hue, 62, 38);
    if (!used.has(color)) return color;
  }
  return "#3d4c5c";
}

/**
 * @param {any} db
 * @param {number} projectId
 */
async function usedColors(db, projectId) {
  const rows = await db.prepare("SELECT color FROM classes WHERE project_id = ?").all(projectId);
  return new Set(rows.map((row) => row.color).filter(isHexColor));
}

/**
 * @param {any} db
 * @param {number} projectId
 */
async function pickColor(db, projectId) {
  const used = await usedColors(db, projectId);
  const free = CLASS_PALETTE.filter((color) => !used.has(color));
  if (free.length > 0) return free[Math.floor(Math.random() * free.length)];
  const next = await db
    .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM classes WHERE project_id = ?")
    .get(projectId);
  return spareColor(used, Number(next?.id ?? 0) + 1);
}

/**
 * @param {any} db
 * @param {number} projectId
 */
async function assignMissingColors(db, projectId) {
  const rows = await db
    .prepare("SELECT id, color FROM classes WHERE project_id = ?")
    .all(projectId);
  const missing = rows.filter((row) => !isHexColor(row.color));
  if (missing.length === 0) return;
  const used = await usedColors(db, projectId);
  const free = shuffle(CLASS_PALETTE.filter((color) => !used.has(color)));
  const update = db.prepare("UPDATE classes SET color = ? WHERE project_id = ? AND id = ?");
  const tx = db.transaction(async () => {
    for (const row of missing) {
      const color = free.pop() ?? spareColor(used, row.id);
      used.add(color);
      await update.run(color, projectId, row.id);
    }
  });
  await tx();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored).split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = parts[1];
  const expected = Buffer.from(parts[2], "hex");
  const actual = crypto.scryptSync(password, salt, 32);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function sameSecret(input, expected) {
  const a = Buffer.from(String(input));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readCookies(req) {
  const header = req.headers.cookie || "";
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      out[name] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

/**
 * @param {import("http").ServerResponse} res
 * @param {string} name
 * @param {string} value
 * @param {number} maxAge
 */
function writeCookie(res, name, value, maxAge) {
  const cookie = `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`;
  const existing = res.getHeader("set-cookie");
  const list =
    existing == null ? [] : Array.isArray(existing) ? existing.map(String) : [String(existing)];
  list.push(cookie);
  res.setHeader("set-cookie", list);
}

/**
 * @param {any} db
 * @param {import("http").IncomingMessage} req
 */
async function currentUser(db, req) {
  const token = readCookies(req).partlab;
  if (!token) return null;
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT users.id AS id, users.username AS username
       FROM sessions JOIN users ON users.id = sessions.user_id
       WHERE sessions.token = ? AND sessions.expires_at > ?`,
    )
    .get(token, now);
  if (!row || typeof row.username !== "string") return null;
  const admin = (await adminOpen(db, req)) || row.username.toLowerCase() === "admin";
  return { id: row.id, username: row.username, admin };
}

/**
 * @param {any} db
 * @param {import("http").IncomingMessage} req
 */
async function adminOpen(db, req) {
  const token = readCookies(req).partlab_admin;
  if (!token) return false;
  const now = new Date().toISOString();
  const row = await db
    .prepare("SELECT token FROM admin_sessions WHERE token = ? AND expires_at > ?")
    .get(token, now);
  return Boolean(row);
}

function cleanUsername(value) {
  const text = cleanText(value, "Username", 32);
  if (!/^[a-zA-Z0-9._-]{2,32}$/.test(text)) {
    throw new HttpError(400, "Username must be 2–32 letters, numbers, dots, dashes or underscores");
  }
  return text;
}

function cleanPassword(value) {
  if (typeof value !== "string" || value.length < 4 || value.length > 72) {
    throw new HttpError(400, "Password must be 4–72 characters");
  }
  return value;
}

/**
 * @param {any} db
 * @param {number} projectId
 * @param {string} rel
 * @param {string} username
 */
async function claimForWrite(db, projectId, rel, username) {
  const imgRow = await db
    .prepare("SELECT id, status FROM images WHERE project_id = ? AND file_path = ?")
    .get(projectId, rel);
  if (imgRow && imgRow.status === "approved") {
    throw new HttpError(
      403,
      "Photo is approved and locked. Must be unlocked by an admin or reviewer to edit.",
    );
  }
  const row = await db
    .prepare(
      "SELECT claimed_by, claimed_at FROM image_claims WHERE project_id = ? AND rel_path = ?",
    )
    .get(projectId, rel);
  const now = new Date().toISOString();
  const isExpired =
    row?.claimed_at && new Date(row.claimed_at).getTime() < Date.now() - 15 * 60 * 1000;
  if (!row?.claimed_by || isExpired || row.claimed_by === username) {
    await db
      .prepare(
        `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status) VALUES (?, ?, ?, ?, 'open')
       ON CONFLICT(project_id, rel_path) DO UPDATE SET
         claimed_by = excluded.claimed_by,
         claimed_at = excluded.claimed_at,
         status = CASE WHEN image_claims.status = 'incomplete' THEN 'open' ELSE COALESCE(image_claims.status, 'open') END`,
      )
      .run(projectId, rel, username, now);
    await db
      .prepare(
        "UPDATE images SET locked_by = ?, locked_at = CURRENT_TIMESTAMP WHERE project_id = ? AND file_path = ?",
      )
      .run(username, projectId, rel);
    return;
  }
  throw new HttpError(409, `Claimed by ${row.claimed_by}`);
}

/**
 * @param {import("http").ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

/**
 * @param {import("http").IncomingMessage} req
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 8_000_000) {
        reject(new HttpError(413, "Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, "Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * @param {string} root
 */
function readConfig(root) {
  const file = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(file)) {
    const initial = { imageFolder: "samples" };
    fs.writeFileSync(file, `${JSON.stringify(initial, null, 2)}\n`);
    return initial;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new HttpError(500, "labelling.config.json is not valid JSON");
  }
  if (!parsed || typeof parsed.imageFolder !== "string" || !parsed.imageFolder.trim()) {
    throw new HttpError(500, "labelling.config.json needs an imageFolder string");
  }
  return { imageFolder: parsed.imageFolder.trim() };
}

/**
 * @param {string} value
 * @param {string} field
 * @param {number} max
 */
function cleanText(value, field, max) {
  if (typeof value !== "string") throw new HttpError(400, `${field} is required`);
  const text = value.trim();
  if (!text) throw new HttpError(400, `${field} is required`);
  if (text.length > max) throw new HttpError(400, `${field} is too long`);
  if (/[\r\n]/.test(text)) throw new HttpError(400, `${field} cannot contain line breaks`);
  return text;
}

/**
 * @param {string} text
 * @param {string} delim
 */
function parseCsvTable(text, delim) {
  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === delim) {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((part) => part.trim())) rows.push(row);
      row = [];
      continue;
    }
    cell += ch;
  }
  row.push(cell);
  if (row.some((part) => part.trim())) rows.push(row);
  return rows;
}

/**
 * @param {string} text
 */
function parseClassCsv(text) {
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const commas = (first.match(/,/g) ?? []).length;
  const semis = (first.match(/;/g) ?? []).length;
  const table = parseCsvTable(text, semis > commas ? ";" : ",");
  if (table.length === 0) return [];
  const head = table[0].map((cell) => cell.trim().toLowerCase());
  const icIdx = head.indexOf("ic");
  const desIdx = head.indexOf("des");
  const hasHeader = icIdx !== -1 && desIdx !== -1;
  const iCol = hasHeader ? icIdx : 0;
  const dCol = hasHeader ? desIdx : 1;
  return table.slice(hasHeader ? 1 : 0).map((row) => ({
    ic: (row[iCol] ?? "").trim(),
    des: (row[dCol] ?? "").trim(),
  }));
}

/**
 * @param {any} db
 * @param {number} projectId
 * @param {{ ic: string, des: string }[]} rows
 */
async function importClasses(db, projectId, rows) {
  const seenRows = await db.prepare("SELECT ic FROM classes WHERE project_id = ?").all(projectId);
  const seen = new Set(seenRows.map((row) => String(row.ic).trim().toLowerCase()));
  const used = await usedColors(db, projectId);
  const free = shuffle(CLASS_PALETTE.filter((color) => !used.has(color)));
  const nextIdRow = await db
    .prepare("SELECT COALESCE(MAX(id), -1) + 1 AS id FROM classes WHERE project_id = ?")
    .get(projectId);
  let nextId = Number(nextIdRow?.id ?? 0);
  const insert = db.prepare(
    "INSERT INTO classes (project_id, id, ic, des, color) VALUES (?, ?, ?, ?, ?)",
  );
  let added = 0;
  let skipped = 0;
  let invalid = 0;
  const tx = db.transaction(async () => {
    for (const row of rows) {
      const ic = row.ic.trim();
      const des = row.des.trim();
      if (
        !ic ||
        !des ||
        ic.length > 40 ||
        des.length > 120 ||
        /[\r\n]/.test(ic) ||
        /[\r\n]/.test(des)
      ) {
        invalid += 1;
        continue;
      }
      const key = ic.toLowerCase();
      if (seen.has(key)) {
        skipped += 1;
        continue;
      }
      seen.add(key);
      const color = free.pop() ?? spareColor(used, nextId);
      used.add(color);
      await insert.run(projectId, nextId, ic, des, color);
      nextId += 1;
      added += 1;
    }
  });
  await tx();
  return { added, skipped, invalid };
}

/**
 * @param {string} folder
 */
function folderError(folder) {
  try {
    const stat = fs.statSync(folder);
    if (!stat.isDirectory()) return "Not a folder";
    return null;
  } catch {
    return "Folder not found";
  }
}

/**
 * @param {string} folder
 * @param {number} [limit]
 */
function listImages(folder, limit = MAX_IMAGES) {
  /** @type {string[]} */
  const out = [];
  /**
   * @param {string} dir
   * @param {string} rel
   * @param {number} depth
   */
  function walk(dir, rel, depth) {
    if (out.length >= limit || depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        const lower = ent.name.toLowerCase();
        // Skip known export artifact directories to prevent exported copies or crops from being re-imported as dataset images
        if (lower === "crops" || lower === "annotations" || lower === "labels") continue;
        if (
          (lower === "train" || lower === "val") &&
          (rel.toLowerCase() === "images" || rel === "")
        )
          continue;
        walk(path.join(dir, ent.name), childRel, depth + 1);
      } else if (IMAGE_EXT.has(path.extname(ent.name).toLowerCase())) {
        out.push(childRel);
      }
      if (out.length >= limit) return;
    }
  }
  walk(folder, "", 0);
  return out;
}

/**
 * @param {string} folder
 * @param {string} relName
 */
function resolveInside(folder, relName) {
  if (typeof relName !== "string" || !relName) throw new HttpError(400, "Bad image name");
  const normalized = relName.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) {
    throw new HttpError(400, "Bad image name");
  }
  const full = path.resolve(folder, ...parts);
  const root = path.resolve(folder);
  const fullNorm = process.platform === "win32" ? full.toLowerCase() : full;
  const rootNorm = process.platform === "win32" ? root.toLowerCase() : root;
  if (fullNorm !== rootNorm && !fullNorm.startsWith(rootNorm + path.sep)) {
    throw new HttpError(400, "Bad image name");
  }
  return full;
}

/**
 * @param {string} imageFull
 */
function labelFileFor(imageFull) {
  const ext = path.extname(imageFull);
  const base = path.basename(imageFull, ext);
  return path.join(path.dirname(imageFull), `${base}.txt`);
}

const THUMB_MAX_EDGE = 192;
const THUMB_JPEG_QUALITY = 70;

/** @type {Map<string, Promise<string>>} */
const thumbInflight = new Map();

/**
 * Absolute `data/thumbs/{projectId}` directory. Rejects ids that could escape it.
 * @param {string} root
 * @param {number} projectId
 */
function thumbProjectDir(root, projectId) {
  const id = Number(projectId);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Bad project id");
  const thumbsRoot = path.resolve(root, "data", "thumbs");
  const dir = path.resolve(thumbsRoot, String(id));
  const dirNorm = process.platform === "win32" ? dir.toLowerCase() : dir;
  const rootNorm = process.platform === "win32" ? thumbsRoot.toLowerCase() : thumbsRoot;
  if (!dirNorm.startsWith(`${rootNorm}${path.sep}`)) throw new HttpError(400, "Bad project id");
  return dir;
}

/**
 * Local thumb path. Keeps the original relative folders and forces `.jpg`.
 * @param {string} root
 * @param {number} projectId
 * @param {string} filename
 */
function thumbDestFor(root, projectId, filename) {
  const dir = thumbProjectDir(root, projectId);
  if (typeof filename !== "string" || !filename) throw new HttpError(400, "Bad image name");
  const normalized = filename.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) {
    throw new HttpError(400, "Bad image name");
  }
  const leaf = parts[parts.length - 1];
  const ext = path.posix.extname(leaf);
  const base = path.posix.basename(leaf, ext);
  if (!base || base === "." || base === "..") throw new HttpError(400, "Bad image name");
  parts[parts.length - 1] = `${base}.jpg`;
  const dest = path.resolve(dir, ...parts);
  const dirNorm = process.platform === "win32" ? dir.toLowerCase() : dir;
  const destNorm = process.platform === "win32" ? dest.toLowerCase() : dest;
  if (!destNorm.startsWith(`${dirNorm}${path.sep}`)) throw new HttpError(400, "Bad image name");
  return dest;
}

/**
 * SMB (or project-folder) original for a catalogue name. Read-only.
 * @param {string} root
 * @param {number} projectId
 * @param {string} filename
 * @param {any} [db]
 */
async function originalImagePath(root, projectId, filename, db) {
  const database = db ?? (await getDb(root));
  const project = await database
    .prepare("SELECT id, folder FROM projects WHERE id = ?")
    .get(projectId);
  if (!project || typeof project.folder !== "string") {
    throw new HttpError(404, "Project not found");
  }
  return resolveInside(path.resolve(root, project.folder), filename);
}

/**
 * @param {string} root
 * @param {number} projectId
 * @param {string} filename
 * @param {string} dest
 * @param {{ db?: any, sourceFull?: string }} opts
 */
async function writeThumb(root, projectId, filename, dest, opts) {
  const sourceFull = opts.sourceFull
    ? path.resolve(opts.sourceFull)
    : await originalImagePath(root, projectId, filename, opts.db);
  const sourceNorm = process.platform === "win32" ? sourceFull.toLowerCase() : sourceFull;
  const destNorm = process.platform === "win32" ? dest.toLowerCase() : dest;
  if (sourceNorm === destNorm) throw new HttpError(500, "Refusing to overwrite the original");
  let sourceStat;
  try {
    sourceStat = await fs.promises.stat(sourceFull);
  } catch (err) {
    if (err && /** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") {
      throw new HttpError(404, "Image not found");
    }
    throw err;
  }
  if (!sourceStat.isFile()) throw new HttpError(404, "Image not found");
  if (!IMAGE_EXT.has(path.extname(sourceFull).toLowerCase())) {
    throw new HttpError(400, "Not an image");
  }

  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${process.pid}.tmp`);
  try {
    await sharp(sourceFull, { sequentialRead: true, failOn: "none" })
      .rotate()
      .resize({
        width: THUMB_MAX_EDGE,
        height: THUMB_MAX_EDGE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality: THUMB_JPEG_QUALITY })
      .toFile(tmp);
    await fs.promises.rm(dest, { force: true });
    await fs.promises.rename(tmp, dest);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return dest;
}

/**
 * Local JPEG under `data/thumbs/{projectId}/{filename}.jpg`.
 * Returns the existing file immediately. Otherwise reads the original once,
 * resizes to fit inside 192px, and writes only under `data/thumbs`.
 * Catalogue rescan does not call this; `GET /api/thumb` generates on demand,
 * and `scripts/generate-thumbs.mjs` can fill in thumbs for images already registered.
 *
 * @param {number} projectId
 * @param {string} filename catalogue `file_path` (POSIX, folders allowed)
 * @param {{ root?: string, db?: any, sourceFull?: string }} [opts]
 * @returns {Promise<string>} absolute path of the local thumb
 */
export async function ensureThumb(projectId, filename, opts = {}) {
  const root = opts.root ?? process.cwd();
  const dest = thumbDestFor(root, projectId, filename);
  try {
    const existing = await fs.promises.stat(dest);
    if (existing.isFile() && existing.size > 0) return dest;
  } catch (err) {
    if (!err || /** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") throw err;
  }

  const pending = thumbInflight.get(dest);
  if (pending) return pending;

  /** @type {Promise<string>} */
  let job;
  job = writeThumb(root, projectId, filename, dest, opts).finally(() => {
    if (thumbInflight.get(dest) === job) thumbInflight.delete(dest);
  });
  thumbInflight.set(dest, job);
  return job;
}

/**
 * Delete `data/thumbs/{projectId}` after the project row is gone.
 * Does not touch the project image folder.
 * @param {string} root
 * @param {number} projectId
 */
export async function removeProjectThumbs(root, projectId) {
  const dir = thumbProjectDir(root, projectId);
  await fs.promises.rm(dir, { recursive: true, force: true });
}

/**
 * Recursively remove all .txt files in a folder, leaving all other files (photos) and folder structure alone.
 * @param {string} dir
 */
function removeTxtFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      removeTxtFiles(full);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".txt")) {
      try {
        fs.unlinkSync(full);
      } catch (err) {
        console.error(`[label-api] Failed to delete ${full}:`, err);
      }
    }
  }
}

/**
 * @param {string} val
 */
function formatYamlValue(val) {
  const str = String(val);
  if (!str || /^[\s:#{}[\],&*?|<>!=%@\\'"-]|[\s:#]$/.test(str) || /[:#\r\n]/.test(str)) {
    return JSON.stringify(str);
  }
  return str;
}

/**
 * @param {{ id: number, ic: string }[]} classes
 * @param {"labels_only" | "full_tar"} exportType
 */
function buildDataYaml(classes, exportType) {
  const trainTarget = exportType === "labels_only" ? "train.txt" : "images/train";
  const valTarget = exportType === "labels_only" ? "val.txt" : "images/val";
  const lines = ["path: .", `train: ${trainTarget}`, `val: ${valTarget}`];
  if (classes.length === 0) {
    lines.push("names: {}");
  } else {
    lines.push("names:");
    for (const cls of classes) {
      lines.push(`  ${cls.id}: ${formatYamlValue(cls.ic)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Fast synchronous dimension extractor for JPEG, PNG, WebP, BMP.
 * Reads only the required header bytes from disk without loading full multi-MB files.
 * @param {string} filePath
 * @returns {{ width: number, height: number }}
 */
function getImageDimensions(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, 65536, 0);
    fs.closeSync(fd);
    fd = undefined;

    // PNG
    if (
      bytesRead >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }

    // BMP
    if (bytesRead >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
      return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
    }

    // WebP
    if (
      bytesRead >= 30 &&
      buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WEBP"
    ) {
      const tag = buf.toString("ascii", 12, 16);
      if (tag === "VP8 " && bytesRead >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      if (tag === "VP8L" && bytesRead >= 25 && buf[20] === 0x2f) {
        const b0 = buf[21];
        const b1 = buf[22];
        const b2 = buf[23];
        const b3 = buf[24];
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width, height };
      }
      if (tag === "VP8X" && bytesRead >= 30) {
        const width = 1 + buf.readUIntLE(24, 3);
        const height = 1 + buf.readUIntLE(27, 3);
        return { width, height };
      }
    }

    // JPEG
    if (bytesRead >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < bytesRead) {
        if (buf[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buf[offset + 1];
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          const height = buf.readUInt16BE(offset + 5);
          const width = buf.readUInt16BE(offset + 7);
          return { width, height };
        }
        const segmentLength = buf.readUInt16BE(offset + 2);
        offset += 2 + segmentLength;
      }
    }
  } catch {
    /* fallback to default */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return { width: 1920, height: 1080 };
}

/**
 * Fast synchronous check for EXIF orientation tag (0x0112) !== 1.
 * Reads up to 64KB from image file header.
 * @param {string} filePath
 * @returns {number} orientation (1 if normal/unspecified, 2-8 if rotated/flipped)
 */
function getImageExifOrientation(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, 65536, 0);
    fs.closeSync(fd);
    fd = undefined;

    // JPEG
    if (bytesRead >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 4 <= bytesRead) {
        if (buf[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buf[offset + 1];
        if (marker === 0xd8) {
          offset += 2;
          continue;
        }
        if (marker >= 0xd0 && marker <= 0xd7) {
          offset += 2;
          continue;
        }
        if (marker === 0xd9 || marker === 0xda) break;
        const segmentLength = buf.readUInt16BE(offset + 2);
        if (segmentLength < 2) break;
        if (
          marker === 0xe1 &&
          offset + 10 <= bytesRead &&
          buf[offset + 4] === 0x45 && // 'E'
          buf[offset + 5] === 0x78 && // 'x'
          buf[offset + 6] === 0x69 && // 'i'
          buf[offset + 7] === 0x66 && // 'f'
          buf[offset + 8] === 0x00 &&
          buf[offset + 9] === 0x00
        ) {
          const tiffStart = offset + 10;
          const maxBytes = Math.min(bytesRead, offset + 2 + segmentLength);
          const orientation = parseTiffOrientation(buf, tiffStart, maxBytes);
          if (orientation !== null) return orientation;
        }
        offset += 2 + segmentLength;
      }
    }

    // PNG
    if (
      bytesRead >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      let offset = 8;
      while (offset + 8 <= bytesRead) {
        const chunkLen = buf.readUInt32BE(offset);
        const chunkType = buf.toString("ascii", offset + 4, offset + 8);
        if (chunkType === "eXIf") {
          const tiffStart = offset + 8;
          const maxBytes = Math.min(bytesRead, tiffStart + chunkLen);
          const orientation = parseTiffOrientation(buf, tiffStart, maxBytes);
          if (orientation !== null) return orientation;
        }
        if (chunkType === "IEND") break;
        offset += 12 + chunkLen;
      }
    }
  } catch {
    /* fallback to default */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return 1;
}

/**
 * @param {Buffer} buf
 * @param {number} tiffStart
 * @param {number} maxBytes
 * @returns {number | null}
 */
function parseTiffOrientation(buf, tiffStart, maxBytes) {
  if (tiffStart + 8 > maxBytes) return null;
  const b0 = buf[tiffStart];
  const b1 = buf[tiffStart + 1];
  let littleEndian = false;
  if (b0 === 0x49 && b1 === 0x49) {
    littleEndian = true;
  } else if (b0 === 0x4d && b1 === 0x4d) {
    littleEndian = false;
  } else {
    return null;
  }

  const magic = littleEndian ? buf.readUInt16LE(tiffStart + 2) : buf.readUInt16BE(tiffStart + 2);
  if (magic !== 42) return null;

  const ifdOffset = littleEndian
    ? buf.readUInt32LE(tiffStart + 4)
    : buf.readUInt32BE(tiffStart + 4);
  const ifdStart = tiffStart + ifdOffset;
  if (ifdStart + 2 > maxBytes) return null;

  const entryCount = littleEndian ? buf.readUInt16LE(ifdStart) : buf.readUInt16BE(ifdStart);
  for (let i = 0; i < entryCount; i++) {
    const entryStart = ifdStart + 2 + i * 12;
    if (entryStart + 12 > maxBytes) break;
    const tag = littleEndian ? buf.readUInt16LE(entryStart) : buf.readUInt16BE(entryStart);
    if (tag === 0x0112) {
      return littleEndian ? buf.readUInt16LE(entryStart + 8) : buf.readUInt16BE(entryStart + 8);
    }
  }
  return 1;
}

/**
 * @param {{ name: string }} project
 * @param {{ id: number, ic: string, ic_codes?: string[] }[]} classes
 * @param {Array<{ id: number, relName: string, source_image_path: string, export_image_relative: string, split: string, txt_full_path: string }>} items
 * @param {"labels_only" | "full_tar"} exportType
 * @param {Map<number, number> | null} [classMap]
 * @param {Map<number, { id: number, ic: string, part_type?: string | null }> | null} [originalClassById]
 */
function buildCocoDatasets(
  project,
  classes,
  items,
  exportType,
  classMap = null,
  originalClassById = null,
) {
  const categories = classes.map((cls) => ({
    id: cls.id,
    name: cls.ic,
    supercategory: "part",
    ...(Array.isArray(cls.ic_codes) && cls.ic_codes.length > 0 ? { ic_codes: cls.ic_codes } : {}),
  }));

  const createdDate = new Date().toISOString();
  const year = new Date().getFullYear();
  let totalAnnotations = 0;

  function makeSplitJson(splitName) {
    const splitItems = items.filter((item) => item.split === splitName);
    const images = [];
    const annotations = [];
    let annotationId = 1;

    for (const item of splitItems) {
      const dimensions = getImageDimensions(item.source_image_path);
      const W = dimensions.width;
      const H = dimensions.height;
      const fileName =
        exportType === "full_tar" ? path.basename(item.export_image_relative) : item.relName;

      images.push({
        id: item.id,
        file_name: fileName,
        width: W,
        height: H,
      });

      const boxes = readBoxes(item.txt_full_path);
      for (const box of boxes) {
        let x_min = (box.x - box.w / 2) * W;
        let y_min = (box.y - box.h / 2) * H;
        let bbox_w = box.w * W;
        let bbox_h = box.h * H;
        const origClass = originalClassById?.get(box.classId) ?? null;
        const mappedClassId = classMap?.has(box.classId) ? classMap.get(box.classId) : box.classId;

        // Clamp to image dimensions
        x_min = Math.max(0, Math.min(W, x_min));
        y_min = Math.max(0, Math.min(H, y_min));
        bbox_w = Math.max(0, Math.min(W - x_min, bbox_w));
        bbox_h = Math.max(0, Math.min(H - y_min, bbox_h));

        x_min = Math.round(x_min * 100) / 100;
        y_min = Math.round(y_min * 100) / 100;
        bbox_w = Math.round(bbox_w * 100) / 100;
        bbox_h = Math.round(bbox_h * 100) / 100;
        const area = Math.round(bbox_w * bbox_h * 100) / 100;

        const segmentation =
          Array.isArray(box.points) && box.points.length >= 3
            ? [
                box.points.flatMap(([px, py]) => [
                  Math.round(px * W * 100) / 100,
                  Math.round(py * H * 100) / 100,
                ]),
              ]
            : [];

        annotations.push({
          id: annotationId++,
          image_id: item.id,
          category_id: mappedClassId,
          bbox: [x_min, y_min, bbox_w, bbox_h],
          area,
          segmentation,
          iscrowd: 0,
          ...(origClass ? { ic: origClass.ic, original_class_id: origClass.id } : {}),
        });
        totalAnnotations++;
      }
    }

    const data = {
      info: {
        description: `${project.name} LS-Marker Dataset Export`,
        version: "1.0",
        year,
        date_created: createdDate,
      },
      licenses: [],
      images,
      annotations,
      categories,
    };

    return `${JSON.stringify(data, null, 2)}\n`;
  }

  return {
    trainJson: makeSplitJson("train"),
    valJson: makeSplitJson("val"),
    totalAnnotations,
  };
}

/**
 * @param {import("tar-stream").Pack} pack
 * @param {string} name
 * @param {Buffer | string} content
 */
function addTarBuffer(pack, name, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return new Promise((resolve, reject) => {
    pack.entry({ name, size: buf.length, mode: 0o644, mtime: new Date() }, buf, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * @param {import("tar-stream").Pack} pack
 * @param {string} name
 */
function addTarDirectory(pack, name) {
  const dirName = name.endsWith("/") ? name : `${name}/`;
  return new Promise((resolve, reject) => {
    pack.entry({ name: dirName, type: "directory", mode: 0o755, mtime: new Date() }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Streams a single file from disk directly into the TAR pack stream with zero full-file RAM buffering.
 * @param {import("tar-stream").Pack} pack
 * @param {string} entryName
 * @param {string} filePath
 * @param {() => boolean} isAborted
 * @param {(stream: import("node:fs").ReadStream | null) => void} setActiveStream
 */
async function streamFileIntoTar(pack, entryName, filePath, isAborted, setActiveStream) {
  if (isAborted()) return;
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    await addTarBuffer(pack, entryName, Buffer.alloc(0));
    return;
  }
  if (!stat.isFile() || stat.size === 0) {
    await addTarBuffer(pack, entryName, Buffer.alloc(0));
    return;
  }
  await new Promise((resolve, reject) => {
    if (isAborted()) {
      resolve();
      return;
    }
    const entry = pack.entry(
      { name: entryName, size: stat.size, mode: 0o644, mtime: stat.mtime },
      (err) => {
        setActiveStream(null);
        if (err && !isAborted()) reject(err);
        else resolve();
      },
    );
    const readStream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    setActiveStream(readStream);
    readStream.on("error", (err) => {
      setActiveStream(null);
      entry.destroy(err);
      if (isAborted()) resolve();
      else reject(err);
    });
    entry.on("error", (err) => {
      setActiveStream(null);
      readStream.destroy();
      if (isAborted()) resolve();
      else reject(err);
    });
    readStream.pipe(entry);
  });
}

/**
 * @param {import("./db.mjs").PostgresDatabase} db
 * @param {{ id: number, name: string, folder: string }} project
 * @param {string} resolvedFolder
 * @param {"labels_only" | "full_tar"} exportType
 * @param {number} trainSplitPct
 * @param {"yolo" | "coco" | "dino"} [exportFormat]
 * @param {"all" | "approved"} [exportScope]
 * @param {"ic" | "general"} [classMode]
 */
export async function prepareExportPlan(
  db,
  project,
  resolvedFolder,
  exportType,
  trainSplitPct,
  exportFormat = "yolo",
  exportScope = "all",
  classMode = "ic",
) {
  const dbClasses = await listClasses(db, project.id);
  /** @type {{ id: number, ic: string, ic_codes?: string[] }[]} */
  let classes = [];
  /** @type {Map<number, number> | null} */
  let classMap = null;
  /** @type {Map<number, { id: number, ic: string, part_type?: string | null }>} */
  const originalClassById = new Map(dbClasses.map((c) => [c.id, c]));

  if (classMode === "general") {
    const classMapping = loadExportClassMapping();
    /** @type {Map<string, string[]>} */
    const generalGroups = new Map();
    classMap = new Map();

    let sourceClasses = dbClasses;
    if (sourceClasses.length === 0) {
      const classesFile = path.join(resolvedFolder, "classes.txt");
      if (fs.existsSync(classesFile)) {
        try {
          const lines = fs.readFileSync(classesFile, "utf8").split(/\r?\n/);
          sourceClasses = lines
            .map((line, idx) => ({ id: idx, ic: line.trim() }))
            .filter((row) => Boolean(row.ic));
          for (const c of sourceClasses) {
            originalClassById.set(c.id, c);
          }
        } catch {
          /* ignore classes.txt fallback error */
        }
      }
    }

    if (sourceClasses.length > 0) {
      const resolvedByClassId = new Map();
      for (const c of sourceClasses) {
        const generalName = resolveExportPartType(c, classMapping);
        resolvedByClassId.set(c.id, generalName);
        if (!generalGroups.has(generalName)) {
          generalGroups.set(generalName, []);
        }
        generalGroups.get(generalName).push(c.ic.trim());
      }
      // Sort unique part types deterministically so category IDs are stable and
      // independent of IC code ordering or additions.
      const sortedNames = Array.from(generalGroups.keys()).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      /** @type {Map<string, number>} */
      const generalClassMap = new Map();
      sortedNames.forEach((generalName, idx) => {
        generalClassMap.set(generalName, idx);
        classes.push({
          id: idx,
          ic: generalName,
          ic_codes: generalGroups.get(generalName),
        });
      });
      for (const c of sourceClasses) {
        const generalName = resolvedByClassId.get(c.id);
        classMap.set(c.id, generalClassMap.get(generalName));
      }
    }
  } else {
    classes = dbClasses.map((c) => ({ id: c.id, ic: c.ic }));
    if (classes.length === 0) {
      const classesFile = path.join(resolvedFolder, "classes.txt");
      if (fs.existsSync(classesFile)) {
        try {
          const lines = fs.readFileSync(classesFile, "utf8").split(/\r?\n/);
          classes = lines
            .map((line, idx) => ({ id: idx, ic: line.trim() }))
            .filter((row) => Boolean(row.ic));
          for (const c of classes) {
            originalClassById.set(c.id, c);
          }
        } catch {
          /* ignore classes.txt fallback error */
        }
      }
    }
  }

  const claimsMap = new Map(
    (
      await db
        .prepare("SELECT rel_path, status FROM image_claims WHERE project_id = ?")
        .all(project.id)
    ).map((r) => [r.rel_path, r.status]),
  );

  const imagesMap = new Map(
    (
      await db.prepare("SELECT file_path, status FROM images WHERE project_id = ?").all(project.id)
    ).map((r) => [r.file_path, r.status]),
  );

  const allRelImages = listImages(resolvedFolder, Infinity);
  const candidates = [];
  const seenPaths = new Set();
  for (const relName of allRelImages) {
    const normRel = normalizePath(relName);
    if (seenPaths.has(normRel)) continue;
    seenPaths.add(normRel);
    const imageFull = resolveInside(resolvedFolder, relName);
    if (!fs.existsSync(imageFull)) continue;
    const txtFull = labelFileFor(imageFull);
    const hasTxt = fs.existsSync(txtFull);
    const claimStatus = claimsMap.get(normRel) ?? claimsMap.get(relName);
    const dbStatus = imagesMap.get(normRel) ?? imagesMap.get(relName);
    const isIncomplete = dbStatus === "incomplete" || claimStatus === "incomplete";
    const isApproved = (dbStatus === "approved" || claimStatus === "approved") && !isIncomplete;
    const isCompleted =
      isApproved ||
      (!isIncomplete && (dbStatus === "completed" || claimStatus === "complete" || hasTxt));
    const eligible = exportScope === "approved" ? isApproved : isCompleted;
    candidates.push({ relName: normRel, imageFull, txtFull, completed: eligible });
  }

  const eligibleOnly = candidates.filter((c) => c.completed);
  const selected =
    exportScope === "approved" ? eligibleOnly : eligibleOnly.length > 0 ? eligibleOnly : candidates;

  const total = selected.length;
  let trainCount = Math.round((total * trainSplitPct) / 100);
  if (total >= 2 && trainSplitPct > 0 && trainSplitPct < 100) {
    trainCount = Math.max(1, Math.min(total - 1, trainCount));
  }

  const items = selected.map((entry, index) => {
    const id = index + 1;
    const paddedId = String(id).padStart(6, "0");
    const rawExt = path.extname(entry.imageFull);
    const ext = rawExt || ".jpg";
    const baseName = path.basename(entry.imageFull, rawExt);
    const uniqueStem = `${paddedId}_${baseName}`;
    const split = index < trainCount ? "train" : "val";
    return {
      id,
      relName: entry.relName,
      source_image_path: entry.imageFull,
      export_image_relative: `images/${split}/${uniqueStem}${ext}`,
      export_label_relative: `labels/${split}/${uniqueStem}.txt`,
      split,
      txt_full_path: entry.txtFull,
    };
  });

  const manifest = {
    project_name: project.name,
    export_format: exportFormat,
    export_type: exportType,
    export_scope: exportScope,
    class_mode: classMode,
    exported_at: new Date().toISOString(),
    total_items: items.length,
    classes: classes.map((c) => c.ic),
    categories: classes.map((c) => ({
      id: c.id,
      name: c.ic,
      supercategory: "part",
    })),
    class_to_id: Object.fromEntries(classes.map((c) => [c.ic, c.id])),
    id_to_class: Object.fromEntries(classes.map((c) => [c.id, c.ic])),
    items: items.map((item) => ({
      id: item.id,
      source_image_path: item.source_image_path,
      export_image_relative: item.export_image_relative,
      export_label_relative: item.export_label_relative,
      split: item.split,
    })),
  };

  return { classes, items, manifest, classMap, originalClassById };
}

/**
 * Builds dimensions.json metadata containing only classes that have dimension values set.
 * @param {{ id: number, name: string }} project
 * @param {Array<{
 *   id: number,
 *   ic: string,
 *   des?: string,
 *   part_type?: string | null,
 *   dim1_name?: string | null,
 *   dim1_mm?: number | null,
 *   dim2_name?: string | null,
 *   dim2_mm?: number | null,
 *   dim3_name?: string | null,
 *   dim3_mm?: number | null,
 * }>} classes
 */
export function buildDimensionsJson(project, classes) {
  const hasMm = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
  const withValues = classes
    .filter((c) => {
      const pt = c.part_type ? String(c.part_type).trim().toLowerCase() : "none";
      if (!pt || pt === "none") return false;
      return hasMm(c.dim1_mm) || hasMm(c.dim2_mm) || hasMm(c.dim3_mm);
    })
    .map((c) => {
      const dimensions = [];
      if (hasMm(c.dim1_mm)) {
        dimensions.push({ name: c.dim1_name || "dim1", mm: Number(c.dim1_mm) });
      }
      if (hasMm(c.dim2_mm)) {
        dimensions.push({ name: c.dim2_name || "dim2", mm: Number(c.dim2_mm) });
      }
      if (hasMm(c.dim3_mm)) {
        dimensions.push({ name: c.dim3_name || "dim3", mm: Number(c.dim3_mm) });
      }
      return {
        id: c.id,
        ic: c.ic,
        description: c.des || "",
        part_type: c.part_type,
        dimensions,
        dim1_name: c.dim1_name ?? null,
        dim1_mm: hasMm(c.dim1_mm) ? Number(c.dim1_mm) : null,
        dim2_name: c.dim2_name ?? null,
        dim2_mm: hasMm(c.dim2_mm) ? Number(c.dim2_mm) : null,
        dim3_name: c.dim3_name ?? null,
        dim3_mm: hasMm(c.dim3_mm) ? Number(c.dim3_mm) : null,
      };
    });

  return `${JSON.stringify(
    {
      project_name: project.name,
      exported_at: new Date().toISOString(),
      unit: "mm",
      classes: withValues,
    },
    null,
    2,
  )}\n`;
}

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {import("./db.mjs").PostgresDatabase} db
 * @param {{ id: number, name: string, folder: string }} project
 * @param {string} resolvedFolder
 * @param {"labels_only" | "full_tar"} exportType
 * @param {number} trainSplitPct
 * @param {"all" | "approved"} [exportScope]
 * @param {boolean} [isSegmentationMode]
 * @param {"ic" | "general"} [classMode]
 * @param {string | null} [customFileName]
 */
async function streamYoloExport(
  req,
  res,
  db,
  project,
  resolvedFolder,
  exportType,
  trainSplitPct,
  exportScope = "all",
  isSegmentationMode = false,
  classMode = "ic",
  customFileName = null,
) {
  const { classes, items, manifest, classMap } = await prepareExportPlan(
    db,
    project,
    resolvedFolder,
    exportType,
    trainSplitPct,
    "yolo",
    exportScope,
    classMode,
  );

  // Strict YOLO-seg compliance: detect if segmentation is explicitly requested
  // or if the dataset contains mixed annotation types (at least one polygon).
  let isSegmentation = Boolean(isSegmentationMode);
  if (!isSegmentation) {
    for (const item of items) {
      if (!item.txt_full_path || !fs.existsSync(item.txt_full_path)) continue;
      const boxes = readBoxes(item.txt_full_path);
      if (boxes.some((b) => Array.isArray(b.points) && b.points.length >= 3)) {
        isSegmentation = true;
        break;
      }
    }
  }

  if (isSegmentation) {
    manifest.export_format = "yolo-seg";
    manifest.is_segmentation = true;
  }

  const dataYaml = buildDataYaml(classes, exportType);
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  const safeName = project.name.replace(/[^a-zA-Z0-9_-]/g, "_") || "yolo";
  const fileName =
    customFileName ||
    (exportType === "labels_only" ? `${safeName}_labels_yolo.tar` : `${safeName}_yolo.tar`);

  res.statusCode = 200;
  res.setHeader("Content-Type", "application/x-tar");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("Cache-Control", "no-store");

  let aborted = false;
  /** @type {import("node:fs").ReadStream | null} */
  let activeReadStream = null;
  const pack = tar.pack();

  const onDisconnect = () => {
    if (!res.writableEnded) {
      aborted = true;
      if (activeReadStream) {
        activeReadStream.destroy();
        activeReadStream = null;
      }
      pack.destroy();
    }
  };

  req.on("aborted", onDisconnect);
  res.on("close", onDisconnect);

  const streamFinished = new Promise((resolve, reject) => {
    res.on("finish", resolve);
    res.on("close", resolve);
    res.on("error", (err) => {
      if (aborted) resolve();
      else reject(err);
    });
    pack.on("error", (err) => {
      if (aborted) resolve();
      else reject(err);
    });
  });

  pack.pipe(res);

  const writeLabelToTar = async (relPath, txtFullPath) => {
    let labelContent = "";
    if (txtFullPath && fs.existsSync(txtFullPath)) {
      const boxes = readBoxes(txtFullPath);
      const mappedBoxes = classMap
        ? boxes.map((box) => ({
            ...box,
            classId: classMap.has(box.classId) ? classMap.get(box.classId) : box.classId,
          }))
        : boxes;
      const lines = mappedBoxes.map((box) =>
        isSegmentation ? formatYoloSegLine(box) : formatBoxLine(box),
      );
      labelContent = lines.length ? `${lines.join("\n")}\n` : "";
    }
    await addTarBuffer(pack, relPath, labelContent);
  };

  try {
    await addTarBuffer(pack, "data.yaml", dataYaml);
    await addTarBuffer(pack, "export_manifest.json", manifestJson);

    if (exportType === "labels_only") {
      const trainPaths = items
        .filter((item) => item.split === "train")
        .map((item) => item.source_image_path);
      const valPaths = items
        .filter((item) => item.split === "val")
        .map((item) => item.source_image_path);

      await addTarBuffer(pack, "train.txt", trainPaths.length ? `${trainPaths.join("\n")}\n` : "");
      await addTarBuffer(pack, "val.txt", valPaths.length ? `${valPaths.join("\n")}\n` : "");
      await addTarDirectory(pack, "labels/train/");
      await addTarDirectory(pack, "labels/val/");

      for (const item of items) {
        if (aborted) break;
        await writeLabelToTar(item.export_label_relative, item.txt_full_path);
      }
    } else {
      await addTarDirectory(pack, "images/train/");
      await addTarDirectory(pack, "images/val/");
      await addTarDirectory(pack, "labels/train/");
      await addTarDirectory(pack, "labels/val/");

      for (const item of items) {
        if (aborted) break;
        await streamFileIntoTar(
          pack,
          item.export_image_relative,
          item.source_image_path,
          () => aborted,
          (s) => {
            activeReadStream = s;
          },
        );
        if (aborted) break;
        await writeLabelToTar(item.export_label_relative, item.txt_full_path);
      }
    }

    if (!aborted) {
      pack.finalize();
      await streamFinished;
    }
  } finally {
    req.off("aborted", onDisconnect);
    res.off("close", onDisconnect);
  }
}

/**
 * Streams DINO Catalogue dataset export directly to response as an uncompressed .tar stream.
 * For every annotated instance, crops the part from the source image as JPEG (quality 80),
 * packs them into crops/ folder, and writes catalogue.json with part descriptions, dimensions,
 * and relative crop paths without any train/val split.
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {import("./db.mjs").PostgresDatabase} db
 * @param {{ id: number, name: string, folder: string }} project
 * @param {string} resolvedFolder
 * @param {"all" | "approved"} [exportScope]
 * @param {string | null} [customFileName]
 */
async function streamDinoCatalogueExport(
  req,
  res,
  db,
  project,
  resolvedFolder,
  exportScope = "all",
  customFileName = null,
) {
  const { classes: baseClasses, items } = await prepareExportPlan(
    db,
    project,
    resolvedFolder,
    "full_tar",
    100,
    "dino",
    exportScope,
  );

  const dbClasses = await listClasses(db, project.id);
  const sourceClasses = dbClasses.length > 0 ? dbClasses : baseClasses;
  const partTypesMap = await getPartTypesMap(db, project.id);
  const hasMm = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));

  /** @type {Array<{
   *   id: number,
   *   ic: string,
   *   description: string,
   *   part_type: string | null,
   *   dimensions: Array<{ name: string, mm: number }>,
   *   length_rule: string | null,
   *   diameter_rule: string | null,
   *   rule_note: string | null,
   *   measurement_rules: { length_rule: string | null, diameter_rule: string | null, note: string | null },
   *   dim1_name: string | null,
   *   dim1_mm: number | null,
   *   dim2_name: string | null,
   *   dim2_mm: number | null,
   *   dim3_name: string | null,
   *   dim3_mm: number | null,
   *   crops: string[],
   * }>} */
  const catalogueClasses = sourceClasses.map((c) => {
    const dimensions = [];
    if (hasMm(c.dim1_mm)) {
      dimensions.push({ name: c.dim1_name || "dim1", mm: Number(c.dim1_mm) });
    }
    if (hasMm(c.dim2_mm)) {
      dimensions.push({ name: c.dim2_name || "dim2", mm: Number(c.dim2_mm) });
    }
    if (hasMm(c.dim3_mm)) {
      dimensions.push({ name: c.dim3_name || "dim3", mm: Number(c.dim3_mm) });
    }
    const ptKey = c.part_type ? String(c.part_type).trim().toLowerCase() : null;
    const ptDef = ptKey ? partTypesMap.get(ptKey) : null;
    const lengthRule = ptDef?.length_rule || null;
    const diameterRule = ptDef?.diameter_rule || null;
    const ruleNote = ptDef?.note || null;

    return {
      id: c.id,
      ic: c.ic,
      description: c.des || "",
      part_type: c.part_type || null,
      dimensions,
      length_rule: lengthRule,
      diameter_rule: diameterRule,
      rule_note: ruleNote,
      measurement_rules: {
        length_rule: lengthRule,
        diameter_rule: diameterRule,
        note: ruleNote,
      },
      dim1_name: c.dim1_name ?? null,
      dim1_mm: hasMm(c.dim1_mm) ? Number(c.dim1_mm) : null,
      dim2_name: c.dim2_name ?? null,
      dim2_mm: hasMm(c.dim2_mm) ? Number(c.dim2_mm) : null,
      dim3_name: c.dim3_name ?? null,
      dim3_mm: hasMm(c.dim3_mm) ? Number(c.dim3_mm) : null,
      crops: [],
    };
  });

  const classById = new Map();
  for (const c of catalogueClasses) {
    classById.set(c.id, c);
  }

  const safeName = project.name.replace(/[^a-zA-Z0-9_-]/g, "_") || "dino";
  const fileName = customFileName || `${safeName}_dino_catalogue.tar`;

  res.statusCode = 200;
  res.setHeader("Content-Type", "application/x-tar");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("Cache-Control", "no-store");

  let aborted = false;
  const pack = tar.pack();

  const onDisconnect = () => {
    if (!res.writableEnded) {
      aborted = true;
      pack.destroy();
    }
  };

  req.on("aborted", onDisconnect);
  res.on("close", onDisconnect);

  const streamFinished = new Promise((resolve, reject) => {
    res.on("finish", resolve);
    res.on("close", resolve);
    res.on("error", (err) => {
      if (aborted) resolve();
      else reject(err);
    });
    pack.on("error", (err) => {
      if (aborted) resolve();
      else reject(err);
    });
  });

  pack.pipe(res);

  try {
    await addTarDirectory(pack, "crops/");
    const createdDirs = new Set(["crops/"]);

    for (const item of items) {
      if (aborted) break;
      if (!item.txt_full_path || !fs.existsSync(item.txt_full_path)) continue;
      const boxes = readBoxes(item.txt_full_path);
      if (boxes.length === 0) continue;
      if (!fs.existsSync(item.source_image_path)) continue;

      let meta;
      try {
        meta = await sharp(item.source_image_path).rotate().metadata();
      } catch (err) {
        console.error(`[export:dino] Failed to read metadata for ${item.source_image_path}:`, err);
        continue;
      }

      const W = meta.width || 1;
      const H = meta.height || 1;
      const paddedId = String(item.id).padStart(6, "0");

      for (let boxIdx = 0; boxIdx < boxes.length; boxIdx++) {
        if (aborted) break;
        const box = boxes[boxIdx];
        let targetClass = classById.get(box.classId);
        if (!targetClass) {
          targetClass = catalogueClasses[box.classId];
        }
        if (!targetClass) {
          targetClass = {
            id: box.classId,
            ic: `class_${box.classId}`,
            description: "",
            part_type: null,
            dimensions: [],
            length_rule: null,
            diameter_rule: null,
            rule_note: null,
            measurement_rules: {
              length_rule: null,
              diameter_rule: null,
              note: null,
            },
            dim1_name: null,
            dim1_mm: null,
            dim2_name: null,
            dim2_mm: null,
            dim3_name: null,
            dim3_mm: null,
            crops: [],
          };
          catalogueClasses.push(targetClass);
          classById.set(targetClass.id, targetClass);
        }

        const safeIc = targetClass.ic.replace(/[^a-zA-Z0-9_-]/g, "_") || "unknown";
        const subDir = `crops/${safeIc}/`;
        if (!createdDirs.has(subDir)) {
          createdDirs.add(subDir);
          await addTarDirectory(pack, subDir);
        }

        const cropFileName = `${paddedId}_crop_${String(boxIdx + 1).padStart(3, "0")}.jpg`;
        const relCropPath = `${subDir}${cropFileName}`;

        const x_min = (box.x - box.w / 2) * W;
        const y_min = (box.y - box.h / 2) * H;
        const crop_w = box.w * W;
        const crop_h = box.h * H;

        const left = Math.max(0, Math.min(W - 1, Math.round(x_min)));
        const top = Math.max(0, Math.min(H - 1, Math.round(y_min)));
        const width = Math.max(1, Math.min(W - left, Math.round(crop_w)));
        const height = Math.max(1, Math.min(H - top, Math.round(crop_h)));

        try {
          const cropBuffer = await sharp(item.source_image_path)
            .rotate()
            .extract({ left, top, width, height })
            .resize(224, 224, {
              fit: "contain",
              background: { r: 114, g: 114, b: 114 },
            })
            .jpeg({ quality: 80 })
            .toBuffer();

          await addTarBuffer(pack, relCropPath, cropBuffer);
          targetClass.crops.push(relCropPath);
        } catch (err) {
          console.error(
            `[export:dino] Failed to crop box ${boxIdx} in ${item.source_image_path}:`,
            err,
          );
        }
      }
    }

    if (!aborted) {
      const activeClasses = catalogueClasses.filter((c) => c.crops.length > 0);
      const catalogueData = {
        project_name: project.name,
        exported_at: new Date().toISOString(),
        unit: "mm",
        total_classes: activeClasses.length,
        total_crops: activeClasses.reduce((acc, c) => acc + c.crops.length, 0),
        classes: activeClasses,
        catalogue: activeClasses,
      };
      await addTarBuffer(pack, "catalogue.json", `${JSON.stringify(catalogueData, null, 2)}\n`);
      pack.finalize();
      await streamFinished;
    }
  } finally {
    req.off("aborted", onDisconnect);
    res.off("close", onDisconnect);
  }
}

/**
 * Streams COCO dataset export directly to response.
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {import("./db.mjs").PostgresDatabase} db
 * @param {{ id: number, name: string, folder: string }} project
 * @param {string} resolvedFolder
 * @param {"labels_only" | "full_tar"} exportType
 * @param {number} trainSplitPct
 * @param {"all" | "approved"} [exportScope]
 * @param {"ic" | "general"} [classMode]
 * @param {string | null} [customFileName]
 */
async function streamCocoExport(
  req,
  res,
  db,
  project,
  resolvedFolder,
  exportType,
  trainSplitPct,
  exportScope = "all",
  classMode = "ic",
  customFileName = null,
) {
  const { classes, items, manifest, classMap, originalClassById } = await prepareExportPlan(
    db,
    project,
    resolvedFolder,
    exportType,
    trainSplitPct,
    "coco",
    exportScope,
    classMode,
  );
  const { trainJson, valJson, totalAnnotations } = buildCocoDatasets(
    project,
    classes,
    items,
    exportType,
    classMap,
    originalClassById,
  );
  const exportSummary = `Exported ${classes.length} part types (${totalAnnotations} annotations)`;
  console.log(`[export:coco] ${exportSummary}`);
  manifest.total_annotations = totalAnnotations;
  manifest.export_summary = exportSummary;
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  const safeName = project.name.replace(/[^a-zA-Z0-9_-]/g, "_") || "coco";
  const fileName =
    customFileName ||
    (exportType === "labels_only" ? `${safeName}_coco_annotations.tar` : `${safeName}_coco.tar`);

  res.statusCode = 200;
  res.setHeader("Content-Type", "application/x-tar");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("Cache-Control", "no-store");

  let aborted = false;
  /** @type {import("node:fs").ReadStream | null} */
  let activeReadStream = null;
  const pack = tar.pack();

  const onDisconnect = () => {
    if (!res.writableEnded) {
      aborted = true;
      if (activeReadStream) {
        activeReadStream.destroy();
        activeReadStream = null;
      }
      pack.destroy();
    }
  };

  req.on("aborted", onDisconnect);
  res.on("close", onDisconnect);

  const streamFinished = new Promise((resolve, reject) => {
    res.on("finish", resolve);
    res.on("close", resolve);
    res.on("error", (err) => {
      if (aborted) resolve();
      else reject(err);
    });
    pack.on("error", (err) => {
      if (aborted) resolve();
      else reject(err);
    });
  });

  pack.pipe(res);

  try {
    await addTarBuffer(pack, "export_manifest.json", manifestJson);
    await addTarDirectory(pack, "annotations/");
    await addTarBuffer(pack, "annotations/instances_train.json", trainJson);
    await addTarBuffer(pack, "annotations/instances_val.json", valJson);

    if (exportType === "full_tar") {
      await addTarDirectory(pack, "images/train/");
      await addTarDirectory(pack, "images/val/");

      for (const item of items) {
        if (aborted) break;
        await streamFileIntoTar(
          pack,
          item.export_image_relative,
          item.source_image_path,
          () => aborted,
          (s) => {
            activeReadStream = s;
          },
        );
      }
    }

    if (!aborted) {
      pack.finalize();
      await streamFinished;
    }
  } finally {
    req.off("aborted", onDisconnect);
    res.off("close", onDisconnect);
  }
}

/**
 * @param {string} file
 */
function readBoxes(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  /** @type {{ classId: number, x: number, y: number, w: number, h: number, points?: [number, number][] }[]} */
  const boxes = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 5) continue;
    const classId = Number(parts[0]);
    if (!Number.isInteger(classId) || classId < 0) continue;

    if (parts.length > 5 && (parts.length - 1) % 2 === 0) {
      // YOLO segmentation format: classId x1 y1 x2 y2 ... xn yn
      const coords = parts.slice(1).map(Number);
      if (!coords.every(Number.isFinite)) continue;
      /** @type {[number, number][]} */
      const points = [];
      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (let i = 0; i < coords.length; i += 2) {
        const px = Math.min(1, Math.max(0, coords[i]));
        const py = Math.min(1, Math.max(0, coords[i + 1]));
        points.push([px, py]);
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      const w = Math.max(0.001, maxX - minX);
      const h = Math.max(0.001, maxY - minY);
      const x = minX + w / 2;
      const y = minY + h / 2;
      boxes.push({ classId, x, y, w, h, points });
    } else {
      // Standard 5-value bounding box: classId x y w h
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      const w = Number(parts[3]);
      const h = Number(parts[4]);
      if (![classId, x, y, w, h].every(Number.isFinite)) continue;
      boxes.push({ classId, x, y, w, h });
    }
  }
  return boxes;
}

/**
 * @param {unknown} input
 */
function cleanBoxes(input) {
  if (!Array.isArray(input)) throw new HttpError(400, "boxes must be a list");
  if (input.length > MAX_IMAGES) throw new HttpError(400, "Too many boxes");
  return input.map((box, index) => {
    if (!box || typeof box !== "object") throw new HttpError(400, `Bad box ${index + 1}`);
    const classId = Number(box.classId);
    const x = Number(box.x);
    const y = Number(box.y);
    const w = Number(box.w);
    const h = Number(box.h);
    if (!Number.isInteger(classId) || classId < 0 || classId > 9999) {
      throw new HttpError(400, `Bad class on box ${index + 1}`);
    }
    if (![x, y, w, h].every(Number.isFinite)) throw new HttpError(400, `Bad box ${index + 1}`);
    if (w <= 0 || h <= 0 || w > 1 || h > 1 || x < 0 || y < 0 || x > 1 || y > 1) {
      throw new HttpError(400, `Bad box ${index + 1}`);
    }
    /** @type {[number, number][] | undefined} */
    let points;
    if (Array.isArray(box.points) && box.points.length >= 3) {
      points = box.points.map((pt) => {
        if (!Array.isArray(pt) || pt.length < 2) {
          throw new HttpError(400, `Bad polygon point in box ${index + 1}`);
        }
        const px = Number(pt[0]);
        const py = Number(pt[1]);
        if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || px > 1 || py < 0 || py > 1) {
          throw new HttpError(400, `Bad polygon coordinates in box ${index + 1}`);
        }
        return [px, py];
      });
    }
    return points ? { classId, x, y, w, h, points } : { classId, x, y, w, h };
  });
}

/**
 * Clamp a normalized coordinate value strictly within [0.0, 1.0].
 * @param {number | unknown} val
 * @returns {number}
 */
export function clamp(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1.0, Math.max(0.0, n));
}

/**
 * Transforms a bounding box into a 4-point polygon contour (Top-Left, Top-Right, Bottom-Right, Bottom-Left).
 * Strictly clamps all normalized coordinates within [0.0, 1.0].
 * Supports [cx, cy, w, h] (YOLO standard & LS-Marker internal),
 * explicit cx/cy, or top-left (x, y) with width and height.
 * @param {{ x: number, y: number, w: number, h: number, cx?: number, cy?: number, width?: number, height?: number, left?: number, top?: number, isTopLeft?: boolean, format?: string }} box
 * @returns {[[number, number], [number, number], [number, number], [number, number]]}
 */
export function boxTo4PointPolygon(box) {
  let x_min;
  let x_max;
  let y_min;
  let y_max;

  if (box.isTopLeft || box.format === "xywh" || (box.left !== undefined && box.top !== undefined)) {
    const x = box.left !== undefined ? Number(box.left) : Number(box.x);
    const y = box.top !== undefined ? Number(box.top) : Number(box.y);
    const w = box.width !== undefined ? Number(box.width) : Number(box.w);
    const h = box.height !== undefined ? Number(box.height) : Number(box.h);
    x_min = clamp(x);
    x_max = clamp(x + w);
    y_min = clamp(y);
    y_max = clamp(y + h);
  } else if (box.cx !== undefined && box.cy !== undefined) {
    const cx = Number(box.cx);
    const cy = Number(box.cy);
    const w = box.width !== undefined ? Number(box.width) : Number(box.w);
    const h = box.height !== undefined ? Number(box.height) : Number(box.h);
    x_min = clamp(cx - w / 2);
    x_max = clamp(cx + w / 2);
    y_min = clamp(cy - h / 2);
    y_max = clamp(cy + h / 2);
  } else {
    // Standard LS-Marker / YOLO internal representation: x and y are cx and cy
    const cx = Number(box.x);
    const cy = Number(box.y);
    const w = Number(box.w);
    const h = Number(box.h);
    x_min = clamp(cx - w / 2);
    x_max = clamp(cx + w / 2);
    y_min = clamp(cy - h / 2);
    y_max = clamp(cy + h / 2);
  }

  return [
    [x_min, y_min], // Top-Left
    [x_max, y_min], // Top-Right
    [x_max, y_max], // Bottom-Right
    [x_min, y_max], // Bottom-Left
  ];
}

/**
 * Format an annotation line for YOLO-seg compliance.
 * - Native polygons pass through untouched with their full vertex lists.
 * - Bounding boxes are converted to 4-point polygon contours (9 tokens: <class_index> <x1> <y1> <x2> <y2> <x3> <y3> <x4> <y4>).
 * Coordinates are clamped strictly within [0.0, 1.0] and formatted to 6 decimal places.
 * @param {{ classId: number, x: number, y: number, w: number, h: number, points?: [number, number][] }} box
 * @returns {string}
 */
export function formatYoloSegLine(box) {
  if (Array.isArray(box.points) && box.points.length >= 3) {
    // Preservation of Native Polygons: pass through untouched with full vertex list
    const coords = box.points.flatMap(([px, py]) => [clamp(px).toFixed(6), clamp(py).toFixed(6)]);
    return `${box.classId} ${coords.join(" ")}`;
  }
  const corners = boxTo4PointPolygon(box);
  const coords = corners.flatMap(([px, py]) => [clamp(px).toFixed(6), clamp(py).toFixed(6)]);
  return `${box.classId} ${coords.join(" ")}`;
}

/**
 * Format a box as either YOLO detection (5 numbers) or YOLO segmentation (>5 numbers).
 * @param {{ classId: number, x: number, y: number, w: number, h: number, points?: [number, number][] }} box
 */
export function formatBoxLine(box) {
  if (Array.isArray(box.points) && box.points.length >= 3) {
    const coords = box.points.flatMap(([px, py]) => [clamp(px).toFixed(6), clamp(py).toFixed(6)]);
    return `${box.classId} ${coords.join(" ")}`;
  }
  return `${box.classId} ${clamp(box.x).toFixed(6)} ${clamp(box.y).toFixed(6)} ${clamp(box.w).toFixed(6)} ${clamp(box.h).toFixed(6)}`;
}

/**
 * Pending classes.txt writes. Edits coalesce to the latest database rows so a
 * slow network share cannot stack one multi-minute write per click.
 * @type {Map<string, { chain: Promise<void>, pending: boolean, scheduled: boolean }>}
 */
const classFileWrites = new Map();

/**
 * Mirror classes.txt from the database without blocking the API event loop.
 * Synchronous writes on the training share stall the whole Node process while
 * an SMB lease breaks.
 * @param {any} db
 * @param {number} projectId
 * @param {string} folder
 */
async function writeClassesFile(db, projectId, folder) {
  try {
    const stat = await fs.promises.stat(folder);
    if (!stat.isDirectory()) return;
  } catch {
    return;
  }
  const rows = await db
    .prepare("SELECT id, ic FROM classes WHERE project_id = ? ORDER BY id")
    .all(projectId);
  const max = rows.reduce((acc, row) => Math.max(acc, row.id), -1);
  const byId = new Map(rows.map((row) => [row.id, row.ic]));
  const lines = [];
  for (let id = 0; id <= max; id += 1) lines.push(byId.get(id) ?? "");
  const next = lines.length ? `${lines.join("\n")}\n` : "";
  const file = path.join(folder, "classes.txt");
  try {
    const current = await fs.promises.readFile(file, "utf8");
    if (current === next) return;
  } catch {
    /* missing or unreadable; rewrite below */
  }
  const tmp = path.join(folder, `.classes.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.promises.writeFile(tmp, next);
    try {
      await fs.promises.rename(tmp, file);
    } catch {
      await fs.promises.writeFile(file, next);
      await fs.promises.unlink(tmp).catch(() => {});
    }
  } catch (err) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Queue a classes.txt mirror. Class routes must not await this: the share
 * write can take minutes, and the database row is already the source of truth.
 * @param {any} db
 * @param {number} projectId
 * @param {string} folder
 */
function scheduleClassesFileWrite(db, projectId, folder) {
  const key = String(projectId);
  let slot = classFileWrites.get(key);
  if (!slot) {
    slot = { chain: Promise.resolve(), pending: false, scheduled: false };
    classFileWrites.set(key, slot);
  }
  slot.pending = true;
  if (slot.scheduled) return;
  slot.scheduled = true;
  slot.chain = slot.chain
    .catch(() => {})
    .then(async () => {
      try {
        while (slot.pending) {
          slot.pending = false;
          await writeClassesFile(db, projectId, folder);
        }
      } catch (err) {
        console.error("[label-api] classes.txt", err);
      } finally {
        slot.scheduled = false;
        if (slot.pending) scheduleClassesFileWrite(db, projectId, folder);
      }
    });
}

/** Wait until queued classes.txt mirrors have finished. Used by verification scripts. */
export function flushClassesFileWrites() {
  return (async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const chains = [...classFileWrites.values()].map((slot) => slot.chain);
      await Promise.all(chains);
      const busy = [...classFileWrites.values()].some((slot) => slot.pending || slot.scheduled);
      if (!busy) return;
    }
  })();
}

/**
 * @param {any} db
 * @param {number} projectId
 */
export async function listClasses(db, projectId) {
  return await db
    .prepare(
      `SELECT id, ic, des, color, part_type,
              thread, length_mm, head_type, af_mm, height_mm,
              od_mm, id_mm, thickness_mm, width_mm, note, dimensions,
              dim1_name, dim1_mm, dim2_name, dim2_mm, dim3_name, dim3_mm
       FROM classes WHERE project_id = ? ORDER BY id`,
    )
    .all(projectId);
}

/** @type {Map<string | number, { at: number, map: Map<string, any> }>} */
const partTypesCache = new Map();

/**
 * Fetch all registered part type definitions for a specific project from database.
 * @param {any} db
 * @param {number | null} [projectId=null]
 * @param {boolean} [forceRefresh=false]
 * @returns {Promise<Map<string, { id: string, name: string, fields: string[], required_fields: string[], display_format: string | null, length_rule: string | null, diameter_rule: string | null, note: string | null, archived: boolean, project_id?: number }>>}
 */
export async function getPartTypesMap(db, projectId = null, forceRefresh = false) {
  const pId = projectId !== null && projectId !== undefined ? Number(projectId) : "all";
  const now = Date.now();
  const cached = partTypesCache.get(pId);
  if (!forceRefresh && cached && now - cached.at < 10000) {
    return cached.map;
  }
  const map = new Map();
  if (db) {
    try {
      const rows =
        pId !== "all" && Number.isInteger(pId) && pId > 0
          ? await db
              .prepare(
                "SELECT id, name, fields, required_fields, display_format, length_rule, diameter_rule, note, archived, project_id FROM part_types WHERE project_id = ? ORDER BY created_at ASC",
              )
              .all(pId)
          : await db
              .prepare(
                "SELECT id, name, fields, required_fields, display_format, length_rule, diameter_rule, note, archived, project_id FROM part_types ORDER BY created_at ASC",
              )
              .all();
      if (Array.isArray(rows) && rows.length > 0) {
        for (const r of rows) {
          const parseArr = (v) => {
            if (Array.isArray(v)) return v;
            try {
              return JSON.parse(v) || [];
            } catch {
              return [];
            }
          };
          map.set(r.id, {
            id: r.id,
            name: r.name,
            fields: parseArr(r.fields),
            required_fields: parseArr(r.required_fields),
            display_format: r.display_format || null,
            length_rule: r.length_rule || null,
            diameter_rule: r.diameter_rule || null,
            note: r.note || null,
            archived: Boolean(r.archived === 1 || r.archived === true || r.archived === "t"),
            project_id: r.project_id ? Number(r.project_id) : undefined,
          });
        }
      }
    } catch {
      /* fallback */
    }
  }
  partTypesCache.set(pId, { at: now, map });
  return map;
}

export function clearPartTypesCache(projectId = null) {
  if (projectId !== null && projectId !== undefined) {
    partTypesCache.delete(Number(projectId));
    partTypesCache.delete("all");
  } else {
    partTypesCache.clear();
  }
}

const VALID_PART_TYPES = new Set([
  "none",
  "bolt",
  "nut",
  "washer",
  "spacer",
  "crush_tube",
  "label",
  "sticker",
  "cable_tie",
  "spring",
  "other",
]);

function cleanOptionalDimName(val, maxLen = 60) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  if (s.length > maxLen) {
    throw new HttpError(400, `Dimension name is limited to ${maxLen} characters`);
  }
  return s;
}

function cleanOptionalText(val, maxLen = 60) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  if (s.length > maxLen) {
    throw new HttpError(400, `Value is limited to ${maxLen} characters`);
  }
  return s;
}

function cleanOptionalDimMm(val, label = "Dimension value") {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 100000) {
    throw new HttpError(400, `${label} must be a valid positive number (mm)`);
  }
  return Math.round(n * 1000) / 1000;
}

/**
 * Generate canonical display string for dimensions.
 * Canonical order:
 * - Bolt: thread x length, e.g. M6x30 (plus head_type and af_mm if present)
 * - Nut: thread, AF: af_mm (plus height if present)
 * - Washer / Spacer / Crush tube: od x id x thickness mm, e.g. 16 × 8.4 × 1.6 mm
 * - Label / Sticker: width x height, e.g. 130x37mm
 * - Cable tie: length x width, e.g. 200x4.8mm
 * - Spring / Other: OD: od_mm, L: length_mm OR width x height (plus note)
 * @param {Record<string, any>} cls
 * @param {{ display_format?: string | null } | null} [partTypeConfig=null]
 * @returns {string | null}
 */
export function formatCanonicalDimensions(cls, partTypeConfig = null) {
  if (!cls) return null;
  const pt = cls.part_type ? String(cls.part_type).trim().toLowerCase() : "none";
  if (!pt || pt === "none") return null;

  const hasNum = (v) =>
    v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0;
  const hasStr = (v) => typeof v === "string" && v.trim().length > 0;

  // 1. If partTypeConfig provides a display_format template, interpolate it
  if (partTypeConfig?.display_format) {
    const template = partTypeConfig.display_format.trim();
    if (template.includes("{")) {
      let formatted = template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
        const val = cls[key];
        if (val === null || val === undefined || val === "") return "";
        return String(val);
      });
      formatted = formatted
        .replace(/\(\s*\)/g, "")
        .replace(/,\s*,/g, ",")
        .replace(/,\s*\)/g, ")")
        .replace(/\s+/g, " ")
        .trim();
      if (formatted && /\d/.test(formatted)) {
        return formatted;
      }
    }
  }

  // 2. Standard canonical formatting by part type
  if (pt === "bolt") {
    if (hasStr(cls.thread) && hasNum(cls.length_mm)) {
      let s = `${cls.thread.trim()}x${cls.length_mm}`;
      if (hasStr(cls.head_type)) {
        s += ` ${cls.head_type.trim()}`;
      }
      if (hasNum(cls.af_mm)) {
        s += ` (AF: ${cls.af_mm}mm)`;
      }
      return s;
    }
  }

  if (pt === "nut") {
    if (hasStr(cls.thread) && hasNum(cls.af_mm)) {
      let s = `${cls.thread.trim()}, AF: ${cls.af_mm}mm`;
      if (hasNum(cls.height_mm)) {
        s += `, H: ${cls.height_mm}mm`;
      }
      return s;
    }
  }

  if (pt === "washer" || pt === "spacer" || pt === "crush_tube") {
    if (hasNum(cls.od_mm) && hasNum(cls.id_mm) && hasNum(cls.thickness_mm)) {
      return `${cls.od_mm} × ${cls.id_mm} × ${cls.thickness_mm} mm`;
    }
    if (hasNum(cls.od_mm) && hasNum(cls.thickness_mm)) {
      return `${cls.od_mm} × ${cls.thickness_mm} mm`;
    }
    if (hasNum(cls.od_mm) && hasNum(cls.id_mm)) {
      return `${cls.od_mm} × ${cls.id_mm} mm`;
    }
  }

  if (pt === "label" || pt === "sticker") {
    if (hasNum(cls.width_mm) && hasNum(cls.height_mm)) {
      return `${cls.width_mm}x${cls.height_mm}mm`;
    }
  }

  if (pt === "cable_tie") {
    if (hasNum(cls.length_mm) && hasNum(cls.width_mm)) {
      return `${cls.length_mm}x${cls.width_mm}mm`;
    }
  }

  // Generic fallback for custom types (e.g. Resin, Spring, Other)
  let s = "";
  if (hasNum(cls.od_mm) && hasNum(cls.length_mm)) {
    s = `OD: ${cls.od_mm}mm, L: ${cls.length_mm}mm`;
  } else if (hasNum(cls.width_mm) && hasNum(cls.height_mm)) {
    s = `${cls.width_mm}x${cls.height_mm}mm`;
  } else if (hasNum(cls.width_mm) && hasNum(cls.length_mm)) {
    s = `${cls.width_mm}x${cls.length_mm}mm`;
  } else if (hasNum(cls.od_mm) && hasNum(cls.thickness_mm)) {
    s = `OD: ${cls.od_mm}mm, Thk: ${cls.thickness_mm}mm`;
  } else if (hasStr(cls.thread) && hasNum(cls.length_mm)) {
    s = `${cls.thread.trim()}x${cls.length_mm}`;
  }
  if (hasStr(cls.note)) {
    s = s ? `${s} (${cls.note.trim()})` : cls.note.trim();
  }
  if (s) return s;

  // Fallback to existing dimensions display string if set (e.g. preserved ambiguous row)
  if (hasStr(cls.dimensions)) return cls.dimensions.trim();

  return null;
}

/**
 * @param {Record<string, unknown>} body
 * @param {{ fields?: string[], required_fields?: string[], display_format?: string | null, archived?: boolean } | null} [partTypeConfig=null]
 */
export function cleanClassDimensions(body, partTypeConfig = null) {
  let rawType =
    body.part_type === undefined || body.part_type === null
      ? "none"
      : String(body.part_type).trim().toLowerCase() || "none";
  if (rawType === "spacer" || rawType === "crush_tube") rawType = "washer";
  if (rawType === "sticker") rawType = "label";

  if (!VALID_PART_TYPES.has(rawType) && !partTypeConfig) {
    throw new HttpError(400, "Invalid part_type");
  }
  if (rawType === "none") {
    return {
      part_type: null,
      thread: null,
      length_mm: null,
      head_type: null,
      af_mm: null,
      height_mm: null,
      od_mm: null,
      id_mm: null,
      thickness_mm: null,
      width_mm: null,
      note: null,
      dimensions: null,
      dim1_name: null,
      dim1_mm: null,
      dim2_name: null,
      dim2_mm: null,
      dim3_name: null,
      dim3_mm: null,
    };
  }

  // Clean structured fields
  const thread = cleanOptionalText(body.thread, 30);
  const length_mm = cleanOptionalDimMm(body.length_mm, "Length");
  const head_type = cleanOptionalText(body.head_type, 40);
  const af_mm = cleanOptionalDimMm(body.af_mm, "Across flats");
  const height_mm = cleanOptionalDimMm(body.height_mm, "Height");
  const od_mm = cleanOptionalDimMm(body.od_mm, "Outer diameter");
  const id_mm = cleanOptionalDimMm(body.id_mm, "Inner diameter");
  const thickness_mm = cleanOptionalDimMm(body.thickness_mm, "Thickness");
  const width_mm = cleanOptionalDimMm(body.width_mm, "Width");
  const note = cleanOptionalText(body.note, 120);

  let finalThread = thread;
  let finalLengthMm = length_mm;
  let finalHeadType = head_type;
  let finalAfMm = af_mm;
  let finalHeightMm = height_mm;
  let finalOdMm = od_mm;
  let finalIdMm = id_mm;
  let finalThicknessMm = thickness_mm;
  let finalWidthMm = width_mm;

  // Legacy field support & backwards mapping:
  if (rawType === "bolt") {
    if (
      finalLengthMm === null &&
      body.dim1_mm !== undefined &&
      body.dim1_mm !== null &&
      body.dim1_mm !== ""
    ) {
      finalLengthMm = cleanOptionalDimMm(body.dim1_mm, "Length under head");
    }
    if (
      finalThread === null &&
      body.dim2_mm !== undefined &&
      body.dim2_mm !== null &&
      body.dim2_mm !== ""
    ) {
      const d = cleanOptionalDimMm(body.dim2_mm, "Thread diameter");
      if (d !== null) finalThread = `M${d}`;
    }
    if (finalHeadType === null && (finalThread !== null || finalLengthMm !== null)) {
      finalHeadType = "Hex";
    }
  } else if (rawType === "nut") {
    if (
      finalAfMm === null &&
      body.dim1_mm !== undefined &&
      body.dim1_mm !== null &&
      body.dim1_mm !== ""
    ) {
      finalAfMm = cleanOptionalDimMm(body.dim1_mm, "Across flats");
    }
    if (
      finalHeightMm === null &&
      body.dim2_mm !== undefined &&
      body.dim2_mm !== null &&
      body.dim2_mm !== ""
    ) {
      finalHeightMm = cleanOptionalDimMm(body.dim2_mm, "Height");
    }
  } else if (rawType === "washer") {
    if (
      finalOdMm === null &&
      body.dim1_mm !== undefined &&
      body.dim1_mm !== null &&
      body.dim1_mm !== ""
    ) {
      finalOdMm = cleanOptionalDimMm(body.dim1_mm, "Outer diameter");
    }
    if (
      finalIdMm === null &&
      body.dim2_mm !== undefined &&
      body.dim2_mm !== null &&
      body.dim2_mm !== ""
    ) {
      finalIdMm = cleanOptionalDimMm(body.dim2_mm, "Inner diameter");
    }
    if (
      finalThicknessMm === null &&
      body.dim3_mm !== undefined &&
      body.dim3_mm !== null &&
      body.dim3_mm !== ""
    ) {
      finalThicknessMm = cleanOptionalDimMm(body.dim3_mm, "Thickness");
    }
  } else if (rawType === "label") {
    if (
      finalWidthMm === null &&
      body.dim1_mm !== undefined &&
      body.dim1_mm !== null &&
      body.dim1_mm !== ""
    ) {
      finalWidthMm = cleanOptionalDimMm(body.dim1_mm, "Width");
    }
    if (
      finalHeightMm === null &&
      body.dim2_mm !== undefined &&
      body.dim2_mm !== null &&
      body.dim2_mm !== ""
    ) {
      finalHeightMm = cleanOptionalDimMm(body.dim2_mm, "Height");
    }
  } else if (rawType === "cable_tie") {
    if (
      finalLengthMm === null &&
      body.dim1_mm !== undefined &&
      body.dim1_mm !== null &&
      body.dim1_mm !== ""
    ) {
      finalLengthMm = cleanOptionalDimMm(body.dim1_mm, "Length");
    }
    if (
      finalWidthMm === null &&
      body.dim2_mm !== undefined &&
      body.dim2_mm !== null &&
      body.dim2_mm !== ""
    ) {
      finalWidthMm = cleanOptionalDimMm(body.dim2_mm, "Width");
    }
  } else if (rawType === "spring") {
    if (
      finalHeightMm === null &&
      finalLengthMm === null &&
      body.dim1_mm !== undefined &&
      body.dim1_mm !== null &&
      body.dim1_mm !== ""
    ) {
      finalHeightMm = cleanOptionalDimMm(body.dim1_mm, "Height");
    }
    if (
      finalOdMm === null &&
      finalWidthMm === null &&
      body.dim2_mm !== undefined &&
      body.dim2_mm !== null &&
      body.dim2_mm !== ""
    ) {
      finalOdMm = cleanOptionalDimMm(body.dim2_mm, "Diameter");
    }
  }

  let finalNote = note;
  if (partTypeConfig && Array.isArray(partTypeConfig.fields)) {
    const allowed = new Set(partTypeConfig.fields);
    if (!allowed.has("thread")) finalThread = null;
    if (!allowed.has("length_mm")) finalLengthMm = null;
    if (!allowed.has("head_type")) finalHeadType = null;
    if (!allowed.has("af_mm")) finalAfMm = null;
    if (!allowed.has("height_mm")) finalHeightMm = null;
    if (!allowed.has("od_mm")) finalOdMm = null;
    if (!allowed.has("id_mm")) finalIdMm = null;
    if (!allowed.has("thickness_mm")) finalThicknessMm = null;
    if (!allowed.has("width_mm")) finalWidthMm = null;
    if (!allowed.has("note")) finalNote = null;
  }

  // Populate canonical dimensions string
  const canonicalDims = formatCanonicalDimensions(
    {
      part_type: rawType,
      thread: finalThread,
      length_mm: finalLengthMm,
      head_type: finalHeadType,
      af_mm: finalAfMm,
      height_mm: finalHeightMm,
      od_mm: finalOdMm,
      id_mm: finalIdMm,
      thickness_mm: finalThicknessMm,
      width_mm: finalWidthMm,
      note: finalNote,
      dimensions: cleanOptionalText(body.dimensions, 200),
    },
    partTypeConfig,
  );

  // Keep legacy dim1_name, dim1_mm, etc. in sync for DINO export and existing verification tests
  let dim1_name = null;
  let dim1_mm = null;
  let dim2_name = null;
  let dim2_mm = null;
  let dim3_name = null;
  let dim3_mm = null;

  if (rawType === "bolt") {
    dim1_name = "Length under head";
    dim1_mm = finalLengthMm;
    dim2_name = "Thread diameter";
    dim2_mm = finalThread ? parseFloat(finalThread.replace(/^M/i, "")) || null : null;
  } else if (rawType === "nut") {
    dim1_name = "Across flats (A/F)";
    dim1_mm = finalAfMm;
    dim2_name = "Height";
    dim2_mm = finalHeightMm;
  } else if (rawType === "washer") {
    dim1_name = "Outer diameter";
    dim1_mm = finalOdMm;
    dim2_name = "Inner diameter";
    dim2_mm = finalIdMm;
    dim3_name = "Thickness";
    dim3_mm = finalThicknessMm;
  } else if (rawType === "label") {
    dim1_name = "Width";
    dim1_mm = finalWidthMm;
    dim2_name = "Height";
    dim2_mm = finalHeightMm;
  } else if (rawType === "cable_tie") {
    dim1_name = "Length";
    dim1_mm = finalLengthMm;
    dim2_name = "Width";
    dim2_mm = finalWidthMm;
  } else if (rawType === "spring") {
    dim1_name = "Height";
    dim1_mm = finalLengthMm ?? finalHeightMm;
    dim2_name = "Diameter";
    dim2_mm = finalOdMm ?? finalWidthMm;
  } else if (rawType === "other") {
    if (finalWidthMm !== null && finalHeightMm !== null) {
      dim1_name = "Width";
      dim1_mm = finalWidthMm;
      dim2_name = "Height";
      dim2_mm = finalHeightMm;
    } else if (finalOdMm !== null && finalLengthMm !== null) {
      dim1_name = "OD";
      dim1_mm = finalOdMm;
      dim2_name = "Length";
      dim2_mm = finalLengthMm;
    } else {
      dim1_name = cleanOptionalDimName(body.dim1_name);
      dim1_mm = cleanOptionalDimMm(body.dim1_mm, dim1_name || "Dimension 1");
      dim2_name = cleanOptionalDimName(body.dim2_name);
      dim2_mm = cleanOptionalDimMm(body.dim2_mm, dim2_name || "Dimension 2");
      dim3_name = cleanOptionalDimName(body.dim3_name);
      dim3_mm = cleanOptionalDimMm(body.dim3_mm, dim3_name || "Dimension 3");
    }
  }

  return {
    part_type: rawType,
    thread: finalThread,
    length_mm: finalLengthMm,
    head_type: finalHeadType,
    af_mm: finalAfMm,
    height_mm: finalHeightMm,
    od_mm: finalOdMm,
    id_mm: finalIdMm,
    thickness_mm: finalThicknessMm,
    width_mm: finalWidthMm,
    note: finalNote,
    dimensions: canonicalDims,
    dim1_name,
    dim1_mm,
    dim2_name,
    dim2_mm,
    dim3_name,
    dim3_mm,
  };
}

/**
 * @param {{
 *   part_type?: string | null,
 *   thread?: string | null,
 *   length_mm?: number | null,
 *   head_type?: string | null,
 *   af_mm?: number | null,
 *   height_mm?: number | null,
 *   od_mm?: number | null,
 *   id_mm?: number | null,
 *   thickness_mm?: number | null,
 *   width_mm?: number | null,
 *   note?: string | null,
 *   dimensions?: string | null,
 *   dim1_name?: string | null,
 *   dim1_mm?: number | null,
 *   dim2_name?: string | null,
 *   dim2_mm?: number | null,
 *   dim3_name?: string | null,
 *   dim3_mm?: number | null,
 * }} cls
 * @param {{ required_fields?: string[], fields?: string[] } | null} [partTypeConfig=null]
 * @returns {"complete" | "missing" | "none"}
 */
export function computeClassDimensionsStatus(cls, partTypeConfig = null) {
  const pt = cls?.part_type ? String(cls.part_type).trim().toLowerCase() : "none";
  if (!pt || pt === "none") return "none";

  const hasNum = (v) =>
    v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0;
  const hasStr = (v) => typeof v === "string" && v.trim().length > 0;

  // 1. If partTypeConfig specifies required_fields
  if (partTypeConfig && Array.isArray(partTypeConfig.required_fields)) {
    if (partTypeConfig.required_fields.length > 0) {
      for (const field of partTypeConfig.required_fields) {
        const val = cls[field];
        if (field.endsWith("_mm")) {
          if (!hasNum(val)) return "missing";
        } else {
          if (!hasStr(val)) return "missing";
        }
      }
      return "complete";
    }
    const fields = partTypeConfig.fields || [];
    const anyFilled = fields.some((f) => (f.endsWith("_mm") ? hasNum(cls[f]) : hasStr(cls[f])));
    return anyFilled ? "complete" : "none";
  }

  // 2. Standard built-in fallbacks

  if (pt === "bolt") {
    if (hasStr(cls.thread) && hasNum(cls.length_mm) && hasStr(cls.head_type)) return "complete";
    if (hasNum(cls.dim1_mm) && hasNum(cls.dim2_mm)) return "complete";
    return "missing";
  }
  if (pt === "nut") {
    if (hasStr(cls.thread) && hasNum(cls.af_mm)) return "complete";
    if (hasNum(cls.dim1_mm) && hasNum(cls.dim2_mm)) return "complete";
    return "missing";
  }
  if (pt === "washer") {
    if (hasNum(cls.od_mm) && hasNum(cls.id_mm) && hasNum(cls.thickness_mm)) return "complete";
    if (hasNum(cls.dim1_mm) && hasNum(cls.dim2_mm) && hasNum(cls.dim3_mm)) return "complete";
    return "missing";
  }
  if (pt === "label") {
    if (hasNum(cls.width_mm) && hasNum(cls.height_mm)) return "complete";
    if (hasNum(cls.dim1_mm) && hasNum(cls.dim2_mm)) return "complete";
    return "missing";
  }
  if (pt === "cable_tie") {
    if (hasNum(cls.length_mm) && hasNum(cls.width_mm)) return "complete";
    if (hasNum(cls.dim1_mm) && hasNum(cls.dim2_mm)) return "complete";
    return "missing";
  }
  if (pt === "spring") {
    if (hasNum(cls.od_mm) && hasNum(cls.length_mm)) return "complete";
    if (hasNum(cls.width_mm) && hasNum(cls.height_mm)) return "complete";
    if (hasNum(cls.dim1_mm) && hasNum(cls.dim2_mm)) return "complete";
    return "missing";
  }
  if (pt === "other") {
    if (hasNum(cls.od_mm) && hasNum(cls.length_mm)) return "complete";
    if (hasNum(cls.width_mm) && hasNum(cls.height_mm)) return "complete";
    const pairs = [
      [hasStr(cls.dim1_name), hasNum(cls.dim1_mm)],
      [hasStr(cls.dim2_name), hasNum(cls.dim2_mm)],
      [hasStr(cls.dim3_name), hasNum(cls.dim3_mm)],
    ];
    const anyFilled = pairs.some(([n, m]) => n && m);
    const anyPartial = pairs.some(([n, m]) => (n && !m) || (!n && m));
    return anyFilled && !anyPartial ? "complete" : "missing";
  }
  return "none";
}

/**
 * @param {string} root
 * @param {{ id: number, name: string, folder: string }} project
 * @param {any} [db]
 */
async function publicProject(root, project, db) {
  const resolvedFolder = path.resolve(root, project.folder);
  const error = folderError(resolvedFolder);
  let totalPhotos = 0;
  let completePhotos = 0;
  let approvedPhotos = 0;
  if (!error) {
    try {
      const images = listImages(resolvedFolder);
      totalPhotos = images.length;
      let claimsMap = null;
      let dbImagesMap = null;
      if (db) {
        claimsMap = new Map(
          (
            await db
              .prepare("SELECT rel_path, status FROM image_claims WHERE project_id = ?")
              .all(project.id)
          ).map((r) => [normalizePath(r.rel_path), r.status]),
        );
        dbImagesMap = new Map(
          (
            await db
              .prepare("SELECT file_path, status FROM images WHERE project_id = ?")
              .all(project.id)
          ).map((r) => [normalizePath(r.file_path), r.status]),
        );
      }
      for (const name of images) {
        const full = resolveInside(resolvedFolder, name);
        const hasTxt = fs.existsSync(labelFileFor(full));
        const normName = normalizePath(name);
        const status = claimsMap?.get(normName) ?? claimsMap?.get(name);
        const dbStatus = dbImagesMap?.get(normName) ?? dbImagesMap?.get(name);
        const isIncomplete = dbStatus === "incomplete" || status === "incomplete";
        if (dbStatus === "approved" && !isIncomplete) {
          approvedPhotos++;
          completePhotos++;
        } else if (!isIncomplete && (status === "complete" || dbStatus === "completed" || hasTxt)) {
          completePhotos++;
        }
      }
    } catch {
      /* ignore file reading errors */
    }
  }
  return {
    id: project.id,
    name: project.name,
    folder: project.folder,
    resolvedFolder,
    folderOk: !error,
    folderError: error,
    totalPhotos,
    completePhotos,
    approvedPhotos,
  };
}

/**
 * @param {string} root
 * @param {{ id: number, name: string, folder: string }} project
 * @param {any} db
 */
export async function computeProjectHealth(root, project, db) {
  const resolvedFolder = path.resolve(root, project.folder);
  const error = folderError(resolvedFolder);
  if (error) throw new HttpError(400, error);

  try {
    await syncProjectImages(db, root, project);
  } catch {
    /* ignore sync error */
  }

  /** @type {{ id: number, ic: string, des?: string, color?: string }[]} */
  let classes = await listClasses(db, project.id);
  if (classes.length === 0) {
    const classesFile = path.join(resolvedFolder, "classes.txt");
    if (fs.existsSync(classesFile)) {
      try {
        const lines = fs.readFileSync(classesFile, "utf8").split(/\r?\n/);
        classes = lines
          .map((line, idx) => ({ id: idx, ic: line.trim(), des: "", color: "#0e7490" }))
          .filter((row) => Boolean(row.ic));
      } catch {
        /* ignore classes.txt fallback error */
      }
    }
  }

  const claimsMap = new Map(
    (
      await db
        .prepare("SELECT rel_path, status FROM image_claims WHERE project_id = ?")
        .all(project.id)
    ).map((r) => [r.rel_path, r.status]),
  );

  const imagesMap = new Map(
    (
      await db.prepare("SELECT file_path, status FROM images WHERE project_id = ?").all(project.id)
    ).map((r) => [r.file_path, r.status]),
  );

  const allRelImages = listImages(resolvedFolder, Infinity);
  const totalImages = allRelImages.length;
  let completedImages = 0;
  let cleanImages = 0;
  let totalBoxes = 0;
  const classBoxCounts = new Map();

  for (const c of classes) {
    classBoxCounts.set(c.id, 0);
  }

  for (const relName of allRelImages) {
    const imageFull = resolveInside(resolvedFolder, relName);
    if (!fs.existsSync(imageFull)) continue;
    const txtFull = labelFileFor(imageFull);
    const hasTxt = fs.existsSync(txtFull);
    const normRel = normalizePath(relName);
    const claimStatus = claimsMap.get(normRel) ?? claimsMap.get(relName);
    const dbStatus = imagesMap.get(normRel) ?? imagesMap.get(relName);
    const isIncomplete = dbStatus === "incomplete" || claimStatus === "incomplete";
    const isApproved = (dbStatus === "approved" || claimStatus === "approved") && !isIncomplete;
    const isCompleted =
      isApproved ||
      (!isIncomplete && (dbStatus === "completed" || claimStatus === "complete" || hasTxt));

    if (isCompleted) {
      completedImages++;
      const boxes = hasTxt ? readBoxes(txtFull) : [];
      if (boxes.length === 0) {
        cleanImages++;
      } else {
        totalBoxes += boxes.length;
        for (const box of boxes) {
          const currentCount = classBoxCounts.get(box.classId) || 0;
          classBoxCounts.set(box.classId, currentCount + 1);
        }
      }
    }
  }

  const unlabeledImages = Math.max(0, totalImages - completedImages);
  const seenClassIds = new Set();
  const classesStats = [];
  let missingDimensionsCount = 0;

  for (const c of classes) {
    seenClassIds.add(c.id);
    const count = classBoxCounts.get(c.id) || 0;
    const percentage = totalBoxes > 0 ? Number(((count / totalBoxes) * 100).toFixed(1)) : 0.0;
    let status = "missing";
    if (count >= 15) {
      status = "healthy";
    } else if (count > 0) {
      status = "low";
    }
    const dimensionsStatus = computeClassDimensionsStatus(c);
    if (dimensionsStatus === "missing") {
      missingDimensionsCount++;
    }
    classesStats.push({
      id: c.id,
      name: c.ic,
      description: c.des || "",
      color: c.color || "#0e7490",
      count,
      percentage,
      status,
      dimensionsStatus,
      part_type: c.part_type ?? null,
      dim1_name: c.dim1_name ?? null,
      dim1_mm: c.dim1_mm ?? null,
      dim2_name: c.dim2_name ?? null,
      dim2_mm: c.dim2_mm ?? null,
      dim3_name: c.dim3_name ?? null,
      dim3_mm: c.dim3_mm ?? null,
    });
  }

  for (const [classId, count] of classBoxCounts.entries()) {
    if (!seenClassIds.has(classId)) {
      const percentage = totalBoxes > 0 ? Number(((count / totalBoxes) * 100).toFixed(1)) : 0.0;
      let status = "missing";
      if (count >= 15) {
        status = "healthy";
      } else if (count > 0) {
        status = "low";
      }
      classesStats.push({
        id: classId,
        name: `Class #${classId}`,
        description: "Unregistered class ID",
        color: "#6b7280",
        count,
        percentage,
        status,
        dimensionsStatus: "none",
      });
    }
  }

  let duplicates = null;
  try {
    duplicates = await detectProjectDuplicates(root, project, db);
  } catch (err) {
    console.error("[health] Duplicate detection failed:", err);
  }

  return {
    projectName: project.name,
    projectId: project.id,
    summary: {
      totalImages,
      completedImages,
      unlabeledImages,
      cleanImages,
      totalBoxes,
      missingDimensionsCount,
    },
    classes: classesStats,
    duplicates,
  };
}

/**
 * @param {any} db
 */
export async function getBackupStatus(db) {
  const row = await db
    .prepare(`
      SELECT COUNT(*) AS "activeCount", STRING_AGG(DISTINCT locked_by, ',') AS "activeUsers"
      FROM images
      WHERE locked_by IS NOT NULL 
        AND locked_at > (CURRENT_TIMESTAMP - INTERVAL '15 minutes')
    `)
    .get();

  const rawUsers = row?.activeUsers || row?.activeusers;
  const activeUsers = rawUsers
    ? rawUsers
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean)
    : [];
  const activeCount = Number(row?.activeCount || row?.activecount || 0);

  return {
    activeCount,
    activeUsers,
  };
}

/**
 * @param {any} db
 * @param {string} destPath
 */
export async function createDatabaseBackup(db, destPath) {
  await db.backup(destPath);
  return destPath;
}

/**
 * @param {any} db
 * @param {string} key
 * @param {string | null} defaultValue
 */
export async function getSystemSetting(db, key, defaultValue = null) {
  try {
    const row = await db.prepare("SELECT value FROM system_settings WHERE key = ?").get(key);
    return row ? row.value : defaultValue;
  } catch {
    return defaultValue;
  }
}

/**
 * @param {any} db
 * @param {string} key
 * @param {string} value
 */
export async function setSystemSetting(db, key, value) {
  try {
    await db
      .prepare(`
      INSERT INTO system_settings (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `)
      .run(key, String(value));
  } catch (err) {
    console.error("[label-api] setSystemSetting", err);
  }
}

/**
 * @param {any} db
 */
export async function isMaintenanceMode(db) {
  return (await getSystemSetting(db, "maintenance_mode", "0")) === "1";
}

/**
 * @param {any} db
 * @param {string} root
 * @param {number} imageId
 */
export async function deleteProjectImage(db, root, imageId) {
  const imageRow = await db.prepare("SELECT * FROM images WHERE id = ?").get(imageId);
  if (!imageRow) throw new HttpError(404, "Image not found");

  const project = await db.prepare("SELECT * FROM projects WHERE id = ?").get(imageRow.project_id);
  if (!project) throw new HttpError(404, "Project not found");

  const projectFolder = path.resolve(root, project.folder);
  const imagePath = resolveInside(projectFolder, imageRow.file_path);
  const labelPath = labelFileFor(imagePath);

  if (fs.existsSync(imagePath)) {
    try {
      fs.unlinkSync(imagePath);
    } catch (err) {
      console.error("[delete-image] Failed to unlink image file:", err);
    }
  }
  if (fs.existsSync(labelPath)) {
    try {
      fs.unlinkSync(labelPath);
    } catch (err) {
      console.error("[delete-image] Failed to unlink label file:", err);
    }
  }

  const tx = db.transaction(async () => {
    await db
      .prepare("DELETE FROM image_claims WHERE project_id = ? AND rel_path = ?")
      .run(imageRow.project_id, imageRow.file_path);
    await db.prepare("DELETE FROM images WHERE id = ?").run(imageRow.id);
  });
  await tx();

  return { success: true, deletedId: imageRow.id };
}

/**
 * @param {any} db
 * @param {import("http").IncomingMessage} req
 */
async function currentProject(db, req) {
  const id = Number(readCookies(req).partlab_project);
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(id);
  return row && typeof row.name === "string" ? row : null;
}

/**
 * @param {any} db
 * @param {import("http").IncomingMessage} req
 */
async function requireProject(db, req) {
  const project = await currentProject(db, req);
  if (project) return project;
  const all = await db.prepare("SELECT id, name, folder FROM projects").all();
  if (all.length === 1) return all[0];
  throw new HttpError(409, "Open a project");
}

/**
 * @param {unknown} value
 * @param {string} fallback
 */
function storedJson(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/**
 * @param {unknown} value
 */
function storedBool(value) {
  return value === true || value === 1 || value === "1" || value === "t" || value === "true";
}

/**
 * @param {unknown} value
 */
function storedTime(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value;
  return new Date().toISOString();
}

/**
 * Copy classes and project-scoped part types onto a new project folder.
 * Does not copy images, labels, claims, or files, and does not create the folder.
 * Class `id` is the permanent kit index, so the copy keeps the source index.
 * The new row is identified by the new project_id.
 * @param {any} db
 * @param {string} root
 * @param {number} sourceId
 * @param {unknown} name
 * @param {unknown} folder
 */
export async function duplicateProject(db, root, sourceId, name, folder) {
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    throw new HttpError(400, "Bad project id");
  }
  const cleanName = cleanText(name, "Project name", 60);
  const cleanFolder = normalizePath(cleanText(folder, "Base path", 1000));
  if (!cleanFolder || cleanFolder === "." || cleanFolder === "./") {
    throw new HttpError(400, "Base path is required");
  }

  const tx = db.transaction(async () => {
    const source = await db
      .prepare("SELECT id, name, folder FROM projects WHERE id = ?")
      .get(sourceId);
    if (!source) throw new HttpError(404, "Project not found");

    const existing = await db.prepare("SELECT id, folder FROM projects").all();
    for (const row of existing) {
      if (sameProjectFolder(root, row.folder, cleanFolder)) {
        throw new HttpError(409, "That folder is already a project");
      }
    }

    const partTypes = await db
      .prepare(
        `SELECT id, name, fields, required_fields, display_format, length_rule, diameter_rule, note, archived, created_at
         FROM part_types WHERE project_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(sourceId);
    const classes = await db
      .prepare(
        `SELECT id, ic, des, color, part_type,
                thread, length_mm, head_type, af_mm, height_mm,
                od_mm, id_mm, thickness_mm, width_mm, note, dimensions,
                dim1_name, dim1_mm, dim2_name, dim2_mm, dim3_name, dim3_mm
         FROM classes WHERE project_id = ? ORDER BY id ASC`,
      )
      .all(sourceId);

    const info = await db
      .prepare("INSERT INTO projects (name, folder, created_at) VALUES (?, ?, ?)")
      .run(cleanName, cleanFolder, new Date().toISOString());
    const newId = Number(info.lastInsertRowid);
    if (!Number.isInteger(newId) || newId <= 0) {
      throw new HttpError(500, "Could not create project");
    }

    const insertPartType = db.prepare(
      `INSERT INTO part_types (
         project_id, id, name, fields, required_fields, display_format,
         length_rule, diameter_rule, note, archived, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const partType of partTypes) {
      await insertPartType.run(
        newId,
        partType.id,
        partType.name,
        storedJson(partType.fields, "[]"),
        storedJson(partType.required_fields, "[]"),
        partType.display_format ?? null,
        partType.length_rule ?? null,
        partType.diameter_rule ?? null,
        partType.note ?? null,
        storedBool(partType.archived),
        storedTime(partType.created_at),
      );
    }

    const insertClass = db.prepare(
      `INSERT INTO classes (
         project_id, id, ic, des, color,
         part_type, thread, length_mm, head_type, af_mm, height_mm,
         od_mm, id_mm, thickness_mm, width_mm, note, dimensions,
         dim1_name, dim1_mm, dim2_name, dim2_mm, dim3_name, dim3_mm
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of classes) {
      await insertClass.run(
        newId,
        row.id,
        row.ic,
        row.des,
        row.color ?? null,
        row.part_type ?? null,
        row.thread ?? null,
        row.length_mm ?? null,
        row.head_type ?? null,
        row.af_mm ?? null,
        row.height_mm ?? null,
        row.od_mm ?? null,
        row.id_mm ?? null,
        row.thickness_mm ?? null,
        row.width_mm ?? null,
        row.note ?? null,
        row.dimensions ?? null,
        row.dim1_name ?? null,
        row.dim1_mm ?? null,
        row.dim2_name ?? null,
        row.dim2_mm ?? null,
        row.dim3_name ?? null,
        row.dim3_mm ?? null,
      );
    }

    return await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(newId);
  });

  return await tx();
}

/**
 * Rename a project. The image folder path is left unchanged.
 * @param {any} db
 * @param {number} id
 * @param {unknown} name
 */
export async function renameProject(db, id, name) {
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Bad project id");
  const cleanName = cleanText(name, "Project name", 60);
  const existing = await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(id);
  if (!existing) throw new HttpError(404, "Project not found");
  if (existing.name !== cleanName) {
    await db.prepare("UPDATE projects SET name = ? WHERE id = ?").run(cleanName, id);
  }
  return await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(id);
}

/**
 * @param {any} db
 * @param {string} root
 * @param {string} name
 * @param {string} folder
 */
async function createProject(db, root, name, folder) {
  const resolved = path.resolve(root, folder);
  const error = folderError(resolved);
  if (error) throw new HttpError(400, `${error}: ${resolved}`);
  const all = await db.prepare("SELECT id, folder FROM projects").all();
  const taken = all.some((row) => path.resolve(root, row.folder) === resolved);
  if (taken) throw new HttpError(409, "That folder is already a project");
  const info = await db
    .prepare("INSERT INTO projects (name, folder, created_at) VALUES (?, ?, ?)")
    .run(name, folder, new Date().toISOString());
  rememberProjectFolder(resolved);
  const row = await db
    .prepare("SELECT id, name, folder FROM projects WHERE id = ?")
    .get(Number(info.lastInsertRowid));
  return row;
}

/**
 * Safely parse SQLite or ISO UTC date-time string to milliseconds.
 * SQLite's CURRENT_TIMESTAMP is UTC without timezone ("YYYY-MM-DD HH:MM:SS").
 * Standard new Date() in Node treats space-separated dates without timezone as local time,
 * causing massive drift in non-UTC timezones.
 * @param {string | null | undefined} dateStr
 * @returns {number}
 */
export function parseUtcTime(dateStr) {
  if (!dateStr) return 0;
  if (dateStr instanceof Date) return dateStr.getTime();
  const str = String(dateStr).trim();
  if (!str) return 0;
  if (str.endsWith("Z") || /[+-]\d{2}(:\d{2})?$/.test(str)) {
    return new Date(str).getTime();
  }
  const iso = str.includes("T") ? `${str}Z` : `${str.replace(" ", "T")}Z`;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? new Date(str).getTime() : t;
}

/**
 * @param {string} root
 * @param {{ id: number, name: string, folder: string }} project
 */
export async function catalogue(root, project) {
  const db = await getDb(root);
  const resolvedFolder = path.resolve(root, project.folder);
  const error = folderError(resolvedFolder);
  /** @type {{ id: number, name: string, labelled: boolean, claimedBy: string | null, claimedAt: string | null, status: string, completedAt: string | null, lockedBy: string | null, lockedAt: string | null }[]} */
  let images = [];
  if (!error) {
    scheduleClassesFileWrite(db, project.id, resolvedFolder);
    await syncProjectImages(db, root, project);
    const dbImages = await db
      .prepare(
        `SELECT 
          images.id, images.project_id, images.file_path, images.name, images.status, 
          images.locked_by, images.locked_at, images.completed_at, images.reviewed_by, images.reviewed_at,
          COALESCE(images.owner, image_claims.claimed_by) AS owner,
          image_claims.status AS claim_status
        FROM images
        LEFT JOIN image_claims ON image_claims.project_id = images.project_id AND (image_claims.rel_path = images.file_path OR image_claims.rel_path = REPLACE(images.file_path, '\\', '/'))
        WHERE images.project_id = ?
        ORDER BY images.id ASC`,
      )
      .all(project.id);
    const nowTime = Date.now();
    images = dbImages.map((row) => {
      const isIncomplete = row.status === "incomplete" || row.claim_status === "incomplete";
      const isApproved =
        !isIncomplete && (row.status === "approved" || row.claim_status === "approved");
      const hasTxt = fs.existsSync(labelFileFor(resolveInside(resolvedFolder, row.file_path)));
      const isComplete =
        isApproved ||
        (!isIncomplete &&
          (row.status === "completed" || row.claim_status === "complete" || hasTxt));
      const lockedTime = parseUtcTime(row.locked_at);
      const isClaimed = Boolean(row.locked_by) && lockedTime > nowTime - 15 * 60 * 1000;
      const heldMinutes = isClaimed
        ? Math.max(0, Math.ceil((lockedTime + 15 * 60 * 1000 - nowTime) / 60000))
        : 0;
      const activeHolder = isClaimed ? row.locked_by : null;
      const activeLockedAt = isClaimed ? row.locked_at : null;
      const status = isApproved
        ? "approved"
        : isIncomplete
          ? "incomplete"
          : isComplete
            ? "complete"
            : "open";
      const origPath = path.join(resolvedFolder, ".originals", row.file_path);
      const isCropped = fs.existsSync(origPath);
      return {
        id: row.id,
        project_id: row.project_id,
        projectId: row.project_id,
        name: row.file_path,
        file_path: row.file_path,
        labelled: isComplete,
        claimedBy: activeHolder,
        claimedAt: activeLockedAt,
        status,
        completedAt: isIncomplete ? null : row.completed_at || null,
        lockedBy: activeHolder,
        lockedAt: activeLockedAt,
        locked_by: row.locked_by || null,
        locked_at: row.locked_at || null,
        reviewedBy: row.reviewed_by || null,
        reviewedAt: row.reviewed_at || null,
        owner: row.owner || null,
        completedBy: row.owner || null,
        is_claimed: isClaimed,
        held_by: activeHolder,
        held_minutes_remaining: heldMinutes,
        is_cropped: isCropped,
      };
    });
  }
  return {
    project: { id: project.id, name: project.name },
    imageFolder: project.folder,
    resolvedFolder,
    folderOk: !error,
    folderError: error,
    images,
    classes: await listClasses(db, project.id),
  };
}

/**
 * Auth, settings, and claims. Returns true when the request is finished.
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {URL} url
 * @param {string} root
 * @param {string} method
 * @param {string} pathname
 */
async function guard(req, res, url, root, method, pathname) {
  const db = await getDb(root);
  const now = new Date().toISOString();

  if (method === "GET" && pathname === "/api/me") {
    const user = await currentUser(db, req);
    if (!user && (await adminOpen(db, req))) {
      send(res, 200, { user: { id: 0, username: "admin", admin: true } });
      return true;
    }
    send(res, 200, { user });
    return true;
  }

  if (method === "POST" && pathname === "/api/login") {
    const body = await readBody(req);
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const row = username
      ? await db.prepare("SELECT id, password_hash FROM users WHERE username = ?").get(username)
      : null;
    if (!row || !verifyPassword(password, row.password_hash)) {
      throw new HttpError(401, "Wrong username or password");
    }
    await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    const token = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + SESSION_MS).toISOString();
    await db
      .prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)")
      .run(token, row.id, expires);
    writeCookie(res, "partlab", token, Math.floor(SESSION_MS / 1000));
    send(res, 200, { id: row.id, username });
    return true;
  }

  if (method === "POST" && pathname === "/api/logout") {
    const token = readCookies(req).partlab;
    if (token) await db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
    writeCookie(res, "partlab", "", 0);
    send(res, 200, { ok: true });
    return true;
  }

  if (method === "GET" && pathname === "/api/admin") {
    send(res, 200, { unlocked: await adminOpen(db, req) });
    return true;
  }

  if (method === "POST" && pathname === "/api/admin/unlock") {
    const body = await readBody(req);
    const password = typeof body.password === "string" ? body.password : "";
    if (!sameSecret(password, ADMIN_PASSWORD)) throw new HttpError(401, "Wrong settings password");
    await db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").run(now);
    const token = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + ADMIN_MS).toISOString();
    await db
      .prepare("INSERT INTO admin_sessions (token, expires_at) VALUES (?, ?)")
      .run(token, expires);
    writeCookie(res, "partlab_admin", token, Math.floor(ADMIN_MS / 1000));
    send(res, 200, { unlocked: true });
    return true;
  }

  if (method === "POST" && pathname === "/api/admin/lock") {
    const token = readCookies(req).partlab_admin;
    if (token) await db.prepare("DELETE FROM admin_sessions WHERE token = ?").run(token);
    writeCookie(res, "partlab_admin", "", 0);
    send(res, 200, { unlocked: false });
    return true;
  }

  const user = await currentUser(db, req);
  const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
  const inMaintenance = await isMaintenanceMode(db);

  if (inMaintenance && !admin) {
    const isSafeRead = method === "GET" || pathname.startsWith("/api/system/");
    if (!isSafeRead) {
      send(res, 503, {
        error: "Maintenance mode is active. System is temporarily paused for backup and updates.",
        maintenance: true,
      });
      return true;
    }
  }

  if (pathname === "/api/users") {
    if (!admin) throw new HttpError(401, "Settings locked");
    if (method === "GET") {
      send(res, 200, {
        users: await db
          .prepare(
            "SELECT id, username, created_at AS createdAt FROM users ORDER BY username COLLATE NOCASE",
          )
          .all(),
      });
      return true;
    }
    if (method === "POST") {
      const body = await readBody(req);
      const username = cleanUsername(body.username);
      const password = cleanPassword(body.password);
      try {
        const info = await db
          .prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)")
          .run(username, hashPassword(password), now);
        send(res, 200, { id: Number(info.lastInsertRowid), username });
      } catch (err) {
        if (String(err).includes("UNIQUE"))
          throw new HttpError(409, "That username already exists");
        throw err;
      }
      return true;
    }
    if (method === "PATCH") {
      const body = await readBody(req);
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new HttpError(400, "Bad id");
      const password = cleanPassword(body.password);
      const result = await db
        .prepare("UPDATE users SET password_hash = ? WHERE id = ?")
        .run(hashPassword(password), id);
      if (result.changes === 0) throw new HttpError(404, "User not found");
      send(res, 200, { ok: true });
      return true;
    }
    if (method === "DELETE") {
      const id = Number(url.searchParams.get("id"));
      if (!Number.isInteger(id)) throw new HttpError(400, "Bad id");
      const existing = await db.prepare("SELECT id FROM users WHERE id = ?").get(id);
      if (!existing) throw new HttpError(404, "User not found");
      await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      await db.prepare("DELETE FROM users WHERE id = ?").run(id);
      send(res, 200, { ok: true });
      return true;
    }
    throw new HttpError(404, "Not found");
  }

  if (pathname === "/api/images/next" || (pathname === "/api/claim/next" && method === "POST")) {
    if (!user) throw new HttpError(401, "Sign in");
    const project = await requireProject(db, req);
    await syncProjectImages(db, root, project);

    const claimQuery = `
      UPDATE images
      SET 
        locked_by = :userId,
        locked_at = CURRENT_TIMESTAMP
      WHERE id = (
        SELECT id FROM images
        WHERE project_id = :projectId
          AND (status = 'unlabeled' OR status IS NULL)
          AND (locked_by IS NULL OR locked_at < datetime('now', '-15 minutes'))
        ORDER BY id ASC
        LIMIT 1
      )
      RETURNING *;
    `;
    const claimed = await db
      .prepare(claimQuery)
      .get({ userId: user.username, projectId: project.id });
    if (!claimed) {
      send(res, 200, { image: null, message: "No unlabeled photos available" });
      return true;
    }
    await db
      .prepare(`
      INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
      VALUES (?, ?, ?, ?, 'open', NULL)
      ON CONFLICT(project_id, rel_path) DO UPDATE SET
        claimed_by = excluded.claimed_by,
        claimed_at = excluded.claimed_at,
        status = 'open',
        completed_at = NULL
    `)
      .run(project.id, claimed.file_path, user.username, claimed.locked_at);

    send(res, 200, {
      ok: true,
      image: claimed,
      id: claimed.id,
      name: claimed.file_path,
      claimedBy: claimed.locked_by,
      claimedAt: claimed.locked_at,
      status: claimed.status,
    });
    return true;
  }

  const claimImageMatch = pathname.match(/^\/api\/images\/(\d+)\/claim$/);
  if (
    (pathname === "/api/images/lock" ||
      pathname === "/api/images/claim" ||
      Boolean(claimImageMatch)) &&
    method === "POST"
  ) {
    if (!user) throw new HttpError(401, "Sign in");
    const body = await readBody(req);
    const imageId = claimImageMatch ? Number(claimImageMatch[1]) : Number(body.id);
    const name = typeof body.name === "string" ? body.name : "";
    let project = null;
    if (Number.isInteger(imageId) && imageId > 0) {
      const imgRow = await db.prepare("SELECT project_id FROM images WHERE id = ?").get(imageId);
      if (imgRow) {
        project = await db
          .prepare("SELECT id, name, folder FROM projects WHERE id = ?")
          .get(imgRow.project_id);
      }
    }
    if (!project) {
      project = await requireProject(db, req);
    }
    await syncProjectImages(db, root, project);

    const targetImg = await db
      .prepare(
        "SELECT id, project_id, file_path, status, locked_by, locked_at FROM images WHERE (project_id = :projectId OR :projectId = -1) AND (id = :imageId OR file_path = :name)",
      )
      .get({
        projectId: project ? project.id : -1,
        imageId: Number.isInteger(imageId) && imageId > 0 ? imageId : -1,
        name: name || "",
      });
    if (targetImg && targetImg.status === "approved") {
      send(res, 403, {
        error: "Photo is approved and locked. Must be unlocked by an admin or reviewer to edit.",
      });
      return true;
    }

    let locked = null;
    if (body.takeover && admin) {
      if (Number.isInteger(imageId) && imageId > 0) {
        locked = await db
          .prepare(
            "UPDATE images SET locked_by = :userId, locked_at = CURRENT_TIMESTAMP WHERE id = :imageId RETURNING *",
          )
          .get({ userId: user.username, imageId });
      } else if (name) {
        locked = await db
          .prepare(
            "UPDATE images SET locked_by = :userId, locked_at = CURRENT_TIMESTAMP WHERE project_id = :projectId AND file_path = :name RETURNING *",
          )
          .get({ userId: user.username, projectId: project.id, name });
      }
    }

    if (!locked) {
      const lockQuery = `
        UPDATE images
        SET 
          locked_by = :userId,
          locked_at = CURRENT_TIMESTAMP
        WHERE id = (
          SELECT id FROM images
          WHERE (project_id = :projectId OR :projectId = -1)
            AND (id = :imageId OR file_path = :name)
            AND (locked_by IS NULL OR locked_by = :userId OR locked_at < datetime('now', '-15 minutes'))
          LIMIT 1
        )
        RETURNING *;
      `;
      locked = await db.prepare(lockQuery).get({
        userId: user.username,
        projectId: project ? project.id : -1,
        imageId: Number.isInteger(imageId) && imageId > 0 ? imageId : -1,
        name,
      });
    }

    if (!locked) {
      const existing = await db
        .prepare(
          "SELECT locked_by, locked_at FROM images WHERE (project_id = :projectId OR :projectId = -1) AND (id = :imageId OR file_path = :name)",
        )
        .get({
          projectId: project ? project.id : -1,
          imageId: Number.isInteger(imageId) && imageId > 0 ? imageId : -1,
          name: name || "",
        });
      if (existing?.locked_by && existing.locked_by !== user.username) {
        const lockedTime = parseUtcTime(existing.locked_at);
        const isStillValid = lockedTime > Date.now() - 15 * 60 * 1000;
        if (isStillValid) {
          send(res, 409, { error: `Image currently claimed by ${existing.locked_by}` });
          return true;
        }
      }
      throw new HttpError(404, "Image not found");
    }

    if (project) {
      await db
        .prepare(`
        INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
        VALUES (?, ?, ?, ?, 'open', NULL)
        ON CONFLICT(project_id, rel_path) DO UPDATE SET
          claimed_by = excluded.claimed_by,
          claimed_at = excluded.claimed_at,
          status = 'open',
          completed_at = NULL
      `)
        .run(project.id, locked.file_path, user.username, locked.locked_at);
    }

    send(res, 200, {
      success: true,
      ok: true,
      image: locked,
      id: locked.id,
      name: locked.file_path,
      file_path: locked.file_path,
      claimedBy: locked.locked_by,
      claimedAt: locked.locked_at,
      locked_by: locked.locked_by,
      locked_at: locked.locked_at,
      status: locked.status,
      is_claimed: true,
      held_by: locked.locked_by,
      held_minutes_remaining: 15,
    });
    return true;
  }

  const unlockImageMatch = pathname.match(/^\/api\/images\/(\d+)\/unlock$/);
  if (
    (pathname === "/api/images/unlock" ||
      pathname === "/api/unlock" ||
      Boolean(unlockImageMatch)) &&
    method === "POST"
  ) {
    if (!user) throw new HttpError(401, "Sign in");
    const body = await readBody(req);
    const imageId = unlockImageMatch ? Number(unlockImageMatch[1]) : Number(body.id);
    const name = typeof body.name === "string" ? body.name : "";

    let project = null;
    if (Number.isInteger(imageId) && imageId > 0) {
      const imgRow = await db.prepare("SELECT project_id FROM images WHERE id = ?").get(imageId);
      if (imgRow) {
        project = await db
          .prepare("SELECT id, name, folder FROM projects WHERE id = ?")
          .get(imgRow.project_id);
      }
    }
    if (!project) {
      project = await requireProject(db, req);
    }

    const targetImg = await db
      .prepare(
        "SELECT id, project_id, file_path, status, locked_by, locked_at, owner, reviewed_by FROM images WHERE project_id = :projectId AND (id = :imageId OR file_path = :name)",
      )
      .get({
        projectId: project.id,
        imageId: Number.isInteger(imageId) && imageId > 0 ? imageId : -1,
        name,
      });

    if (!targetImg) {
      throw new HttpError(404, "Image not found");
    }

    // Explicit Unlock of Approved Photo
    if (targetImg.status === "approved" || body.action === "unlock-approved") {
      const isAuthorized =
        admin ||
        user.admin === true ||
        user.username.toLowerCase() === "admin" ||
        req.headers["x-role"] === "reviewer" ||
        req.headers.referer?.includes("mode=review");

      if (!isAuthorized) {
        send(res, 403, { error: "Only Admins and Reviewers can unlock approved photos." });
        return true;
      }

      const now = new Date().toISOString();
      const tx = db.transaction(async () => {
        await db
          .prepare(
            `UPDATE images
           SET status = 'completed',
               locked_by = :userId,
               locked_at = CURRENT_TIMESTAMP,
               reviewed_by = NULL,
               reviewed_at = NULL
           WHERE id = :id`,
          )
          .run({
            userId: user.username,
            id: targetImg.id,
          });

        await db
          .prepare(
            `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'complete', CURRENT_TIMESTAMP)
           ON CONFLICT(project_id, rel_path) DO UPDATE SET
             claimed_by = excluded.claimed_by,
             claimed_at = excluded.claimed_at,
             status = 'complete'`,
          )
          .run(project.id, targetImg.file_path, user.username);
      });
      await tx();

      send(res, 200, {
        ok: true,
        success: true,
        id: targetImg.id,
        name: targetImg.file_path,
        file_path: targetImg.file_path,
        status: "complete",
        claimedBy: user.username,
        claimedAt: now,
        lockedBy: user.username,
        lockedAt: now,
        locked_by: user.username,
        locked_at: now,
        is_claimed: true,
        held_by: user.username,
        held_minutes_remaining: 15,
        message: "QA approval revoked. Photo unlocked for editing.",
      });
      return true;
    }

    // Normal lease release for unapproved images
    const unlockQuery = `
      UPDATE images
      SET 
        locked_by = NULL,
        locked_at = NULL
      WHERE project_id = :projectId
        AND (id = :imageId OR file_path = :name)
        AND (locked_by = :userId OR :admin = 1);
    `;
    await db.prepare(unlockQuery).run({
      userId: user.username,
      projectId: project.id,
      imageId: Number.isInteger(imageId) ? imageId : -1,
      name,
      admin: admin ? 1 : 0,
    });

    if (name || targetImg.file_path) {
      await db
        .prepare(`
        UPDATE image_claims
        SET claimed_by = NULL, claimed_at = NULL
        WHERE project_id = ? AND rel_path = ? AND (claimed_by = ? OR ? = 1)
      `)
        .run(project.id, name || targetImg.file_path, user.username, admin ? 1 : 0);
    }

    send(res, 200, { ok: true });
    return true;
  }

  if (pathname === "/api/images/skip" && method === "POST") {
    if (!user) throw new HttpError(401, "Sign in");
    const project = await requireProject(db, req);
    const body = await readBody(req);
    const imageId = Number(body.id);
    const name = typeof body.name === "string" ? body.name : "";

    const skipQuery = `
      UPDATE images
      SET 
        status = 'incomplete',
        locked_by = NULL,
        locked_at = NULL
      WHERE project_id = :projectId
        AND (id = :imageId OR file_path = :name)
        AND (locked_by = :userId OR locked_by IS NULL OR :admin = 1);
    `;
    await db.prepare(skipQuery).run({
      userId: user.username,
      projectId: project.id,
      imageId: Number.isInteger(imageId) ? imageId : -1,
      name,
      admin: admin ? 1 : 0,
    });

    if (name) {
      await db
        .prepare(`
        INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
        VALUES (?, ?, NULL, NULL, 'incomplete', NULL)
        ON CONFLICT(project_id, rel_path) DO UPDATE SET
          claimed_by = NULL,
          claimed_at = NULL,
          status = 'incomplete',
          completed_at = NULL
      `)
        .run(project.id, name);
    }

    send(res, 200, { ok: true, status: "incomplete" });
    return true;
  }

  if (pathname === "/api/images/review/next" && method === "GET") {
    const reviewer = user || (admin ? { id: 0, username: "admin", admin: true } : null);
    if (!reviewer) throw new HttpError(401, "Sign in");
    const project = await requireProject(db, req);
    await syncProjectImages(db, root, project);

    const pendingRow = await db
      .prepare(
        `SELECT 
          images.id, images.project_id, images.file_path, images.name, images.status, 
          images.locked_by, images.locked_at, images.completed_at, images.reviewed_by, images.reviewed_at,
          COALESCE(images.owner, image_claims.claimed_by) AS owner
         FROM images
         LEFT JOIN image_claims ON image_claims.project_id = images.project_id AND image_claims.rel_path = images.file_path
         WHERE images.project_id = :projectId
           AND images.status = 'completed'
           AND images.reviewed_at IS NULL
         ORDER BY images.completed_at ASC, images.id ASC
         LIMIT 1`,
      )
      .get({ projectId: project.id });

    const pendingCountRow = await db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM images
         WHERE project_id = ? AND status = 'completed' AND reviewed_at IS NULL`,
      )
      .get(project.id);
    const pendingCount = pendingCountRow?.count ?? 0;

    if (!pendingRow) {
      send(res, 200, {
        ok: true,
        image: null,
        pendingCount: 0,
        message: "No images pending review",
      });
      return true;
    }

    const claimRow = await db
      .prepare(
        "SELECT claimed_by, completed_at FROM image_claims WHERE project_id = ? AND rel_path = ?",
      )
      .get(project.id, pendingRow.file_path);

    const resolvedFolder = path.resolve(root, project.folder);
    const fullPath = resolveInside(resolvedFolder, pendingRow.file_path);
    const boxes = fs.existsSync(fullPath) ? readBoxes(labelFileFor(fullPath)) : [];

    send(res, 200, {
      ok: true,
      image: {
        id: pendingRow.id,
        projectId: pendingRow.project_id,
        name: pendingRow.file_path,
        filePath: pendingRow.file_path,
        status: pendingRow.status,
        owner: pendingRow.owner || claimRow?.claimed_by || null,
        completedBy: pendingRow.owner || claimRow?.claimed_by || null,
        completedAt: pendingRow.completed_at || claimRow?.completed_at || null,
        reviewedBy: pendingRow.reviewed_by || null,
        reviewedAt: pendingRow.reviewed_at || null,
      },
      boxes,
      pendingCount,
    });
    return true;
  }

  if (pathname === "/api/images/review/action" && method === "POST") {
    const reviewer = user || (admin ? { id: 0, username: "admin", admin: true } : null);
    if (!reviewer) throw new HttpError(401, "Sign in");
    const project = await requireProject(db, req);
    const body = await readBody(req);
    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
    if (action !== "approve" && action !== "reject") {
      throw new HttpError(400, "Invalid action; expected approve or reject");
    }

    const imageId = Number(body.image_id ?? body.id);
    const name = typeof body.name === "string" ? body.name.trim() : "";

    const imageRow = await db
      .prepare(
        `SELECT id, project_id, file_path, name, status
         FROM images
         WHERE project_id = :projectId AND (id = :imageId OR file_path = :name)`,
      )
      .get({
        projectId: project.id,
        imageId: Number.isInteger(imageId) ? imageId : -1,
        name,
      });

    if (!imageRow) {
      throw new HttpError(404, "Image not found");
    }

    const resolvedFolder = path.resolve(root, project.folder);
    const imageFull = resolveInside(resolvedFolder, imageRow.file_path);
    const labelPath = labelFileFor(imageFull);

    if (action === "approve") {
      if (Array.isArray(body.boxes)) {
        const boxes = cleanBoxes(body.boxes);
        const lines = boxes.map(formatBoxLine);
        fs.writeFileSync(labelPath, lines.length ? `${lines.join("\n")}\n` : "");
      }
      await db
        .prepare(
          `UPDATE images
         SET status = 'approved',
             owner = :reviewerId,
             reviewed_by = :reviewerId,
             reviewed_at = CURRENT_TIMESTAMP
         WHERE id = :id`,
        )
        .run({
          reviewerId: reviewer.username,
          id: imageRow.id,
        });
      await db
        .prepare(
          `UPDATE image_claims
         SET status = 'approved'
         WHERE project_id = ? AND rel_path = ?`,
        )
        .run(project.id, imageRow.file_path);
    } else {
      // reject: revert to unlabeled and remove label file so annotator starts fresh
      if (fs.existsSync(labelPath)) {
        try {
          fs.unlinkSync(labelPath);
        } catch {
          fs.writeFileSync(labelPath, "");
        }
      }
      await db
        .prepare(
          `UPDATE images
         SET status = 'unlabeled',
             locked_by = NULL,
             locked_at = NULL,
             completed_at = NULL,
             reviewed_by = NULL,
             reviewed_at = NULL
         WHERE id = :id`,
        )
        .run({
          id: imageRow.id,
        });
      await db
        .prepare(
          `UPDATE image_claims
         SET status = 'incomplete',
             claimed_by = NULL,
             claimed_at = NULL,
             completed_at = NULL
         WHERE project_id = ? AND rel_path = ?`,
        )
        .run(project.id, imageRow.file_path);
    }

    send(res, 200, {
      ok: true,
      action,
      imageId: imageRow.id,
      name: imageRow.file_path,
      message: `Image ${action}d successfully`,
    });
    return true;
  }

  if (pathname === "/api/claim") {
    if (!user) throw new HttpError(401, "Sign in");
    const project = await requireProject(db, req);
    const resolvedFolder = path.resolve(root, project.folder);
    const folderProblem = folderError(resolvedFolder);
    if (folderProblem) throw new HttpError(400, folderProblem);
    if (method === "POST") {
      const body = await readBody(req);
      const name = typeof body.name === "string" ? body.name : "";
      const normName = normalizePath(name);
      const imageFull = resolveInside(resolvedFolder, name);
      if (!fs.existsSync(imageFull) || !fs.statSync(imageFull).isFile()) {
        throw new HttpError(404, "Image not found");
      }
      const row = await db
        .prepare(
          "SELECT claimed_by, claimed_at, status, completed_at FROM image_claims WHERE project_id = ? AND (rel_path = ? OR rel_path = ?)",
        )
        .get(project.id, normName, name);
      const action = typeof body.action === "string" ? body.action : "claim";

      const imgRow = await db
        .prepare(
          "SELECT id, status, locked_by, locked_at FROM images WHERE project_id = ? AND (file_path = ? OR file_path = ?)",
        )
        .get(project.id, normName, name);
      if (imgRow && imgRow.status === "approved" && action !== "release-incomplete") {
        throw new HttpError(
          403,
          "Photo is approved and locked. Must be unlocked by an admin or reviewer to edit.",
        );
      }

      if (action === "release-incomplete") {
        const activeClaimedBy = row?.claimed_by || imgRow?.locked_by;
        const activeClaimedAt = row?.claimed_at || imgRow?.locked_at;
        const isExpired =
          activeClaimedAt && new Date(activeClaimedAt).getTime() < Date.now() - 15 * 60 * 1000;
        if (
          activeClaimedBy &&
          activeClaimedBy !== user.username &&
          !body.takeover &&
          !admin &&
          !isExpired
        ) {
          throw new HttpError(403, `Claimed by ${activeClaimedBy}`);
        }
        if (body.boxes !== undefined) {
          const boxes = cleanBoxes(body.boxes);
          const lines = boxes.map(formatBoxLine);
          fs.writeFileSync(labelFileFor(imageFull), lines.length ? `${lines.join("\n")}\n` : "");
        }
        await db
          .prepare(
            `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
           VALUES (?, ?, NULL, NULL, 'incomplete', NULL)
           ON CONFLICT(project_id, rel_path) DO UPDATE SET
             claimed_by = NULL,
             claimed_at = NULL,
             status = 'incomplete',
             completed_at = NULL`,
          )
          .run(project.id, normName);
        if (normName !== name) {
          await db
            .prepare(
              `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
             VALUES (?, ?, NULL, NULL, 'incomplete', NULL)
             ON CONFLICT(project_id, rel_path) DO UPDATE SET
               claimed_by = NULL,
               claimed_at = NULL,
               status = 'incomplete',
               completed_at = NULL`,
            )
            .run(project.id, name);
        }
        await db
          .prepare(
            "UPDATE images SET status = 'incomplete', locked_by = NULL, locked_at = NULL, completed_at = NULL WHERE project_id = ? AND (file_path = ? OR file_path = ?)",
          )
          .run(project.id, normName, name);
        send(res, 200, {
          name: normName,
          claimedBy: null,
          claimedAt: null,
          status: "incomplete",
          completedAt: null,
        });
        return true;
      }

      if (action === "complete") {
        const isExpired =
          row?.claimed_at && new Date(row.claimed_at).getTime() < Date.now() - 15 * 60 * 1000;
        if (row?.claimed_by && row.claimed_by !== user.username && !body.takeover && !isExpired) {
          throw new HttpError(409, `Claimed by ${row.claimed_by}`);
        }
        if (body.boxes !== undefined) {
          const boxes = cleanBoxes(body.boxes);
          const lines = boxes.map(formatBoxLine);
          fs.writeFileSync(labelFileFor(imageFull), lines.length ? `${lines.join("\n")}\n` : "");
        }
        const claimedAt = row?.claimed_at || now;
        await db
          .prepare(
            `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
           VALUES (?, ?, ?, ?, 'complete', ?)
           ON CONFLICT(project_id, rel_path) DO UPDATE SET
             claimed_by = excluded.claimed_by,
             claimed_at = COALESCE(image_claims.claimed_at, excluded.claimed_at),
             status = 'complete',
             completed_at = excluded.completed_at`,
          )
          .run(project.id, name, user.username, claimedAt, now);
        await db
          .prepare(
            "UPDATE images SET status = 'completed', owner = ?, locked_by = NULL, locked_at = NULL, completed_at = CURRENT_TIMESTAMP WHERE project_id = ? AND file_path = ?",
          )
          .run(user.username, project.id, name);
        send(res, 200, {
          name,
          claimedBy: user.username,
          claimedAt,
          status: "complete",
          completedAt: now,
        });
        return true;
      }

      const claimedTime = parseUtcTime(row?.claimed_at);
      const isExpired = !claimedTime || claimedTime < Date.now() - 15 * 60 * 1000;
      if (row?.claimed_by && row.claimed_by !== user.username && !body.takeover && !isExpired) {
        send(res, 409, { error: `Image currently claimed by ${row.claimed_by}` });
        return true;
      }
      await db
        .prepare(
          `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
         VALUES (?, ?, ?, ?, 'open', NULL)
         ON CONFLICT(project_id, rel_path) DO UPDATE SET
           claimed_by = excluded.claimed_by,
           claimed_at = excluded.claimed_at,
           status = 'open',
           completed_at = NULL`,
        )
        .run(project.id, name, user.username, now);
      await db
        .prepare(
          "UPDATE images SET locked_by = ?, locked_at = CURRENT_TIMESTAMP WHERE project_id = ? AND file_path = ?",
        )
        .run(user.username, project.id, name);
      send(res, 200, {
        success: true,
        ok: true,
        name,
        claimedBy: user.username,
        claimedAt: now,
        locked_by: user.username,
        locked_at: now,
        status: "open",
        completedAt: null,
        is_claimed: true,
        held_by: user.username,
        held_minutes_remaining: 15,
      });
      return true;
    }
    if (method === "DELETE") {
      const name = url.searchParams.get("name") || "";
      const normName = normalizePath(name);
      resolveInside(resolvedFolder, name);
      const row = await db
        .prepare(
          "SELECT claimed_by, claimed_at FROM image_claims WHERE project_id = ? AND (rel_path = ? OR rel_path = ?)",
        )
        .get(project.id, normName, name);
      const imgRow = await db
        .prepare(
          "SELECT id, status, locked_by, locked_at FROM images WHERE project_id = ? AND (file_path = ? OR file_path = ?)",
        )
        .get(project.id, normName, name);
      const activeClaimedBy = row?.claimed_by || imgRow?.locked_by;
      const activeClaimedAt = row?.claimed_at || imgRow?.locked_at;
      const isExpired =
        activeClaimedAt && new Date(activeClaimedAt).getTime() < Date.now() - 15 * 60 * 1000;
      if (activeClaimedBy && activeClaimedBy !== user.username && !admin && !isExpired) {
        throw new HttpError(403, `Claimed by ${activeClaimedBy}`);
      }
      await db
        .prepare(
          `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
         VALUES (?, ?, NULL, NULL, 'incomplete', NULL)
         ON CONFLICT(project_id, rel_path) DO UPDATE SET
           claimed_by = NULL,
           claimed_at = NULL,
           status = 'incomplete',
           completed_at = NULL`,
        )
        .run(project.id, normName);
      if (normName !== name) {
        await db
          .prepare(
            `INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
           VALUES (?, ?, NULL, NULL, 'incomplete', NULL)
           ON CONFLICT(project_id, rel_path) DO UPDATE SET
             claimed_by = NULL,
             claimed_at = NULL,
             status = 'incomplete',
             completed_at = NULL`,
          )
          .run(project.id, name);
      }
      await db
        .prepare(
          "UPDATE images SET status = 'incomplete', locked_by = NULL, locked_at = NULL, completed_at = NULL WHERE project_id = ? AND (file_path = ? OR file_path = ?)",
        )
        .run(project.id, normName, name);
      send(res, 200, { ok: true, status: "incomplete" });
      return true;
    }
    throw new HttpError(404, "Not found");
  }

  if (admin) return false;
  if (method === "GET" && pathname === "/api/part-types") return false;
  if (method === "GET" && pathname === "/api/projects") return false;
  if (method === "DELETE" && pathname === "/api/projects") return false;
  if (method === "GET" && pathname === "/api/export") return false;
  if (pathname.startsWith("/api/system/")) return false;
  if (
    (method === "DELETE" &&
      (/^\/api\/images\/\d+$/.test(pathname) || pathname === "/api/images")) ||
    (method === "POST" && pathname === "/api/images/delete")
  ) {
    return false;
  }
  if (
    (method === "POST" || method === "GET") &&
    (pathname === "/api/project/check-exif" ||
      pathname === "/api/projects/check-exif" ||
      pathname === "/api/project/health" ||
      pathname === "/api/projects/health" ||
      pathname === "/api/project/sync-images" ||
      pathname === "/api/projects/sync-images" ||
      pathname === "/api/project/sync" ||
      pathname === "/api/projects/sync" ||
      pathname === "/api/project/duplicates" ||
      pathname === "/api/projects/duplicates" ||
      pathname === "/api/project/cleanup-duplicates" ||
      pathname === "/api/projects/cleanup-duplicates" ||
      /^\/api\/projects\/\d+\/health$/.test(pathname) ||
      /^\/api\/projects\/\d+\/sync-images$/.test(pathname) ||
      /^\/api\/projects\/\d+\/sync$/.test(pathname) ||
      /^\/api\/projects\/\d+\/duplicates$/.test(pathname) ||
      /^\/api\/projects\/\d+\/cleanup-duplicates$/.test(pathname))
  ) {
    return false;
  }

  if (!user) throw new HttpError(401, "Sign in");
  return false;
}

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {URL} url
 * @param {string} root
 */
export async function handle(req, res, url, root) {
  const method = (req.method || "GET").toUpperCase();
  const pathname = url.pathname;
  if (await guard(req, res, url, root, method, pathname)) return;

  const db = await getDb(root);
  const user = await currentUser(db, req);
  const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
  const inMaintenance = await isMaintenanceMode(db);

  if (inMaintenance && !admin) {
    const isSafeRead = method === "GET" || pathname.startsWith("/api/system/");
    if (!isSafeRead) {
      send(res, 503, {
        error: "Maintenance mode is active. System is temporarily paused for backup and updates.",
        maintenance: true,
      });
      return;
    }
  }

  if (method === "GET" && pathname === "/api/project") {
    const db = await getDb(root);
    const project = await currentProject(db, req);
    send(res, 200, { project: project ? await publicProject(root, project, db) : null });
    return;
  }

  const healthMatch = pathname.match(/^\/api\/projects\/(\d+)\/health$/);
  if (
    (pathname === "/api/project/health" ||
      pathname === "/api/projects/health" ||
      Boolean(healthMatch)) &&
    (method === "POST" || method === "GET")
  ) {
    const db = await getDb(root);
    let projectId = null;
    let projectName = null;
    if (healthMatch) {
      projectId = Number(healthMatch[1]);
    }
    if (method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      if (body.id !== undefined && body.id !== null) projectId = Number(body.id);
      if (body.project_id !== undefined && body.project_id !== null)
        projectId = Number(body.project_id);
      if (typeof body.name === "string") projectName = body.name.trim();
    }
    if (projectId === null) {
      if (url.searchParams.has("id")) {
        projectId = Number(url.searchParams.get("id"));
      } else if (url.searchParams.has("project_id")) {
        projectId = Number(url.searchParams.get("project_id"));
      }
    }
    if (!projectName && url.searchParams.has("name")) {
      projectName = url.searchParams.get("name")?.trim();
    }

    let project = null;
    if (Number.isInteger(projectId)) {
      project = await db
        .prepare("SELECT id, name, folder FROM projects WHERE id = ?")
        .get(projectId);
    } else if (projectName) {
      project = await db
        .prepare("SELECT id, name, folder FROM projects WHERE name = ? COLLATE NOCASE")
        .get(projectName);
    } else {
      project = await currentProject(db, req);
    }

    if (!project) throw new HttpError(404, "Project not found");
    const health = await computeProjectHealth(root, project, db);
    send(res, 200, health);
    return;
  }

  if (
    (pathname === "/api/project/check-exif" || pathname === "/api/projects/check-exif") &&
    (method === "POST" || method === "GET")
  ) {
    const db = await getDb(root);
    let projectId = null;
    let projectName = null;
    if (method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      if (body.id !== undefined && body.id !== null) projectId = Number(body.id);
      if (typeof body.name === "string") projectName = body.name.trim();
    }
    if (projectId === null && url.searchParams.has("id")) {
      projectId = Number(url.searchParams.get("id"));
    }
    if (!projectName && url.searchParams.has("name")) {
      projectName = url.searchParams.get("name")?.trim();
    }

    let project = null;
    if (Number.isInteger(projectId)) {
      project = await db
        .prepare("SELECT id, name, folder FROM projects WHERE id = ?")
        .get(projectId);
    } else if (projectName) {
      project = await db
        .prepare("SELECT id, name, folder FROM projects WHERE name = ? COLLATE NOCASE")
        .get(projectName);
    } else {
      project = await currentProject(db, req);
    }

    if (!project) throw new HttpError(404, "Project not found");
    const resolvedFolder = path.resolve(root, project.folder);
    const error = folderError(resolvedFolder);
    if (error) throw new HttpError(400, error);

    const relImages = listImages(resolvedFolder, Infinity);
    const flaggedFiles = [];

    for (const relName of relImages) {
      const fullPath = resolveInside(resolvedFolder, relName);
      if (!fs.existsSync(fullPath)) continue;
      const orientation = getImageExifOrientation(fullPath);
      if (orientation !== 1) {
        flaggedFiles.push(relName);
      }
    }

    send(res, 200, {
      projectName: project.name,
      totalImages: relImages.length,
      flaggedCount: flaggedFiles.length,
      flaggedFiles,
    });
    return;
  }

  const syncMatch = pathname.match(/^\/api\/projects\/(\d+)\/(?:sync-images|sync)$/);
  if (
    (pathname === "/api/project/sync-images" ||
      pathname === "/api/projects/sync-images" ||
      pathname === "/api/project/sync" ||
      pathname === "/api/projects/sync" ||
      Boolean(syncMatch)) &&
    (method === "POST" || method === "GET")
  ) {
    const db = await getDb(root);
    let projectId = null;
    let projectName = null;
    if (syncMatch) {
      projectId = Number(syncMatch[1]);
    }
    if (method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      if (body.id !== undefined && body.id !== null) projectId = Number(body.id);
      if (body.projectId !== undefined && body.projectId !== null)
        projectId = Number(body.projectId);
      if (body.project_id !== undefined && body.project_id !== null)
        projectId = Number(body.project_id);
      if (typeof body.name === "string") projectName = body.name.trim();
    }
    if (projectId === null) {
      if (url.searchParams.has("id")) {
        projectId = Number(url.searchParams.get("id"));
      } else if (url.searchParams.has("project_id")) {
        projectId = Number(url.searchParams.get("project_id"));
      } else if (url.searchParams.has("projectId")) {
        projectId = Number(url.searchParams.get("projectId"));
      }
    }
    if (!projectName && url.searchParams.has("name")) {
      projectName = url.searchParams.get("name")?.trim();
    }

    let project = null;
    if (Number.isInteger(projectId)) {
      project = await db
        .prepare("SELECT id, name, folder FROM projects WHERE id = ?")
        .get(projectId);
    } else if (projectName) {
      project = await db
        .prepare("SELECT id, name, folder FROM projects WHERE name = ? COLLATE NOCASE")
        .get(projectName);
    } else {
      project = await currentProject(db, req);
    }

    if (!project) throw new HttpError(404, "Project not found");
    const result = await rescanProjectImages(db, root, project);
    try {
      result.duplicates = await detectProjectDuplicates(root, project, db);
    } catch (err) {
      console.error("[sync] Duplicate detection failed:", err);
    }
    send(res, 200, result);
    return;
  }

  const duplicatesMatch = pathname.match(/^\/api\/projects\/(\d+)\/duplicates$/);
  if (
    (pathname === "/api/project/duplicates" ||
      pathname === "/api/projects/duplicates" ||
      Boolean(duplicatesMatch)) &&
    (method === "GET" || method === "POST")
  ) {
    const db = await getDb(root);
    let projectId = duplicatesMatch ? Number(duplicatesMatch[1]) : null;
    if (projectId === null) {
      if (url.searchParams.has("id")) projectId = Number(url.searchParams.get("id"));
      else if (url.searchParams.has("projectId"))
        projectId = Number(url.searchParams.get("projectId"));
      else if (url.searchParams.has("project_id"))
        projectId = Number(url.searchParams.get("project_id"));
    }
    const project = Number.isInteger(projectId)
      ? await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(projectId)
      : await currentProject(db, req);
    if (!project) throw new HttpError(404, "Project not found");
    const duplicates = await detectProjectDuplicates(root, project, db);
    send(res, 200, duplicates);
    return;
  }

  const cleanupMatch = pathname.match(/^\/api\/projects\/(\d+)\/cleanup-duplicates$/);
  if (
    (pathname === "/api/project/cleanup-duplicates" ||
      pathname === "/api/projects/cleanup-duplicates" ||
      Boolean(cleanupMatch)) &&
    method === "POST"
  ) {
    const db = await getDb(root);
    let projectId = cleanupMatch ? Number(cleanupMatch[1]) : null;
    const body = await readBody(req).catch(() => ({}));
    if (projectId === null) {
      if (body.id !== undefined && body.id !== null) projectId = Number(body.id);
      else if (body.projectId !== undefined && body.projectId !== null)
        projectId = Number(body.projectId);
      else if (body.project_id !== undefined && body.project_id !== null)
        projectId = Number(body.project_id);
      else if (url.searchParams.has("id")) projectId = Number(url.searchParams.get("id"));
      else if (url.searchParams.has("projectId"))
        projectId = Number(url.searchParams.get("projectId"));
    }
    const project = Number.isInteger(projectId)
      ? await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(projectId)
      : await currentProject(db, req);
    if (!project) throw new HttpError(404, "Project not found");
    const result = await cleanupProjectDuplicates(root, project, db);
    send(res, 200, result);
    return;
  }

  if (method === "GET" && pathname === "/api/projects") {
    const db = await getDb(root);
    const rows = await db
      .prepare("SELECT id, name, folder FROM projects ORDER BY name COLLATE NOCASE")
      .all();
    send(res, 200, {
      projects: await Promise.all(rows.map((row) => publicProject(root, row, db))),
    });
    return;
  }

  if (method === "POST" && pathname === "/api/projects") {
    const db = await getDb(root);
    const body = await readBody(req);
    const name = cleanText(body.name, "Name", 60);
    const folder = cleanText(body.folder, "Folder", 1000);
    const project = await createProject(db, root, name, folder);
    writeCookie(res, "partlab_project", String(project.id), Math.floor(SESSION_MS / 1000));
    send(res, 200, { project: await publicProject(root, project, db) });
    return;
  }

  if (method === "POST" && pathname === "/api/projects/duplicate") {
    const db = await getDb(root);
    const body = await readBody(req);
    const sourceId = Number(body.id ?? body.sourceId ?? body.projectId ?? body.project_id);
    const created = await duplicateProject(db, root, sourceId, body.name, body.folder);
    send(res, 200, { project: await publicProject(root, created, db) });
    return;
  }

  if (method === "POST" && pathname === "/api/projects/rename") {
    const db = await getDb(root);
    const body = await readBody(req);
    const id = Number(body.id ?? body.projectId ?? body.project_id);
    const renamed = await renameProject(db, id, body.name);
    send(res, 200, { project: await publicProject(root, renamed, db) });
    return;
  }

  if (method === "POST" && pathname === "/api/projects/open") {
    const db = await getDb(root);
    const body = await readBody(req);
    const id = Number(body.id);
    if (!Number.isInteger(id)) throw new HttpError(400, "Bad id");
    const project = await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(id);
    if (!project) throw new HttpError(404, "Project not found");
    writeCookie(res, "partlab_project", String(project.id), Math.floor(SESSION_MS / 1000));
    send(res, 200, { project: await publicProject(root, project, db) });
    return;
  }

  if (method === "DELETE" && pathname === "/api/projects") {
    const db = await getDb(root);
    let body = {};
    try {
      body = await readBody(req);
    } catch {
      /* body optional if params provided */
    }
    const id = Number(body.id ?? url.searchParams.get("id"));
    if (!Number.isInteger(id)) throw new HttpError(400, "Bad id");
    const password =
      typeof body.password === "string" ? body.password : url.searchParams.get("password") || "";
    if (!sameSecret(password, ADMIN_PASSWORD)) throw new HttpError(401, "Wrong admin password");
    const project = await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(id);
    if (!project) throw new HttpError(404, "Project not found");

    const resolvedFolder = path.resolve(root, project.folder);
    if (!folderError(resolvedFolder)) {
      removeTxtFiles(resolvedFolder);
    }

    const tx = db.transaction(async () => {
      await db.prepare("DELETE FROM image_claims WHERE project_id = ?").run(id);
      await db.prepare("DELETE FROM images WHERE project_id = ?").run(id);
      await db.prepare("DELETE FROM classes WHERE project_id = ?").run(id);
      await db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    });
    await tx();

    try {
      await removeProjectThumbs(root, id);
    } catch (err) {
      console.error("[thumbs] project cleanup failed", err);
    }

    projectFolders.delete(resolvedFolder);
    const curId = Number(readCookies(req).partlab_project);
    if (curId === id) {
      writeCookie(res, "partlab_project", "", 0);
    }
    send(res, 200, { ok: true, id });
    return;
  }

  if (method === "GET" && pathname === "/api/system/maintenance") {
    const db = await getDb(root);
    send(res, 200, {
      maintenance: await isMaintenanceMode(db),
      message: (await getSystemSetting(db, "maintenance_message", "")) || "",
    });
    return;
  }

  if (method === "POST" && pathname === "/api/system/maintenance") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) {
      throw new HttpError(403, "Forbidden: Admin access required");
    }
    const body = await readBody(req).catch(() => ({}));
    const enabled = Boolean(body.enabled);
    await setSystemSetting(db, "maintenance_mode", enabled ? "1" : "0");
    if (typeof body.message === "string") {
      await setSystemSetting(db, "maintenance_message", body.message);
    }
    send(res, 200, {
      success: true,
      maintenance: enabled,
      message: body.message || "",
    });
    return;
  }

  if (method === "GET" && pathname === "/api/system/ai-settings") {
    const db = await getDb(root);
    const enabled = (await getSystemSetting(db, "sam2_enabled", "1")) !== "0";
    send(res, 200, { enabled });
    return;
  }

  if (method === "POST" && pathname === "/api/system/ai-settings") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) {
      throw new HttpError(403, "Forbidden: Admin access required");
    }
    const body = await readBody(req).catch(() => ({}));
    const enabled = Boolean(body.enabled);
    await setSystemSetting(db, "sam2_enabled", enabled ? "1" : "0");
    send(res, 200, {
      success: true,
      enabled,
    });
    return;
  }

  // --- Trained models (LS-Trainer runs) ---
  if (method === "GET" && pathname === "/api/system/models-path") {
    const db = await getDb(root);
    const modelsPath = (await getSystemSetting(db, "models_base_path", "")) || "";
    send(res, 200, { path: modelsPath });
    return;
  }

  if (method === "POST" && pathname === "/api/system/models-path") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) throw new HttpError(403, "Forbidden: Admin access required");
    const body = await readBody(req).catch(() => ({}));
    const newPath = typeof body.path === "string" ? body.path.trim() : "";
    await setSystemSetting(db, "models_base_path", newPath);
    send(res, 200, { success: true, path: newPath });
    return;
  }

  if (method === "GET" && pathname === "/api/system/models-list") {
    const db = await getDb(root);
    const base = (await getSystemSetting(db, "models_base_path", "")) || "";
    if (!base) {
      send(res, 200, { models: [] });
      return;
    }
    const resolved = path.resolve(base);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      send(res, 200, { models: [], error: "Path does not exist or is not a directory" });
      return;
    }
    /** @type {Array<{relativePath: string, size: number, mtime: string}>} */
    const models = [];
    function walk(dir, rel) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        const relPath = path.join(rel, ent.name);
        if (ent.isDirectory()) {
          walk(full, relPath);
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".onnx")) {
          try {
            const st = fs.statSync(full);
            models.push({
              relativePath: relPath.replace(/\\/g, "/"),
              size: st.size,
              mtime: st.mtime.toISOString(),
            });
          } catch {}
        }
      }
    }
    walk(resolved, "");
    models.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    send(res, 200, { models });
    return;
  }

  if (method === "GET" && pathname === "/api/system/models-download") {
    const db = await getDb(root);
    const base = (await getSystemSetting(db, "models_base_path", "")) || "";
    if (!base) throw new HttpError(400, "Models path not configured");
    const urlObj = new URL(req.url || "", "http://localhost");
    const rel = urlObj.searchParams.get("path") || "";
    if (!rel || rel.includes("..")) throw new HttpError(400, "Invalid path");
    const resolvedBase = path.resolve(base);
    const full = path.resolve(resolvedBase, rel);
    if (!full.startsWith(resolvedBase + path.sep) && full !== resolvedBase) {
      throw new HttpError(400, "Path traversal blocked");
    }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new HttpError(404, "Model not found");
    }
    const stat = fs.statSync(full);
    const filename = path.basename(full);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Cache-Control", "no-store");
    fs.createReadStream(full).pipe(res);
    return;
  }

  if (method === "GET" && pathname === "/api/system/db-config") {
    const info = getDbConnectionInfo(root);
    send(res, 200, { info });
    return;
  }

  if (method === "POST" && pathname === "/api/system/db-test") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) throw new HttpError(403, "Forbidden: Admin access required");
    const body = await readBody(req).catch(() => ({}));
    const testUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!testUrl) throw new HttpError(400, "Database URL required");
    const result = await testDbConnection(testUrl);
    send(res, 200, result);
    return;
  }

  if (method === "POST" && pathname === "/api/system/db-config") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) throw new HttpError(403, "Forbidden: Admin access required");
    const body = await readBody(req).catch(() => ({}));
    const newUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!newUrl) throw new HttpError(400, "Database URL required");
    const result = await updateDbConnectionString(root, newUrl);
    send(res, 200, result);
    return;
  }

  if (method === "GET" && pathname === "/api/system/backup-status") {
    const db = await getDb(root);
    const status = await getBackupStatus(db);
    send(res, 200, status);
    return;
  }

  if (method === "GET" && pathname === "/api/system/backup-download") {
    const db = await getDb(root);
    const backupDir = os.tmpdir();
    const tempFileName = `ls-marker-backup-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.sql`;
    const backupPath = path.join(backupDir, tempFileName);

    try {
      await createDatabaseBackup(db, backupPath);
      const pad = (n) => String(n).padStart(2, "0");
      const now = new Date();
      const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
      const filename = `ls-marker-backup-${timestamp}.sql`;
      const stat = fs.statSync(backupPath);

      res.statusCode = 200;
      res.setHeader("content-type", "application/sql");
      res.setHeader("content-disposition", `attachment; filename="${filename}"`);
      res.setHeader("content-length", stat.size);
      res.setHeader("cache-control", "no-store");

      const stream = fs.createReadStream(backupPath);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try {
          if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
        } catch {}
      };

      stream.on("error", () => {
        cleanup();
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "Failed to stream backup" }));
        } else {
          res.end();
        }
      });

      res.on("close", cleanup);
      res.on("finish", cleanup);

      stream.pipe(res);
      return;
    } catch (err) {
      try {
        if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
      } catch {}
      throw err;
    }
  }

  /**
   * Restart the ls-marker systemd service on Linux, falling back to Vite dev server restart when available.
   * @param {import("vite").ViteDevServer | null} viteServer
   * @param {string} root
   */
  async function restartServiceOrVite(viteServer, root) {
    const canViteRestart = Boolean(viteServer && typeof viteServer.restart === "function");
    if (process.platform === "linux") {
      const systemctlCmd = fs.existsSync("/bin/systemctl") ? "/bin/systemctl" : "systemctl";
      try {
        console.log(
          `[system] Restarting ls-marker service via ${systemctlCmd} restart ls-marker...`,
        );
        await execFileAsync(systemctlCmd, ["restart", "ls-marker"], {
          cwd: root,
          timeout: 30000,
        });
        return;
      } catch (directErr) {
        console.warn(
          "[system] Direct systemctl restart ls-marker failed, trying sudo -n:",
          directErr,
        );
        try {
          await execFileAsync("sudo", ["-n", systemctlCmd, "restart", "ls-marker"], {
            cwd: root,
            timeout: 30000,
          });
          return;
        } catch (sudoErr) {
          console.error("[system] sudo systemctl restart ls-marker failed:", sudoErr);
          if (!canViteRestart) return;
          console.log("[system] Falling back to Vite server restart...");
        }
      }
    }
    if (canViteRestart) {
      try {
        console.log("[system] Restarting Vite server...");
        await viteServer.restart(true);
      } catch (err) {
        console.error("[system] Failed to restart Vite server:", err);
      }
    }
  }

  if (method === "POST" && pathname === "/api/system/git-pull") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) {
      throw new HttpError(403, "Forbidden: Admin access required");
    }

    if (!(await isMaintenanceMode(db))) {
      throw new HttpError(400, "Maintenance mode must be active before running git pull.");
    }

    const body = await readBody(req).catch(() => ({}));
    const shouldRestart = body.restart !== false;
    const shouldBuild = body.build !== false;

    let output = "";
    let success = false;
    try {
      const result = await execFileAsync("git", ["pull", "--autostash"], {
        cwd: root,
        timeout: 45000,
        windowsHide: true,
      }).catch(() =>
        execFileAsync("git", ["pull"], {
          cwd: root,
          timeout: 45000,
          windowsHide: true,
        }),
      );
      output = (result.stdout || "") + (result.stderr || "");
      success = true;
    } catch (err) {
      output = `${err.stdout || ""}\n${err.stderr ? `${err.stderr}\n` : ""}${err.message || ""}`;
      success = false;
    }

    const packageChanged = output.includes("package.json") || output.includes("package-lock.json");
    const shouldInstall = body.install === true || (packageChanged && success);
    let installed = false;
    if (success && shouldInstall) {
      try {
        console.log("[system] Running npm install after git pull...");
        const installResult = await execAsync("npm install --prefer-offline --no-audit", {
          cwd: root,
          timeout: 120000,
          windowsHide: true,
        });
        const installLog = (installResult.stdout || "") + (installResult.stderr || "");
        output = `${output.trim()}\n\n[npm install]\n${installLog.trim()}`;
        installed = true;
      } catch (installErr) {
        const installErrLog = `${installErr.stdout || ""}\n${installErr.stderr || ""}\n${installErr.message || ""}`;
        output = `${output.trim()}\n\n[npm install failed]\n${installErrLog.trim()}`;
        console.error("[system] npm install after git pull failed:", installErr);
        success = false;
      }
    }

    let built = false;
    if (success && shouldBuild) {
      try {
        console.log("[system] Running npm run build after git pull...");
        const buildResult = await execAsync("npm run build", {
          cwd: root,
          timeout: 180000,
          windowsHide: true,
        });
        const buildLog = (buildResult.stdout || "") + (buildResult.stderr || "");
        output = `${output.trim()}\n\n[npm run build]\n${buildLog.trim()}`;
        built = true;
      } catch (buildErr) {
        const buildErrLog = `${buildErr.stdout || ""}\n${buildErr.stderr || ""}\n${buildErr.message || ""}`;
        output = `${output.trim()}\n\n[npm run build failed]\n${buildErrLog.trim()}`;
        console.error("[system] npm run build after git pull failed:", buildErr);
        success = false;
      }
    }

    const canViteRestart = Boolean(
      activeViteServer && typeof activeViteServer.restart === "function",
    );
    const canRestart = process.platform === "linux" || canViteRestart;

    send(res, 200, {
      ok: success,
      success,
      output: output.trim(),
      error: success ? undefined : output.trim(),
      packageJsonChanged: packageChanged,
      installed,
      built,
      restarting: success && shouldRestart && canRestart,
      message: success
        ? shouldRestart && canRestart
          ? installed
            ? "Git pull, npm install, and build succeeded. Service is restarting."
            : built
              ? "Git pull and build succeeded. Service is restarting."
              : "Git pull succeeded. Service is restarting."
          : "Git pull succeeded."
        : "Update failed. Check output for details.",
    });

    if (success && shouldRestart && canRestart) {
      setTimeout(() => {
        void restartServiceOrVite(activeViteServer, root);
      }, 600);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/system/restart-server") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) {
      throw new HttpError(403, "Forbidden: Admin access required");
    }

    if (!(await isMaintenanceMode(db))) {
      throw new HttpError(400, "Maintenance mode must be active before restarting server.");
    }

    const canViteRestart = Boolean(
      activeViteServer && typeof activeViteServer.restart === "function",
    );
    const canRestart = process.platform === "linux" || canViteRestart;
    if (!canRestart) {
      throw new HttpError(400, "Server restart is not supported in this runtime environment.");
    }

    send(res, 200, {
      ok: true,
      success: true,
      restarting: true,
      message:
        process.platform === "linux"
          ? "ls-marker service is restarting."
          : "Vite server is restarting.",
    });

    setTimeout(() => {
      void restartServiceOrVite(activeViteServer, root);
    }, 600);
    return;
  }

  const imgDeleteMatch = pathname.match(/^\/api\/images\/(\d+)$/);
  if (
    (Boolean(imgDeleteMatch) && method === "DELETE") ||
    (pathname === "/api/images" && method === "DELETE") ||
    (pathname === "/api/images/delete" && method === "POST")
  ) {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    const admin = (await adminOpen(db, req)) || user?.admin === true || user?.username === "admin";
    if (!admin) {
      throw new HttpError(403, "Forbidden: Admin access required");
    }

    let imageId = null;
    if (imgDeleteMatch) {
      imageId = Number(imgDeleteMatch[1]);
    } else if (method === "POST" || method === "DELETE") {
      const body = await readBody(req).catch(() => ({}));
      if (body.id !== undefined && body.id !== null) imageId = Number(body.id);
      if (imageId === null && url.searchParams.has("id")) {
        imageId = Number(url.searchParams.get("id"));
      }
    }

    if (!Number.isInteger(imageId)) throw new HttpError(400, "Bad image id");
    const result = await deleteProjectImage(db, root, imageId);
    send(res, 200, result);
    return;
  }

  const projectPhotosMatch = pathname.match(/^\/api\/projects\/(\d+)\/photos$/);
  if (method === "GET" && (pathname === "/api/images" || Boolean(projectPhotosMatch))) {
    const db = await getDb(root);
    let projectId = projectPhotosMatch
      ? Number(projectPhotosMatch[1])
      : Number(url.searchParams.get("project_id"));
    if (!Number.isInteger(projectId) || projectId <= 0) {
      const project = await requireProject(db, req);
      projectId = project.id;
    }
    const dbImages = await db
      .prepare(
        "SELECT id, project_id, file_path, name, status, owner, locked_by, locked_at, completed_at, reviewed_by, reviewed_at FROM images WHERE project_id = ? ORDER BY id ASC",
      )
      .all(projectId);
    const nowTime = Date.now();
    const result = dbImages.map((row) => {
      const lockedTime = parseUtcTime(row.locked_at);
      const isClaimed = Boolean(row.locked_by) && lockedTime > nowTime - 15 * 60 * 1000;
      const heldMinutes = isClaimed
        ? Math.max(0, Math.ceil((lockedTime + 15 * 60 * 1000 - nowTime) / 60000))
        : 0;
      return {
        id: row.id,
        project_id: row.project_id,
        file_path: row.file_path,
        name: row.name || row.file_path,
        status: row.status,
        owner: row.owner || null,
        locked_by: row.locked_by,
        locked_at: row.locked_at,
        is_claimed: isClaimed,
        held_by: isClaimed ? row.locked_by : null,
        held_minutes_remaining: heldMinutes,
      };
    });
    send(res, 200, { success: true, images: result });
    return;
  }

  if (method === "GET" && pathname === "/api/catalogue") {
    const db = await getDb(root);
    send(res, 200, await catalogue(root, await requireProject(db, req)));
    return;
  }

  if (method === "GET" && pathname === "/api/classes") {
    const db = await getDb(root);
    const project = await requireProject(db, req);
    // Class rows only. Do not rescan images or rewrite classes.txt on this read.
    send(res, 200, { classes: await listClasses(db, project.id) });
    return;
  }

  if (method === "POST" && pathname === "/api/classes/import") {
    const db = await getDb(root);
    const project = await requireProject(db, req);
    const body = await readBody(req);
    if (typeof body.csv !== "string" || !body.csv.trim()) throw new HttpError(400, "CSV is empty");
    const rows = parseClassCsv(body.csv);
    if (rows.length === 0) throw new HttpError(400, "CSV has no rows");
    if (rows.length > 20000) throw new HttpError(400, "CSV is limited to 20000 rows");
    const result = await importClasses(db, project.id, rows);
    scheduleClassesFileWrite(db, project.id, path.resolve(root, project.folder));
    send(res, 200, result);
    return;
  }

  if (method === "POST" && pathname === "/api/classes") {
    const db = await getDb(root);
    const project = await requireProject(db, req);
    const body = await readBody(req);
    const ic = cleanText(body.ic, "Item code", 40);
    const des = cleanText(body.des, "Description", 120);
    const partTypes = await getPartTypesMap(db, project.id);
    const targetType = body.part_type ? String(body.part_type).trim().toLowerCase() : null;
    const partTypeConfig = targetType ? partTypes.get(targetType) : null;
    const dims = cleanClassDimensions(body, partTypeConfig);
    const next = await db
      .prepare("SELECT COALESCE(MAX(id), -1) + 1 AS id FROM classes WHERE project_id = ?")
      .get(project.id);
    const color = await pickColor(db, project.id);
    try {
      await db
        .prepare(
          `INSERT INTO classes (
          project_id, id, ic, des, color,
          part_type, thread, length_mm, head_type, af_mm, height_mm,
          od_mm, id_mm, thickness_mm, width_mm, note, dimensions,
          dim1_name, dim1_mm, dim2_name, dim2_mm, dim3_name, dim3_mm
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          project.id,
          next.id,
          ic,
          des,
          color,
          dims.part_type,
          dims.thread,
          dims.length_mm,
          dims.head_type,
          dims.af_mm,
          dims.height_mm,
          dims.od_mm,
          dims.id_mm,
          dims.thickness_mm,
          dims.width_mm,
          dims.note,
          dims.dimensions,
          dims.dim1_name,
          dims.dim1_mm,
          dims.dim2_name,
          dims.dim2_mm,
          dims.dim3_name,
          dims.dim3_mm,
        );
    } catch (err) {
      if (String(err).includes("UNIQUE")) throw new HttpError(409, "That item code already exists");
      throw err;
    }
    scheduleClassesFileWrite(db, project.id, path.resolve(root, project.folder));
    send(res, 200, {
      id: next.id,
      ic,
      des,
      color,
      ...dims,
    });
    return;
  }

  if (method === "PATCH" && pathname === "/api/classes") {
    const db = await getDb(root);
    const project = await requireProject(db, req);
    const body = await readBody(req);
    const id = Number(body.id);
    if (!Number.isInteger(id)) throw new HttpError(400, "Bad id");
    const ic = cleanText(body.ic, "Item code", 40);
    const des = cleanText(body.des, "Description", 120);
    const existing = await db
      .prepare("SELECT id FROM classes WHERE project_id = ? AND id = ?")
      .get(project.id, id);
    if (!existing) throw new HttpError(404, "Class not found");
    const hasDimsPayload =
      body.part_type !== undefined ||
      body.thread !== undefined ||
      body.length_mm !== undefined ||
      body.head_type !== undefined ||
      body.af_mm !== undefined ||
      body.height_mm !== undefined ||
      body.od_mm !== undefined ||
      body.id_mm !== undefined ||
      body.thickness_mm !== undefined ||
      body.width_mm !== undefined ||
      body.note !== undefined ||
      body.dimensions !== undefined ||
      body.dim1_name !== undefined ||
      body.dim1_mm !== undefined ||
      body.dim2_name !== undefined ||
      body.dim2_mm !== undefined ||
      body.dim3_name !== undefined ||
      body.dim3_mm !== undefined;
    try {
      if (hasDimsPayload) {
        const partTypes = await getPartTypesMap(db, project.id);
        const targetType = body.part_type ? String(body.part_type).trim().toLowerCase() : null;
        const partTypeConfig = targetType ? partTypes.get(targetType) : null;
        const dims = cleanClassDimensions(body, partTypeConfig);
        await db
          .prepare(
            `UPDATE classes
           SET ic = ?, des = ?,
               part_type = ?, thread = ?, length_mm = ?, head_type = ?, af_mm = ?, height_mm = ?,
               od_mm = ?, id_mm = ?, thickness_mm = ?, width_mm = ?, note = ?, dimensions = ?,
               dim1_name = ?, dim1_mm = ?, dim2_name = ?, dim2_mm = ?,
               dim3_name = ?, dim3_mm = ?
           WHERE project_id = ? AND id = ?`,
          )
          .run(
            ic,
            des,
            dims.part_type,
            dims.thread,
            dims.length_mm,
            dims.head_type,
            dims.af_mm,
            dims.height_mm,
            dims.od_mm,
            dims.id_mm,
            dims.thickness_mm,
            dims.width_mm,
            dims.note,
            dims.dimensions,
            dims.dim1_name,
            dims.dim1_mm,
            dims.dim2_name,
            dims.dim2_mm,
            dims.dim3_name,
            dims.dim3_mm,
            project.id,
            id,
          );
      } else {
        await db
          .prepare("UPDATE classes SET ic = ?, des = ? WHERE project_id = ? AND id = ?")
          .run(ic, des, project.id, id);
      }
    } catch (err) {
      if (String(err).includes("UNIQUE")) throw new HttpError(409, "That item code already exists");
      throw err;
    }
    scheduleClassesFileWrite(db, project.id, path.resolve(root, project.folder));
    const row = await db
      .prepare(
        `SELECT id, ic, des, color, part_type,
                thread, length_mm, head_type, af_mm, height_mm,
                od_mm, id_mm, thickness_mm, width_mm, note, dimensions,
                dim1_name, dim1_mm, dim2_name, dim2_mm, dim3_name, dim3_mm
         FROM classes WHERE project_id = ? AND id = ?`,
      )
      .get(project.id, id);
    send(res, 200, row);
    return;
  }

  if (method === "DELETE" && pathname === "/api/classes") {
    const db = await getDb(root);
    const project = await requireProject(db, req);
    const id = Number(url.searchParams.get("id"));
    if (!Number.isInteger(id)) throw new HttpError(400, "Bad id");
    const result = await db
      .prepare("DELETE FROM classes WHERE project_id = ? AND id = ?")
      .run(project.id, id);
    if (result.changes === 0) throw new HttpError(404, "Class not found");
    scheduleClassesFileWrite(db, project.id, path.resolve(root, project.folder));
    send(res, 200, { ok: true });
    return;
  }

  // Part Types API (Class Definitions Adder & Manager - Scoped to Project)
  if (method === "GET" && pathname === "/api/part-types") {
    const db = await getDb(root);
    const includeArchived = url.searchParams.get("includeArchived") === "true";
    let projectId = url.searchParams.get("projectId") || url.searchParams.get("project_id");
    if (projectId) {
      projectId = Number(projectId);
    } else {
      const proj =
        (await currentProject(db, req)) || (await requireProject(db, req).catch(() => null));
      projectId = proj ? proj.id : null;
    }
    const map = await getPartTypesMap(db, projectId, true);
    const list = Array.from(map.values()).filter((pt) => includeArchived || !pt.archived);
    send(res, 200, list);
    return;
  }

  if (method === "POST" && pathname === "/api/part-types") {
    const db = await getDb(root);
    const body = await readBody(req);
    let projectId = body.projectId || body.project_id;
    if (projectId) {
      projectId = Number(projectId);
    } else {
      const proj = await requireProject(db, req);
      projectId = proj.id;
    }
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new HttpError(400, "Valid project id required");
    }

    const name = cleanText(body.name, "Class name", 60);
    let id = body.id
      ? cleanText(body.id, "Class ID", 40)
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, "_")
      : null;
    if (!id) {
      id = name
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_+|_+$/g, "");
    }
    if (!id) {
      throw new HttpError(400, "Invalid class id");
    }

    const validFieldsSet = new Set([
      "thread",
      "length_mm",
      "head_type",
      "af_mm",
      "height_mm",
      "od_mm",
      "id_mm",
      "thickness_mm",
      "width_mm",
      "note",
    ]);

    const fields = Array.isArray(body.fields)
      ? body.fields.filter((f) => typeof f === "string" && validFieldsSet.has(f))
      : [];
    const required_fields = Array.isArray(body.required_fields)
      ? body.required_fields.filter((f) => fields.includes(f))
      : [];
    const display_format = cleanOptionalText(body.display_format, 120);
    const length_rule = cleanOptionalText(body.length_rule, 120);
    const diameter_rule = cleanOptionalText(body.diameter_rule, 120);
    const note = cleanOptionalText(body.note, 255);

    const existing = await db
      .prepare("SELECT id FROM part_types WHERE project_id = ? AND id = ?")
      .get(projectId, id);
    if (existing) {
      throw new HttpError(409, `Part type with ID '${id}' already exists in this project`);
    }

    await db
      .prepare(
        "INSERT INTO part_types (project_id, id, name, fields, required_fields, display_format, length_rule, diameter_rule, note, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        projectId,
        id,
        name,
        JSON.stringify(fields),
        JSON.stringify(required_fields),
        display_format,
        length_rule,
        diameter_rule,
        note,
        false,
        new Date().toISOString(),
      );

    clearPartTypesCache(projectId);
    const created = {
      project_id: projectId,
      id,
      name,
      fields,
      required_fields,
      display_format,
      length_rule,
      diameter_rule,
      note,
      archived: false,
    };
    send(res, 201, created);
    return;
  }

  if (method === "PATCH" && pathname === "/api/part-types") {
    const db = await getDb(root);
    const body = await readBody(req);
    let projectId = body.projectId || body.project_id;
    if (projectId) {
      projectId = Number(projectId);
    } else {
      const proj = await requireProject(db, req);
      projectId = proj.id;
    }
    const id = cleanText(body.id, "Class ID", 40).toLowerCase();
    const existing = await db
      .prepare("SELECT * FROM part_types WHERE project_id = ? AND id = ?")
      .get(projectId, id);
    if (!existing) {
      throw new HttpError(404, "Part type not found in this project");
    }

    const validFieldsSet = new Set([
      "thread",
      "length_mm",
      "head_type",
      "af_mm",
      "height_mm",
      "od_mm",
      "id_mm",
      "thickness_mm",
      "width_mm",
      "note",
    ]);

    const parseArr = (v) => {
      if (Array.isArray(v)) return v;
      try {
        return JSON.parse(v) || [];
      } catch {
        return [];
      }
    };

    let fields = existing.fields ? parseArr(existing.fields) : [];
    if (body.fields !== undefined) {
      fields = Array.isArray(body.fields)
        ? body.fields.filter((f) => typeof f === "string" && validFieldsSet.has(f))
        : [];
    }

    let required_fields = existing.required_fields ? parseArr(existing.required_fields) : [];
    if (body.required_fields !== undefined) {
      required_fields = Array.isArray(body.required_fields)
        ? body.required_fields.filter((f) => fields.includes(f))
        : [];
    }

    const name = body.name !== undefined ? cleanText(body.name, "Class name", 60) : existing.name;
    const display_format =
      body.display_format !== undefined
        ? cleanOptionalText(body.display_format, 120)
        : existing.display_format;
    const length_rule =
      body.length_rule !== undefined
        ? cleanOptionalText(body.length_rule, 120)
        : existing.length_rule;
    const diameter_rule =
      body.diameter_rule !== undefined
        ? cleanOptionalText(body.diameter_rule, 120)
        : existing.diameter_rule;
    const note = body.note !== undefined ? cleanOptionalText(body.note, 255) : existing.note;
    const isArchived =
      body.archived !== undefined
        ? Boolean(body.archived)
        : Boolean(
            existing.archived === 1 ||
              existing.archived === true ||
              existing.archived === "t" ||
              existing.archived === "true",
          );

    await db
      .prepare(
        "UPDATE part_types SET name = ?, fields = ?, required_fields = ?, display_format = ?, length_rule = ?, diameter_rule = ?, note = ?, archived = ? WHERE project_id = ? AND id = ?",
      )
      .run(
        name,
        JSON.stringify(fields),
        JSON.stringify(required_fields),
        display_format,
        length_rule,
        diameter_rule,
        note,
        isArchived,
        projectId,
        id,
      );

    clearPartTypesCache(projectId);
    send(res, 200, {
      project_id: projectId,
      id,
      name,
      fields,
      required_fields,
      display_format,
      length_rule,
      diameter_rule,
      note,
      archived: isArchived,
    });
    return;
  }

  if (method === "DELETE" && pathname === "/api/part-types") {
    const db = await getDb(root);
    let projectId = url.searchParams.get("projectId") || url.searchParams.get("project_id");
    if (projectId) {
      projectId = Number(projectId);
    } else {
      const proj = await requireProject(db, req);
      projectId = proj.id;
    }
    const id = cleanText(url.searchParams.get("id"), "Class ID", 40).toLowerCase();
    const existing = await db
      .prepare("SELECT id FROM part_types WHERE project_id = ? AND id = ?")
      .get(projectId, id);
    if (!existing) {
      throw new HttpError(404, "Part type not found in this project");
    }
    // Soft-delete: mark archived = true to preserve historical rows (Zero Data-Loss Guarantee)
    await db
      .prepare("UPDATE part_types SET archived = ? WHERE project_id = ? AND id = ?")
      .run(true, projectId, id);
    clearPartTypesCache(projectId);
    send(res, 200, { ok: true, archived: true, id, project_id: projectId });
    return;
  }

  if (method === "GET" && pathname === "/api/export") {
    const db = await getDb(root);
    const idParam = url.searchParams.get("id");
    let project;
    if (idParam) {
      const id = Number(idParam);
      if (!Number.isInteger(id)) throw new HttpError(400, "Bad id");
      project = await db.prepare("SELECT id, name, folder FROM projects WHERE id = ?").get(id);
      if (!project) throw new HttpError(404, "Project not found");
    } else {
      project = await requireProject(db, req);
    }
    const resolvedFolder = path.resolve(root, project.folder);
    const error = folderError(resolvedFolder);
    if (error) throw new HttpError(400, error);

    const rawType = (
      url.searchParams.get("type") ??
      url.searchParams.get("export_type") ??
      url.searchParams.get("mode") ??
      "full_tar"
    )
      .trim()
      .toLowerCase();
    /** @type {"labels_only" | "full_tar"} */
    let exportType;
    if (rawType === "labels_only" || rawType === "labels") {
      exportType = "labels_only";
    } else if (rawType === "full_tar" || rawType === "full" || rawType === "tar") {
      exportType = "full_tar";
    } else {
      throw new HttpError(400, "Invalid export type; expected labels_only or full_tar");
    }

    const rawSplit =
      url.searchParams.get("split") ??
      url.searchParams.get("trainSplit") ??
      url.searchParams.get("train_split") ??
      "80";
    const parsedSplit = Number(rawSplit);
    if (!Number.isFinite(parsedSplit) || parsedSplit < 0 || parsedSplit > 100) {
      throw new HttpError(400, "Invalid train/val split; expected 0 to 100");
    }
    const trainSplitPct =
      parsedSplit > 0 && parsedSplit < 1 && String(rawSplit).includes(".")
        ? Math.round(parsedSplit * 100)
        : Math.round(parsedSplit);

    const rawFormat = (
      url.searchParams.get("format") ??
      url.searchParams.get("export_format") ??
      "yolo"
    )
      .trim()
      .toLowerCase();
    /** @type {"yolo" | "coco" | "dino"} */
    const exportFormat =
      rawFormat === "dino" || rawFormat === "catalogue"
        ? "dino"
        : rawFormat === "coco"
          ? "coco"
          : "yolo";

    const isSegmentationMode =
      rawFormat === "yolo-seg" ||
      rawFormat === "yolo_seg" ||
      rawFormat === "yoloseg" ||
      rawFormat === "seg" ||
      url.searchParams.get("seg") === "true" ||
      url.searchParams.get("segmentation") === "true";

    const rawScope = (
      url.searchParams.get("scope") ??
      url.searchParams.get("export_scope") ??
      "all"
    )
      .trim()
      .toLowerCase();
    /** @type {"all" | "approved"} */
    const exportScope = rawScope === "approved" ? "approved" : "all";

    const rawClassMode = (
      url.searchParams.get("class_mode") ??
      url.searchParams.get("classes") ??
      (exportFormat === "coco" || exportFormat === "yolo" ? "general" : "ic")
    )
      .trim()
      .toLowerCase();
    const classMode =
      exportFormat === "coco" ? "general" : rawClassMode === "ic" ? "ic" : "general";

    const customFileName = url.searchParams.has("filename")
      ? path.basename(url.searchParams.get("filename")).replace(/[^a-zA-Z0-9_.-]/g, "_")
      : null;

    scheduleClassesFileWrite(db, project.id, resolvedFolder);

    if (exportFormat === "dino") {
      await streamDinoCatalogueExport(
        req,
        res,
        db,
        project,
        resolvedFolder,
        exportScope,
        customFileName,
      );
    } else if (exportFormat === "coco") {
      await streamCocoExport(
        req,
        res,
        db,
        project,
        resolvedFolder,
        exportType,
        trainSplitPct,
        exportScope,
        classMode,
        customFileName,
      );
    } else {
      await streamYoloExport(
        req,
        res,
        db,
        project,
        resolvedFolder,
        exportType,
        trainSplitPct,
        exportScope,
        isSegmentationMode,
        classMode,
        customFileName,
      );
    }
    return;
  }

  if (pathname === "/api/image/crop-info" && method === "GET") {
    const db = await getDb(root);
    const project = await requireProject(db, req);
    const resolvedFolder = path.resolve(root, project.folder);
    const error = folderError(resolvedFolder);
    if (error) throw new HttpError(400, error);

    const name = url.searchParams.get("name") || "";
    const imageFull = resolveInside(resolvedFolder, name);
    if (!fs.existsSync(imageFull)) throw new HttpError(404, "Image not found");

    const originalsDir = path.join(resolvedFolder, ".originals");
    const origFull = path.join(originalsDir, name);
    const isCropped = fs.existsSync(origFull);

    const currentMeta = await sharp(imageFull).rotate().metadata();
    let originalMeta = null;
    if (isCropped) {
      originalMeta = await sharp(origFull).rotate().metadata();
    }

    send(res, 200, {
      isCropped,
      current: { width: currentMeta.width || 0, height: currentMeta.height || 0 },
      original: originalMeta
        ? { width: originalMeta.width || 0, height: originalMeta.height || 0 }
        : null,
    });
    return;
  }

  if (pathname === "/api/image/crop" && method === "POST") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    if (!user) throw new HttpError(401, "Sign in");

    const project = await requireProject(db, req);
    const resolvedFolder = path.resolve(root, project.folder);
    const error = folderError(resolvedFolder);
    if (error) throw new HttpError(400, error);

    const body = await readBody(req);
    const name = body.name || "";
    const imageFull = resolveInside(resolvedFolder, name);
    if (!fs.existsSync(imageFull) || !fs.statSync(imageFull).isFile()) {
      throw new HttpError(404, "Image not found");
    }

    const imgRow = await db
      .prepare("SELECT id, status FROM images WHERE project_id = ? AND file_path = ?")
      .get(project.id, name);
    if (imgRow && imgRow.status === "approved") {
      throw new HttpError(
        403,
        "Photo is approved and locked. Must be unlocked by an admin or reviewer to edit.",
      );
    }

    const rect = body.rect;
    if (!rect || typeof rect.width !== "number" || typeof rect.height !== "number") {
      throw new HttpError(400, "Missing or invalid crop rectangle");
    }

    // Inspect image metadata
    const meta = await sharp(imageFull).rotate().metadata();
    const origW = meta.width;
    const origH = meta.height;
    if (!origW || !origH) throw new HttpError(400, "Cannot read image dimensions");

    // Preserve untouched original in .originals folder for lossless reversibility
    const originalsDir = path.join(resolvedFolder, ".originals");
    const origFull = path.join(originalsDir, name);
    if (!fs.existsSync(origFull)) {
      fs.mkdirSync(path.dirname(origFull), { recursive: true });
      fs.copyFileSync(imageFull, origFull);
      const labelFile = labelFileFor(imageFull);
      if (fs.existsSync(labelFile)) {
        fs.copyFileSync(labelFile, `${origFull}.txt`);
      }
    }

    let left = Math.round(Number(rect.x) || 0);
    let top = Math.round(Number(rect.y) || 0);
    let width = Math.round(Number(rect.width));
    let height = Math.round(Number(rect.height));

    // Ensure snapped to multiple of 32 and clamped to bounds
    width = Math.floor(width / 32) * 32 || 32;
    height = Math.floor(height / 32) * 32 || 32;

    if (width > origW) width = Math.floor(origW / 32) * 32 || origW;
    if (height > origH) height = Math.floor(origH / 32) * 32 || origH;

    left = Math.max(0, Math.min(origW - width, left));
    top = Math.max(0, Math.min(origH - height, top));

    // Perform lossless crop with Sharp
    const ext = path.extname(imageFull).toLowerCase();
    let transformer = sharp(imageFull).rotate().extract({ left, top, width, height });

    if (ext === ".png") {
      transformer = transformer.png({ compressionLevel: 9 });
    } else if (ext === ".webp") {
      transformer = transformer.webp({ lossless: true, quality: 100 });
    } else if (ext === ".tif" || ext === ".tiff") {
      transformer = transformer.tiff({ compression: "deflate" });
    } else {
      transformer = transformer.jpeg({
        quality: 100,
        chromaSubsampling: "4:4:4",
        trellisQuantisation: false,
        overshootDeringing: false,
        optimizeScans: false,
      });
    }

    const tmpPath = `${imageFull}.crop.tmp`;
    await transformer.toFile(tmpPath);
    fs.renameSync(tmpPath, imageFull);

    // Save crop metadata
    const metaPath = `${origFull}.meta.json`;
    fs.writeFileSync(
      metaPath,
      JSON.stringify(
        {
          cropX: left,
          cropY: top,
          cropW: width,
          cropH: height,
          origW,
          origH,
          croppedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );

    // Remap existing labels if any
    const labelFile = labelFileFor(imageFull);
    let remappedBoxes = [];
    if (fs.existsSync(labelFile)) {
      const existingBoxes = readBoxes(labelFile);
      const r6 = (n) => Math.round(n * 1e6) / 1e6;
      remappedBoxes = existingBoxes
        .map((box) => {
          const bMinX = (box.x - box.w / 2) * origW;
          const bMaxX = (box.x + box.w / 2) * origW;
          const bMinY = (box.y - box.h / 2) * origH;
          const bMaxY = (box.y + box.h / 2) * origH;

          if (bMaxX <= left || bMinX >= left + width || bMinY <= top || bMinY >= top + height) {
            return null;
          }

          const newMinX = Math.max(0, bMinX - left);
          const newMaxX = Math.min(width, bMaxX - left);
          const newMinY = Math.max(0, bMinY - top);
          const newMaxY = Math.min(height, bMaxY - top);

          if (newMaxX - newMinX < 2 || newMaxY - newMinY < 2) return null;

          const newW = (newMaxX - newMinX) / width;
          const newH = (newMaxY - newMinY) / height;
          const newX = (newMinX + newMaxX) / (2 * width);
          const newY = (newMinY + newMaxY) / (2 * height);

          let newPoints;
          if (Array.isArray(box.points) && box.points.length >= 3) {
            newPoints = box.points.map(([px, py]) => [
              clamp(r6((px * origW - left) / width)),
              clamp(r6((py * origH - top) / height)),
            ]);
          }

          return {
            classId: box.classId,
            x: clamp(r6(newX)),
            y: clamp(r6(newY)),
            w: clamp(r6(newW)),
            h: clamp(r6(newH)),
            points: newPoints,
          };
        })
        .filter(Boolean);

      const lines = remappedBoxes.map(formatBoxLine);
      fs.writeFileSync(labelFile, lines.length ? `${lines.join("\n")}\n` : "");
    }

    send(res, 200, {
      ok: true,
      width,
      height,
      boxes: remappedBoxes,
    });
    return;
  }

  if (pathname === "/api/image/uncrop" && method === "POST") {
    const db = await getDb(root);
    const user = await currentUser(db, req);
    if (!user) throw new HttpError(401, "Sign in");

    const project = await requireProject(db, req);
    const resolvedFolder = path.resolve(root, project.folder);
    const error = folderError(resolvedFolder);
    if (error) throw new HttpError(400, error);

    const body = await readBody(req);
    const name = body.name || "";
    const imageFull = resolveInside(resolvedFolder, name);

    const imgRow = await db
      .prepare("SELECT id, status FROM images WHERE project_id = ? AND file_path = ?")
      .get(project.id, name);
    if (imgRow && imgRow.status === "approved") {
      throw new HttpError(
        403,
        "Photo is approved and locked. Must be unlocked by an admin or reviewer to edit.",
      );
    }

    const originalsDir = path.join(resolvedFolder, ".originals");
    const origFull = path.join(originalsDir, name);
    let restoredBoxes = [];

    if (fs.existsSync(origFull)) {
      fs.copyFileSync(origFull, imageFull);
      fs.unlinkSync(origFull);

      const origTxt = `${origFull}.txt`;
      const labelFile = labelFileFor(imageFull);
      if (fs.existsSync(origTxt)) {
        fs.copyFileSync(origTxt, labelFile);
        fs.unlinkSync(origTxt);
      }
      if (fs.existsSync(labelFile)) {
        restoredBoxes = readBoxes(labelFile);
      }

      const metaPath = `${origFull}.meta.json`;
      if (fs.existsSync(metaPath)) {
        fs.unlinkSync(metaPath);
      }
    }

    send(res, 200, { ok: true, boxes: restoredBoxes });
    return;
  }

  const thumbMatch = pathname.match(/^\/api\/thumb\/(\d+)\/(.+)$/);
  if (method === "GET" && thumbMatch) {
    const project = await requireProject(db, req);
    const requestedId = Number(thumbMatch[1]);
    if (Number(project.id) !== requestedId) throw new HttpError(404, "Image not found");
    let filename;
    try {
      filename = thumbMatch[2]
        .split("/")
        .map((part) => decodeURIComponent(part))
        .join("/");
    } catch {
      throw new HttpError(400, "Bad image name");
    }
    const dest = await ensureThumb(project.id, filename, { root, db });
    const stat = await fs.promises.stat(dest);
    res.statusCode = 200;
    res.setHeader("content-type", "image/jpeg");
    res.setHeader("content-length", String(stat.size));
    res.setHeader("cache-control", "public, max-age=31536000, immutable");
    const stream = fs.createReadStream(dest);
    stream.on("error", () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
    res.on("close", () => {
      stream.destroy();
    });
    stream.pipe(res);
    return;
  }

  if (pathname === "/api/label" || pathname === "/api/image") {
    const db = await getDb(root);
    const project = await requireProject(db, req);
    const resolvedFolder = path.resolve(root, project.folder);
    const error = folderError(resolvedFolder);
    if (error) throw new HttpError(400, error);
    const name = url.searchParams.get("name") || "";
    const imageFull = resolveInside(resolvedFolder, name);
    if (!fs.existsSync(imageFull) || !fs.statSync(imageFull).isFile()) {
      throw new HttpError(404, "Image not found");
    }
    if (!IMAGE_EXT.has(path.extname(imageFull).toLowerCase())) {
      throw new HttpError(400, "Not an image");
    }

    if (method === "GET" && pathname === "/api/label") {
      send(res, 200, { boxes: readBoxes(labelFileFor(imageFull)) });
      return;
    }

    if (method === "PUT" && pathname === "/api/label") {
      const user = await currentUser(db, req);
      if (!user) throw new HttpError(401, "Sign in");
      const imgRow = await db
        .prepare("SELECT id, status FROM images WHERE project_id = ? AND file_path = ?")
        .get(project.id, name);
      if (imgRow && imgRow.status === "approved") {
        throw new HttpError(
          403,
          "Photo is approved and locked. Must be unlocked by an admin or reviewer to edit.",
        );
      }
      const body = await readBody(req);
      const boxes = cleanBoxes(body.boxes);
      await claimForWrite(db, project.id, name, user.username);
      const lines = boxes.map(formatBoxLine);
      fs.writeFileSync(labelFileFor(imageFull), lines.length ? `${lines.join("\n")}\n` : "");
      await db
        .prepare(`
        UPDATE images
        SET 
          status = 'completed',
          owner = ?,
          locked_by = NULL,
          locked_at = NULL,
          completed_at = CURRENT_TIMESTAMP
        WHERE project_id = ? AND file_path = ?
      `)
        .run(user.username, project.id, name);
      await db
        .prepare(`
        INSERT INTO image_claims (project_id, rel_path, claimed_by, claimed_at, status, completed_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'complete', CURRENT_TIMESTAMP)
        ON CONFLICT(project_id, rel_path) DO UPDATE SET
          claimed_by = excluded.claimed_by,
          status = 'complete',
          completed_at = excluded.completed_at
      `)
        .run(project.id, name, user.username);
      send(res, 200, { ok: true, boxes });
      return;
    }

    if (method === "GET" && pathname === "/api/image") {
      const types = {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".bmp": "image/bmp",
        ".tif": "image/tiff",
        ".tiff": "image/tiff",
      };
      const ext = path.extname(imageFull).toLowerCase();
      const stat = await fs.promises.stat(imageFull);
      res.statusCode = 200;
      res.setHeader("content-type", types[ext] || "application/octet-stream");
      res.setHeader("content-length", String(stat.size));
      res.setHeader("cache-control", "no-store");
      const stream = fs.createReadStream(imageFull);
      stream.on("error", () => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
      res.on("close", () => {
        stream.destroy();
      });
      stream.pipe(res);
      return;
    }
  }

  send(res, 404, { error: "Not found" });
}

let activeViteServer = null;

export function restartViteServer() {
  if (activeViteServer && typeof activeViteServer.restart === "function") {
    return activeViteServer.restart(true);
  }
  return null;
}

export function labellingApiPlugin() {
  return {
    name: "labelling-api",
    configureServer(server) {
      activeViteServer = server;
      mount(server);
    },
    configurePreviewServer(server) {
      activeViteServer = server;
      mount(server);
    },
  };
}

/**
 * @param {import("vite").ViteDevServer} server
 */
function mount(server) {
  server.middlewares.use((req, res, next) => {
    const raw = req.url || "/";
    let url;
    try {
      url = new URL(raw, "http://127.0.0.1");
    } catch {
      next();
      return;
    }
    if (url.pathname.startsWith("/ort-wasm/")) {
      const fileName = path.basename(url.pathname);
      const distDir = path.resolve(server.config.root, "node_modules", "onnxruntime-web", "dist");
      const filePath = path.join(distDir, fileName);
      if (
        filePath.startsWith(distDir) &&
        fs.existsSync(filePath) &&
        fs.statSync(filePath).isFile()
      ) {
        const stat = fs.statSync(filePath);
        const ext = path.extname(fileName).toLowerCase();
        const mime =
          ext === ".wasm"
            ? "application/wasm"
            : ext === ".mjs" || ext === ".js"
              ? "text/javascript; charset=utf-8"
              : "application/octet-stream";
        res.statusCode = 200;
        res.setHeader("Content-Type", mime);
        res.setHeader("Content-Length", String(stat.size));
        res.setHeader("Cache-Control", "public, max-age=3600");
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }
    if (url.pathname.startsWith("/models/")) {
      (async () => {
        try {
          const db = await getDb(server.config.root);
          const samEnabled = (await getSystemSetting(db, "sam2_enabled", "1")) !== "0";
          if (!samEnabled) {
            res.statusCode = 403;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "AI Models are currently disabled by administrator" }));
            return;
          }
          const requestedName = path.basename(url.pathname);
          const modelsDir = path.resolve(server.config.root, "public", "models");
          const aliasMap = {
            "image_encoder.onnx": "sam2_hiera_tiny_encoder.onnx",
            "mask_decoder.onnx": "sam2_hiera_tiny_decoder.onnx",
          };
          let candidatePath = path.join(modelsDir, requestedName);
          if (!fs.existsSync(candidatePath) && aliasMap[requestedName]) {
            candidatePath = path.join(modelsDir, aliasMap[requestedName]);
          }
          if (
            candidatePath.startsWith(modelsDir) &&
            fs.existsSync(candidatePath) &&
            fs.statSync(candidatePath).isFile()
          ) {
            const stat = fs.statSync(candidatePath);
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/octet-stream");
            res.setHeader("Content-Length", String(stat.size));
            res.setHeader("Cache-Control", "public, max-age=3600");
            fs.createReadStream(candidatePath).pipe(res);
            return;
          }
          res.statusCode = 404;
          res.end("Not Found");
        } catch (err) {
          next(err);
        }
      })();
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      next();
      return;
    }
    handle(req, res, url, server.config.root).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      const message = err instanceof Error ? err.message : "Server error";
      if (status === 500) console.error("[label-api]", err);
      if (!res.headersSent) send(res, status, { error: message });
    });
  });
}
