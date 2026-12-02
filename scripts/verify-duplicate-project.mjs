/**
 * Duplicate a project copies classes and part types only.
 * Uses a transaction on the local database and rolls it back.
 * Run with: node scripts/verify-duplicate-project.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { getConnectionString, translateSqlAndParams } from "./db.mjs";
import { duplicateProject } from "./labelling-api.mjs";

console.log("=== Verifying project duplicate (classes only, no images) ===");

const root = process.cwd();
const token = `verify-duplicate-${Date.now()}`;
const sourceFolder = `${token}/source`;
const targetFolder = `D:/photos/${token}`;

/**
 * @param {import("pg").PoolClient} client
 */
function wrapDb(client) {
  return {
    /**
     * @param {string} sql
     */
    prepare(sql) {
      return {
        /** @param {...unknown} args */
        async get(...args) {
          const runSql = withProjectReturning(sql);
          const translated = translateSqlAndParams(runSql, args);
          const res = await client.query(translated.sql, translated.values);
          return res.rows[0];
        },
        /** @param {...unknown} args */
        async all(...args) {
          const translated = translateSqlAndParams(sql, args);
          const res = await client.query(translated.sql, translated.values);
          return res.rows;
        },
        /** @param {...unknown} args */
        async run(...args) {
          const runSql = withProjectReturning(sql);
          const translated = translateSqlAndParams(runSql, args);
          const res = await client.query(translated.sql, translated.values);
          const lastInsertRowid =
            res.rows[0]?.id !== undefined ? Number(res.rows[0].id) : undefined;
          return { changes: res.rowCount ?? 0, lastInsertRowid };
        },
      };
    },
    /**
     * Join the caller's transaction. A failed duplicate rolls back to this savepoint.
     * @param {(...args: unknown[]) => Promise<unknown>} fn
     */
    transaction(fn) {
      return async (...args) => {
        await client.query("SAVEPOINT dup_project");
        try {
          const result = await fn(...args);
          await client.query("RELEASE SAVEPOINT dup_project");
          return result;
        } catch (err) {
          await client.query("ROLLBACK TO SAVEPOINT dup_project");
          await client.query("RELEASE SAVEPOINT dup_project");
          throw err;
        }
      };
    },
  };
}

/**
 * Match the API adapter: project inserts return the new id.
 * @param {string} sql
 */
function withProjectReturning(sql) {
  if (/^\s*INSERT\s+INTO\s+projects\b/i.test(sql) && !/\bRETURNING\b/i.test(sql)) {
    return `${sql} RETURNING id`;
  }
  return sql;
}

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
 * Remove a verify project if a commit escaped the rollback.
 * Never deletes a project that holds completed or approved images.
 * @param {import("pg").PoolClient} client
 */
async function cleanupStrays(client) {
  const stray = await client.query("SELECT id, folder FROM projects WHERE folder LIKE $1", [
    `%${token}%`,
  ]);
  for (const row of stray.rows) {
    const held = await client.query(
      `SELECT COUNT(*) AS n FROM images
       WHERE project_id = $1 AND status IN ('completed', 'approved')`,
      [row.id],
    );
    if (Number(held.rows[0].n) > 0) {
      throw new Error(`Refusing to clean project ${row.id}: it has completed images`);
    }
    await client.query("DELETE FROM image_claims WHERE project_id = $1", [row.id]);
    await client.query("DELETE FROM images WHERE project_id = $1", [row.id]);
    await client.query("DELETE FROM classes WHERE project_id = $1", [row.id]);
    await client.query("DELETE FROM part_types WHERE project_id = $1", [row.id]);
    await client.query("DELETE FROM projects WHERE id = $1", [row.id]);
  }
}

const pool = new pg.Pool({ connectionString: getConnectionString(root), max: 1 });
const client = await pool.connect();
let rolledBack = false;

