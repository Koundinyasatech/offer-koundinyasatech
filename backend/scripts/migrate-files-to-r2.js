#!/usr/bin/env node
/*
 * Move employee files from MongoDB (EmployeeFiles.Data) to Cloudflare R2.
 *
 * Safe by design:
 *   • Default mode is a DRY RUN — it only reads and reports. Nothing is written anywhere.
 *   • --execute  first backs up every pending blob to disk (+ sha256 manifest), then uploads
 *                each file to R2, checks the stored size + sha256, and only then records
 *                StorageKey on the document. It NEVER deletes or changes `Data`.
 *   • It is re-runnable: files already in R2 are detected and skipped, documents that already
 *     have a StorageKey are ignored, backups already on disk are reused.
 *   • --verify   read-only check that every migrated file exists in R2 with the right size
 *                (add --deep to download each one and compare its sha256).
 *   • --purge    the only destructive step: removes `Data` from documents whose R2 copy is
 *                proven identical (deep sha256) AND whose local backup file matches. Asks you
 *                to type a confirmation phrase first.
 *
 * Usage (from the backend folder):
 *   node scripts/migrate-files-to-r2.js                    dry run
 *   node scripts/migrate-files-to-r2.js --execute          back up + migrate
 *   node scripts/migrate-files-to-r2.js --execute --limit 1    try a single file first
 *   node scripts/migrate-files-to-r2.js --verify --deep
 *   node scripts/migrate-files-to-r2.js --purge
 *
 * Options: --limit N   --backup-dir <path>   --db <database name>   --help
 (without --db the database named in MONGO_URI is used; the script prints which one before doing anything)
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline");

const BACKEND_DIR = path.join(__dirname, "..");
const DEFAULT_BACKUP_DIR = path.join(BACKEND_DIR, "backups", "EmployeeFiles");
const PURGE_PHRASE = "DELETE LOCAL BLOBS";

const mb = (n) => `${((n || 0) / 1048576).toFixed(2)} MB`;
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/* BSON Binary (native driver) or Buffer → exact Buffer. Never uses the whole underlying pool. */
const toBuffer = (bin) => {
  if (!bin) return Buffer.alloc(0);
  if (Buffer.isBuffer(bin)) return bin;
  const bytes = typeof bin.value === "function" ? bin.value() : bin.buffer;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const len = typeof bin.length === "function" ? bin.length() : view.length;
  return Buffer.from(view.buffer, view.byteOffset, Math.min(len, view.length));
};

const writeAtomic = (file, buf) => {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
};

const parseArgs = (argv) => {
  const opts = { mode: "dry-run", deep: false, limit: 0, backupDir: DEFAULT_BACKUP_DIR, db: undefined, help: false };
  const modes = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--execute") modes.push("execute");
    else if (a === "--verify") modes.push("verify");
    else if (a === "--purge") modes.push("purge");
    else if (a === "--dry-run") modes.push("dry-run");
    else if (a === "--deep") opts.deep = true;
    else if (a === "--limit") opts.limit = Number(argv[++i]);
    else if (a === "--backup-dir") opts.backupDir = path.resolve(argv[++i]);
    else if (a === "--db") opts.db = argv[++i];
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (modes.length > 1) throw new Error(`Choose only one mode (got: ${modes.join(", ")})`);
  if (modes.length === 1) opts.mode = modes[0];
  if (!Number.isInteger(opts.limit) || opts.limit < 0) throw new Error("--limit must be a positive whole number");
  return opts;
};

const defaultPrompt = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });

/* ── queries (sizes are computed inside MongoDB, so no blob is transferred just to list) ── */

const listPending = (collection, limit) =>
  collection
    .aggregate([
      { $match: { Data: { $exists: true }, StorageKey: { $exists: false } } },
      { $project: { Empid: 1, ActualfileName: 1, size: { $binarySize: "$Data" } } },
      { $sort: { _id: 1 } },
      ...(limit ? [{ $limit: limit }] : []),
    ])
    .toArray();

