/**
 * Project rename keeps the folder path. Dimension migration skips filled rows.
 * Uses the Postgres pool inside a transaction and rolls it back.
 * Run with: node scripts/verify-project-rename.mjs
 */
import assert from "node:assert/strict";
import pg from "pg";
import { PostgresDatabase, getConnectionString } from "./db.mjs";
import { renameProject } from "./labelling-api.mjs";
import { migrateDatabaseDimensions } from "./migrate-dimensions.mjs";

console.log("=== Verifying project rename and dimension migration guard (Postgres) ===");

const token = `verify-rename-${Date.now()}`;
const folder = `${token}/photos`;
const pool = new pg.Pool({
  connectionString: getConnectionString(process.cwd()),
  max: 1,
});
const db = new PostgresDatabase(pool);

/**
 * @param {() => Promise<unknown>} fn
 * @param {number} status
 * @param {RegExp} pattern
 */
async function expectError(fn, status, pattern) {
  try {
    await fn();
  } catch (err) {
    assert.equal(err.status, status, err.message);
    assert.match(err.message, pattern);
    return;
  }
  assert.fail(`expected ${status} ${pattern}`);
}

/**
 * @param {string} sql
 */
async function scalar(sql) {
  const row = await db.prepare(sql).get();
  return Number(row.n);
}

let rolledBack = false;
const flagBefore = await db
  .prepare("SELECT value FROM system_settings WHERE key = ?")
  .get("dimensions_migrated");
const projectsBefore = await scalar("SELECT COUNT(*) AS n FROM projects");
const classesBefore = await scalar("SELECT COUNT(*) AS n FROM classes");
const imagesBefore = await scalar("SELECT COUNT(*) AS n FROM images");

try {
  try {
    // transaction() returns a function. Call it so BEGIN actually runs.
    const run = db.transaction(async () => {
      await db.exec("SET LOCAL statement_timeout = '20s'");
      const created = await db
        .prepare("INSERT INTO projects (name, folder, created_at) VALUES (?, ?, ?)")
        .run(`${token} source`, folder, new Date().toISOString());
      const projectId = Number(created.lastInsertRowid);

      await db
        .prepare("INSERT INTO images (project_id, file_path, name, status) VALUES (?, ?, ?, ?)")
        .run(projectId, "a.jpg", "a.jpg", "completed");

      await db
        .prepare(
          `INSERT INTO classes (project_id, id, ic, des, part_type, thread, length_mm, dimensions)
           VALUES (?, 0, 'HX-M8', 'Hex bolt', 'bolt', 'M8', 40, 'KEEP ME')`,
        )
        .run(projectId);
      await db
        .prepare(
          `INSERT INTO classes (project_id, id, ic, des, part_type, dimensions)
           VALUES (?, 1, 'IC-BOLT', 'Hex Bolt', 'bolt', 'Bolt: 16 × 6 mm')`,
        )
        .run(projectId);

      console.log("1. Rejecting a blank name and a missing project...");
      await expectError(() => renameProject(db, projectId, "   "), 400, /Project name is required/);
      await expectError(() => renameProject(db, 999999999, "Unused"), 404, /Project not found/);

      console.log("2. Renaming the project without changing its folder...");
      const renamed = await renameProject(db, projectId, " Bench renamed ");
      assert.equal(renamed.name, "Bench renamed");
      assert.equal(renamed.folder, folder);
      assert.equal(renamed.id, projectId);

      const stored = await db
        .prepare("SELECT name, folder FROM projects WHERE id = ?")
        .get(projectId);
      assert.equal(stored.name, "Bench renamed");
      assert.equal(stored.folder, folder);
      const images = await db
        .prepare("SELECT COUNT(*) AS n FROM images WHERE project_id = ?")
        .get(projectId);
      assert.equal(Number(images.n), 1);
      const completed = await db
        .prepare("SELECT status FROM images WHERE project_id = ? AND file_path = ?")
        .get(projectId, "a.jpg");
      assert.equal(completed.status, "completed");

      console.log("3. Skipping classes that already have structured dimensions...");
      const beforeStructured = await db
        .prepare(
          "SELECT thread, length_mm, dimensions FROM classes WHERE project_id = ? AND id = 0",
        )
        .get(projectId);
      const stats = await migrateDatabaseDimensions(db, "Rename-verify", false);
      const structured = await db
        .prepare(
          "SELECT thread, length_mm, dimensions FROM classes WHERE project_id = ? AND id = 0",
        )
        .get(projectId);
      const legacy = await db
        .prepare(
          "SELECT thread, length_mm, head_type, dimensions FROM classes WHERE project_id = ? AND id = 1",
        )
        .get(projectId);
      assert.deepEqual(structured, beforeStructured);
      assert.equal(structured.dimensions, "KEEP ME");
      assert.equal(structured.thread, "M8");
      assert.equal(structured.length_mm, 40);
      assert.equal(legacy.thread, "M6");
      assert.equal(legacy.length_mm, 16);
      assert.equal(legacy.head_type, "Hex");
      assert.equal(legacy.dimensions, "M6x16 Hex");
      assert.ok(stats.total >= 2);
      assert.equal(stats.migratedCount, 1);

      throw Object.assign(new Error("rollback verification transaction"), {
        code: "ROLLBACK_TEST",
      });
    });
    await run();
  } catch (err) {
    if (err.code !== "ROLLBACK_TEST") throw err;
    rolledBack = true;
  } finally {
    if (!rolledBack) {
      try {
        const stray = await db.prepare("SELECT id FROM projects WHERE folder = ?").get(folder);
        if (stray) {
          const held = await db
            .prepare(
              `SELECT COUNT(*) AS n FROM images
               WHERE project_id = ? AND status IN ('completed', 'approved')`,
            )
            .get(stray.id);
          if (Number(held.n) > 0) {
            console.error(`Refusing to clean project ${stray.id}: it has completed images`);
          } else {
            await db.prepare("DELETE FROM images WHERE project_id = ?").run(stray.id);
            await db.prepare("DELETE FROM classes WHERE project_id = ?").run(stray.id);
            await db.prepare("DELETE FROM projects WHERE id = ?").run(stray.id);
          }
        }
      } catch (cleanupErr) {
        console.error(cleanupErr);
      }
    }
    const leftover = await db.prepare("SELECT id FROM projects WHERE folder = ?").get(folder);
    assert.equal(leftover, undefined, "rollback must leave the database unchanged");
    const flagAfter = await db
      .prepare("SELECT value FROM system_settings WHERE key = ?")
      .get("dimensions_migrated");
    assert.equal(flagAfter?.value ?? null, flagBefore?.value ?? null);
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM projects"), projectsBefore);
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM classes"), classesBefore);
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM images"), imagesBefore);
  }
  assert.equal(rolledBack, true, "verification transaction must roll back");
} finally {
  await pool.end();
}

console.log("✓ Rename updates the name only. Structured classes are left unchanged.");