try {
  await client.query("BEGIN");
  await client.query("SET LOCAL statement_timeout = '20s'");

  console.log("1. Rejecting a blank name, a blank path, and a missing source...");
  const db = wrapDb(client);
  await expectError(
    () => duplicateProject(db, root, 1, "   ", targetFolder),
    400,
    /Project name is required/,
  );
  await expectError(
    () => duplicateProject(db, root, 1, "Bench copy", "  "),
    400,
    /Base path is required/,
  );
  await expectError(
    () => duplicateProject(db, root, 1, "Bench copy", ""),
    400,
    /Base path is required/,
  );
  await expectError(
    () => duplicateProject(db, root, 999999999, "Bench copy", targetFolder),
    404,
    /Project not found/,
  );

  const source = await client.query(
    "INSERT INTO projects (name, folder, created_at) VALUES ($1, $2, $3) RETURNING id, name, folder",
    [`${token} source`, sourceFolder, "2026-01-01T00:00:00.000Z"],
  );
  const sourceId = Number(source.rows[0].id);

  await client.query(
    `INSERT INTO classes (
       project_id, id, ic, des, color, part_type,
       thread, length_mm, head_type, af_mm, height_mm,
       od_mm, id_mm, thickness_mm, width_mm, note, dimensions,
       dim1_name, dim1_mm, dim2_name, dim2_mm, dim3_name, dim3_mm
     ) VALUES (
       $1, 0, 'HX-M8', 'Hex bolt M8', '#d7263d', 'bolt',
       'M8', 40, 'hex', 13, 5.5,
       NULL, NULL, NULL, NULL, 'pack of 10', NULL,
       'length', 40, 'af', 13, NULL, NULL
     )`,
    [sourceId],
  );
  await client.query(
    `INSERT INTO classes (
       project_id, id, ic, des, color, part_type,
       thread, length_mm, head_type, af_mm, height_mm,
       od_mm, id_mm, thickness_mm, width_mm, note, dimensions,
       dim1_name, dim1_mm, dim2_name, dim2_mm, dim3_name, dim3_mm
     ) VALUES (
       $1, 4, 'WSH-M8', 'Flat washer M8', '#2c6fbb', 'washer',
       NULL, NULL, NULL, NULL, NULL,
       16, 8.5, 1.5, NULL, NULL, NULL,
       'od', 16, 'id', 8.5, 'thickness', 1.5
     )`,
    [sourceId],
  );
  await client.query(
    `INSERT INTO part_types (
       project_id, id, name, fields, required_fields, display_format,
       length_rule, diameter_rule, note, archived, created_at
     ) VALUES
     ($1, 'bolt', 'Bolt', $2, $3, '{thread}x{length_mm}', 'length_mm', 'thread', 'zinc plated', false, '2026-01-01T00:00:00.000Z'),
     ($1, 'washer', 'Washer', $4, $5, '{od_mm}x{id_mm}', NULL, 'od_mm', NULL, true, '2026-01-02T00:00:00.000Z')`,
    [
      sourceId,
      JSON.stringify(["thread", "length_mm", "af_mm"]),
      JSON.stringify(["thread", "length_mm"]),
      JSON.stringify(["od_mm", "id_mm", "thickness_mm"]),
      JSON.stringify(["od_mm"]),
    ],
  );
  await client.query(
    "INSERT INTO images (project_id, file_path, name, status) VALUES ($1, 'a.jpg', 'a.jpg', 'completed'), ($1, 'b.jpg', 'b.jpg', 'approved')",
    [sourceId],
  );
  await client.query(
    "INSERT INTO image_claims (project_id, rel_path, status) VALUES ($1, 'a.jpg', 'complete')",
    [sourceId],
  );

  const beforeClasses = (
    await client.query("SELECT * FROM classes WHERE project_id = $1 ORDER BY id", [sourceId])
  ).rows;
  const beforeTypes = (
    await client.query("SELECT * FROM part_types WHERE project_id = $1 ORDER BY id", [sourceId])
  ).rows;
  const beforeImages = (
    await client.query("SELECT * FROM images WHERE project_id = $1 ORDER BY id", [sourceId])
  ).rows;
  const otherClasses = (
    await client.query(
      "SELECT project_id, COUNT(*) AS n FROM classes WHERE project_id <> $1 GROUP BY project_id ORDER BY project_id",
      [sourceId],
    )
  ).rows;
  const otherImages = (
    await client.query(
      "SELECT project_id, COUNT(*) AS n FROM images WHERE project_id <> $1 GROUP BY project_id ORDER BY project_id",
      [sourceId],
    )
  ).rows;

  await expectError(
    () => duplicateProject(db, root, sourceId, "Other", sourceFolder),
    409,
    /That folder is already a project/,
  );

  console.log("2. Copying classes and part types onto a new path...");
  const created = await duplicateProject(
    db,
    root,
    sourceId,
    " Bench copy ",
    `D:\\photos\\${token}`,
  );
  assert.equal(created.name, "Bench copy");
  assert.equal(created.folder, targetFolder);
  assert.notEqual(created.id, sourceId);
  assert.equal(
    fs.existsSync(path.resolve(root, created.folder)),
    false,
    "folder must not be created",
  );

  const copiedClasses = (
    await client.query("SELECT * FROM classes WHERE project_id = $1 ORDER BY id", [created.id])
  ).rows;
  assert.deepEqual(
    copiedClasses.map((row) => row.id),
    [0, 4],
    "class indices stay anchored to the source kit",
  );
  assert.equal(copiedClasses.length, beforeClasses.length);
  for (let i = 0; i < copiedClasses.length; i += 1) {
    const copied = { ...copiedClasses[i] };
    const sourceRow = { ...beforeClasses[i] };
    assert.equal(copied.project_id, created.id);
    delete copied.project_id;
    delete sourceRow.project_id;
    assert.deepEqual(copied, sourceRow);
  }

  const copiedTypes = (
    await client.query("SELECT * FROM part_types WHERE project_id = $1 ORDER BY id", [created.id])
  ).rows;
  assert.equal(copiedTypes.length, beforeTypes.length);
  for (let i = 0; i < copiedTypes.length; i += 1) {
    const copied = { ...copiedTypes[i] };
    const sourceRow = { ...beforeTypes[i] };
    assert.equal(copied.project_id, created.id);
    assert.equal(copied.id, sourceRow.id);
    delete copied.project_id;
    delete sourceRow.project_id;
    assert.deepEqual(copied, sourceRow);
  }
  assert.equal(copiedTypes.find((row) => row.id === "washer").archived, true);
  assert.equal(copiedTypes.find((row) => row.id === "bolt").note, "zinc plated");
  assert.equal(copiedClasses.find((row) => row.ic === "HX-M8").note, "pack of 10");
  assert.equal(copiedClasses.find((row) => row.ic === "HX-M8").length_mm, 40);
  assert.equal(copiedClasses.find((row) => row.ic === "WSH-M8").od_mm, 16);

  const copiedImages = await client.query(
    "SELECT COUNT(*) AS n FROM images WHERE project_id = $1",
    [created.id],
  );
  const copiedClaims = await client.query(
    "SELECT COUNT(*) AS n FROM image_claims WHERE project_id = $1",
    [created.id],
  );
  assert.equal(Number(copiedImages.rows[0].n), 0);
  assert.equal(Number(copiedClaims.rows[0].n), 0);

  console.log("3. Checking the source project is unchanged...");
  const sourceAfter = await client.query("SELECT id, name, folder FROM projects WHERE id = $1", [
    sourceId,
  ]);
  assert.deepEqual(sourceAfter.rows[0], source.rows[0]);
  const classesAfter = (
    await client.query("SELECT * FROM classes WHERE project_id = $1 ORDER BY id", [sourceId])
  ).rows;
  const typesAfter = (
    await client.query("SELECT * FROM part_types WHERE project_id = $1 ORDER BY id", [sourceId])
  ).rows;
  const imagesAfter = (
    await client.query("SELECT * FROM images WHERE project_id = $1 ORDER BY id", [sourceId])
  ).rows;
  assert.deepEqual(classesAfter, beforeClasses);
  assert.deepEqual(typesAfter, beforeTypes);
  assert.deepEqual(imagesAfter, beforeImages);
  assert.equal(
    (
      await client.query(
        "SELECT status FROM images WHERE project_id = $1 AND file_path = 'b.jpg'",
        [sourceId],
      )
    ).rows[0].status,
    "approved",
  );
  const otherClassesAfter = (
    await client.query(
      "SELECT project_id, COUNT(*) AS n FROM classes WHERE project_id <> $1 AND project_id <> $2 GROUP BY project_id ORDER BY project_id",
      [sourceId, created.id],
    )
  ).rows;
  const otherImagesAfter = (
    await client.query(
      "SELECT project_id, COUNT(*) AS n FROM images WHERE project_id <> $1 AND project_id <> $2 GROUP BY project_id ORDER BY project_id",
      [sourceId, created.id],
    )
  ).rows;
  assert.deepEqual(otherClassesAfter, otherClasses);
  assert.deepEqual(otherImagesAfter, otherImages);

  console.log("4. Rejecting a second project on the same folder...");
  await expectError(
    () => duplicateProject(db, root, sourceId, "Bench copy again", `D:\\photos\\${token}`),
    409,
    /That folder is already a project/,
  );
  const projectCount = await client.query(
    "SELECT COUNT(*) AS n FROM projects WHERE folder LIKE $1",
    [`%${token}%`],
  );
  assert.equal(Number(projectCount.rows[0].n), 2);

  await client.query("ROLLBACK");
  rolledBack = true;
  const leftover = await client.query("SELECT id FROM projects WHERE folder LIKE $1", [
    `%${token}%`,
  ]);
  assert.equal(leftover.rows.length, 0, "rollback must leave the database unchanged");
  console.log("✓ Duplicate copies classes and part types, leaves images and the source alone.");
} catch (err) {
  if (!rolledBack) {
    try {
      await client.query("ROLLBACK");
      rolledBack = true;
    } catch {
      /* connection may already be closed */
    }
  }
  throw err;
} finally {
  try {
    if (!rolledBack) await client.query("ROLLBACK");
  } catch {
    /* already rolled back */
  }
  try {
    await cleanupStrays(client);
  } catch (err) {
    console.error(err);
  }
  client.release();
  await pool.end();
}