const listMigrated = (collection) =>
  collection
    .aggregate([
      { $match: { StorageKey: { $exists: true } } },
      { $project: { Empid: 1, StorageKey: 1, Size: 1, Sha256: 1, inlineSize: { $binarySize: "$Data" } } },
      { $sort: { _id: 1 } },
    ])
    .toArray();

const fetchBlob = async (collection, _id) => {
  const doc = await collection.findOne({ _id }, { projection: { Data: 1 } });
  return toBuffer(doc?.Data);
};

/* ═══════════════════════════ modes ═══════════════════════════ */

const dryRun = async ({ collection, storage, opts, log }) => {
  log("MODE: DRY RUN — nothing will be written to MongoDB, R2 or disk.\n");
  const items = await listPending(collection, opts.limit);
  const total = items.reduce((s, i) => s + (i.size || 0), 0);

  log(`Files still stored inside MongoDB (no StorageKey yet): ${items.length}`);
  log(`Total size to move: ${mb(total)}`);
  if (items.length) {
    const biggest = [...items].sort((a, b) => b.size - a.size).slice(0, 5);
    log("Largest:");
    biggest.forEach((i) => log(`  ${mb(i.size).padEnd(10)} Empid ${i.Empid}  ${i.ActualfileName}`));
    log("Planned R2 keys (first 5):");
    items.slice(0, 5).forEach((i) => log(`  ${storage.buildKey(i.Empid, i._id)}`));
  }
  const empty = items.filter((i) => !i.size);
  if (empty.length) log(`\nNote: ${empty.length} document(s) have an empty Data field and will be skipped.`);

  log("\nBackup that --execute would write:");
  log(`  ${opts.backupDir}  (≈ ${mb(total)} on disk, plus metadata + manifest)`);

  if (storage.isConfigured()) {
    try {
      await storage.checkBucket();
      log("\nR2: credentials and bucket OK.");
    } catch (err) {
      log(`\nR2: NOT reachable — ${err.name}: ${err.message}\n    Fix the R2_* values in .env before running --execute.`);
      return { ok: false };
    }
  } else {
    log("\nR2: not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET in .env before --execute.");
    return { ok: false };
  }

  log("\nDry run complete. When happy, run with --execute (try --execute --limit 1 first).");
  return { ok: true, pending: items.length, bytes: total };
};

const execute = async ({ collection, storage, opts, log }) => {
  log("MODE: EXECUTE — backup first, then upload + verify. `Data` is never deleted by this step.\n");

  if (!storage.isConfigured()) throw new Error("R2 is not configured — set the R2_* values in .env");
  await storage.checkBucket();

  const items = (await listPending(collection, opts.limit)).filter((i) => i.size > 0);
  if (!items.length) {
    log("Nothing to migrate — every file with data already has a StorageKey.");
    return { ok: true, migrated: 0, skipped: 0, failed: 0 };
  }
  log(`${items.length} file(s) to migrate (${mb(items.reduce((s, i) => s + i.size, 0))}).`);

  /* ── Step 1: backup (all pending blobs + metadata snapshot) ── */
  fs.mkdirSync(opts.backupDir, { recursive: true });
  const manifestPath = path.join(opts.backupDir, "manifest.json");
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const metadata = await collection.find({}, { projection: { Data: 0 } }).toArray();
  writeAtomic(path.join(opts.backupDir, `metadata-${stamp}.json`), Buffer.from(JSON.stringify(metadata, null, 2)));
  log(`Backup: metadata snapshot of ${metadata.length} document(s) written.`);

  let backedUp = 0;
  for (const item of items) {
    const id = String(item._id);
    const file = path.join(opts.backupDir, `${id}.pdf`);
    const blob = await fetchBlob(collection, item._id);
    if (blob.length !== item.size) throw new Error(`Size mismatch reading ${id} (${blob.length} vs ${item.size}) — aborting before any upload`);
    const digest = sha256(blob);

    const onDisk = fs.existsSync(file) && sha256(fs.readFileSync(file)) === digest;
    if (!onDisk) {
      writeAtomic(file, blob);
      backedUp++;
    }
    manifest[id] = { sha256: digest, size: blob.length, Empid: item.Empid, ActualfileName: item.ActualfileName };
  }
  writeAtomic(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2)));
  log(`Backup: ${backedUp} new file(s) written, ${items.length - backedUp} already present. → ${opts.backupDir}\n`);

  /* ── Step 2: upload, verify, record StorageKey ── */
  let migrated = 0;
  let skipped = 0;
  const failures = [];

  for (const item of items) {
    const id = String(item._id);
    const label = `Empid ${item.Empid} ${item.ActualfileName} (${id})`;
    try {
      const entry = manifest[id];
      const buf = fs.readFileSync(path.join(opts.backupDir, `${id}.pdf`));
      if (sha256(buf) !== entry.sha256) throw new Error("backup file does not match manifest");

      const key = storage.buildKey(item.Empid, item._id);

      // Already uploaded by an earlier run? Only trust it if the content is provably identical.
      const existing = await storage.headObject(key);
      const alreadyThere =
        existing !== null &&
        existing.size === entry.size &&
        sha256(await storage.getObjectBuffer(key)) === entry.sha256;

      if (!alreadyThere) {
        await storage.putObject({ key, body: buf, contentType: "application/pdf" });
        // Read the object back from storage and compare — works with every S3-compatible provider
        const back = await storage.getObjectBuffer(key);
        if (back.length !== entry.size || sha256(back) !== entry.sha256) {
          throw new Error("storage copy failed verification (read-back differs from the original)");
        }
      }

      const res = await collection.updateOne(
        { _id: item._id, StorageKey: { $exists: false } },
        { $set: { StorageProvider: "r2", StorageKey: key, Size: entry.size, Sha256: entry.sha256, MigratedAt: new Date() } }
      );
      if (res.matchedCount === 0) {
        log(`  ~ ${label}: already migrated by another run`);
        skipped++;
      } else {
        log(`  ✓ ${label} → ${key}${alreadyThere ? " (object already in R2)" : ""}`);
        migrated++;
      }
    } catch (err) {
      log(`  ✗ ${label}: ${err.message}`);
      failures.push({ id, error: err.message });
    }
  }

  log(`\nDone. migrated=${migrated} skipped=${skipped} failed=${failures.length}`);
  if (failures.length) log("Some files failed — fix the cause and just run --execute again (finished files are skipped).");
  else log("Next: run --verify --deep, test the app, then (only when satisfied) --purge.");
  return { ok: failures.length === 0, migrated, skipped, failed: failures.length };
};

const verify = async ({ collection, storage, opts, log }) => {
  log(`MODE: VERIFY${opts.deep ? " (deep: downloads every file and compares sha256)" : ""} — read only.\n`);
  if (!storage.isConfigured()) throw new Error("R2 is not configured — set the R2_* values in .env");

  const docs = await listMigrated(collection);
  const pending = await listPending(collection, 0);
  let good = 0;
  const bad = [];

  for (const d of docs) {
    try {
      const head = await storage.headObject(d.StorageKey);
      if (!head) throw new Error("object missing in R2");
      if (head.size !== d.Size) throw new Error(`size in R2 ${head.size} ≠ recorded ${d.Size}`);
      if (d.inlineSize && d.inlineSize !== d.Size) throw new Error(`inline blob ${d.inlineSize} ≠ recorded ${d.Size}`);
      if (opts.deep) {
        const bytes = await storage.getObjectBuffer(d.StorageKey);
        if (sha256(bytes) !== d.Sha256) throw new Error("sha256 of R2 object differs from recorded value");
      }
      good++;
    } catch (err) {
      bad.push(`${d.StorageKey}: ${err.message}`);
    }
  }

  log(`Migrated documents: ${docs.length}   verified OK: ${good}   problems: ${bad.length}`);
  log(`Still only in MongoDB (not migrated): ${pending.length}`);
  bad.forEach((b) => log(`  ✗ ${b}`));
  if (!bad.length && !pending.length) log("\nAll files are safely in R2.");
  return { ok: bad.length === 0, verified: good, problems: bad.length, pending: pending.length };
};

const purge = async ({ collection, storage, opts, log, prompt }) => {
  log("MODE: PURGE — removes the inline `Data` blobs that are proven to be safely in R2.\n");
  if (!storage.isConfigured()) throw new Error("R2 is not configured — set the R2_* values in .env");

  const candidates = (await listMigrated(collection)).filter((d) => d.inlineSize > 0);
  if (!candidates.length) {
    log("Nothing to purge — no migrated document still holds an inline blob.");
    return { ok: true, purged: 0 };
  }

  /* Pre-flight on EVERY candidate; nothing is changed unless all of them pass */
  log(`Checking ${candidates.length} file(s): R2 download + sha256, and local backup file...`);
  const problems = [];
  for (const d of candidates) {
    try {
      const r2 = await storage.getObjectBuffer(d.StorageKey);
      if (sha256(r2) !== d.Sha256) throw new Error("R2 object does not match the recorded sha256");

      const backup = path.join(opts.backupDir, `${String(d._id)}.pdf`);
      if (!fs.existsSync(backup)) throw new Error(`no local backup file (${backup})`);
      if (sha256(fs.readFileSync(backup)) !== d.Sha256) throw new Error("local backup does not match the recorded sha256");
    } catch (err) {
      problems.push(`${d.StorageKey}: ${err.message}`);
    }
  }
  if (problems.length) {
    problems.forEach((p) => log(`  ✗ ${p}`));
    log("\nAborted — NOTHING was changed. Fix the problems above (usually: run --execute again), then retry.");
    return { ok: false, purged: 0 };
  }

  const bytes = candidates.reduce((s, d) => s + d.inlineSize, 0);
  log(`\nAll ${candidates.length} file(s) verified. This will permanently remove ${mb(bytes)} of inline data from MongoDB.`);
  log(`Copies remain in R2 and in ${opts.backupDir}.`);
  const answer = await prompt(`Type "${PURGE_PHRASE}" to continue (anything else cancels): `);
  if (answer.trim() !== PURGE_PHRASE) {
    log("Cancelled — nothing was changed.");
    return { ok: true, purged: 0, cancelled: true };
  }

  let purged = 0;
  for (const d of candidates) {
    const res = await collection.updateOne(
      { _id: d._id, StorageKey: d.StorageKey, Sha256: d.Sha256 },
      { $unset: { Data: "" } }
    );
    if (res.modifiedCount) purged++;
  }
  log(`\nPurged ${purged} blob(s) (${mb(bytes)}). Check Atlas → Metrics → Logical Data Size (it can take a few minutes to update).`);
  return { ok: true, purged };
};

/* ═══════════════════════════ entry ═══════════════════════════ */

const run = async ({ collection, storage, argv = [], log = console.log, prompt = defaultPrompt }) => {
  const opts = parseArgs(argv);
  if (opts.help) {
    log(fs.readFileSync(__filename, "utf8").split("*/")[0].replace(/^#!.*\n\/\*\n?/, "").replace(/^ \* ?/gm, ""));
    return { ok: true };
  }
  const ctx = { collection, storage, opts, log, prompt };
  if (opts.mode === "execute") return execute(ctx);
  if (opts.mode === "verify") return verify(ctx);
  if (opts.mode === "purge") return purge(ctx);
  return dryRun(ctx);
};

module.exports = { run, parseArgs, toBuffer };

if (require.main === module) {
  require("dotenv").config({ path: path.join(BACKEND_DIR, ".env"), quiet: true });
  const { MongoClient } = require("mongodb");
  const storage = require("../services/r2Storage");

  (async () => {
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is missing in backend/.env");
    const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 20000 });
    await client.connect();
    try {
      const db = client.db(parseArgs(process.argv.slice(2)).db);
      console.log(`Database: ${db.databaseName}\n`);
      const result = await run({
        collection: db.collection("EmployeeFiles"),
        storage,
        argv: process.argv.slice(2),
      });
      if (!result.ok) process.exitCode = 1;
    } finally {
      await client.close();
    }
  })().catch((err) => {
    console.error("\nMIGRATION STOPPED:", err.message);
    process.exit(1);
  });
}
