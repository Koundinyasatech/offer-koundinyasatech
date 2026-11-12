#!/usr/bin/env node
/*
 * READ-ONLY storage audit for the Atlas database. Writes nothing.
 * Never prints MONGO_URI.
 *
 *   cd backend
 *   node scripts/audit-storage.js                 (or: npm run audit:storage)
 *   node scripts/audit-storage.js --db test       audit a specific database instead of the one in MONGO_URI
 *
 * Run it before the migration and again after the purge to compare.
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const { MongoClient } = require("mongodb");

const mb = (n) => `${((n || 0) / 1048576).toFixed(2)} MB`;
const LIMIT_BYTES = 512 * 1024 * 1024;

(async () => {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is missing in backend/.env");

  const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 20000 });
  await client.connect();
  const dbArg = process.argv.indexOf("--db");
  const db = client.db(dbArg > -1 ? process.argv[dbArg + 1] : undefined);

  // The 512 MB quota is shared by EVERY database on the cluster, so list them all first
  console.log("=== All databases on this cluster (the quota is shared across them) ===");
  try {
    const { databases } = await client.db().admin().listDatabases();
    let sum = 0;
    for (const d of databases) {
      if (["admin", "local", "config"].includes(d.name)) continue;
      try {
        const s = await client.db(d.name).command({ dbStats: 1, scale: 1 });
        const counted = (s.dataSize || 0) + (s.indexSize || 0);
        sum += counted;
        console.log(`${d.name.padEnd(26)} ${mb(counted).padEnd(11)} collections=${s.collections}${d.name === db.databaseName ? "   <-- audited in detail below" : ""}`);
      } catch (e) {
        console.log(`${d.name.padEnd(26)} (stats unavailable: ${e.message})`);
      }
    }
    console.log(`${"TOTAL".padEnd(26)} ${mb(sum).padEnd(11)} = ${((sum / LIMIT_BYTES) * 100).toFixed(1)}% of 512 MB  (Atlas shows this figure on the cluster card)`);
  } catch (e) {
    console.log(`Could not list databases (${e.message}). Use Atlas -> Browse collections to see them.`);
  }
  console.log();

  console.log(`Database audited: ${db.databaseName}   (the running app uses the database named in ITS MONGO_URI)`);
  const st = await db.command({ dbStats: 1, scale: 1 });
  const used = (st.dataSize || 0) + (st.indexSize || 0);
  console.log("\n=== Database totals (Atlas counts dataSize + indexSize against the 512 MB limit) ===");
  console.log(`dataSize    ${mb(st.dataSize)}`);
  console.log(`indexSize   ${mb(st.indexSize)}`);
  console.log(`storageSize ${mb(st.storageSize)}  (on disk, compressed — can lag behind after deletes)`);
  console.log(`counted     ${mb(used)}  = ${((used / LIMIT_BYTES) * 100).toFixed(1)}% of 512 MB`);

  console.log("\n=== Collections ===");
  for (const c of await db.listCollections().toArray()) {
    try {
      const s = await db.command({ collStats: c.name, scale: 1 });
      const idx = await db.collection(c.name).indexes();
      console.log(
        `${c.name.padEnd(16)} docs=${String(s.count).padEnd(6)} size=${mb(s.size).padEnd(10)} ` +
          `avgDoc=${String(s.avgObjSize || 0).padEnd(8)}B indexes=[${idx.map((i) => i.name).join(", ")}] (${mb(s.totalIndexSize)})`
      );
    } catch (e) {
      console.log(`${c.name}: collStats failed (${e.message})`);
    }
  }

  const F = db.collection("EmployeeFiles");
  console.log("\n=== EmployeeFiles ===");

  const [tot] = await F.aggregate([
    {
      $group: {
        _id: null,
        files: { $sum: 1 },
        inlineBytes: { $sum: { $binarySize: "$Data" } },
        largest: { $max: { $binarySize: "$Data" } },
        withInline: { $sum: { $cond: [{ $gt: [{ $binarySize: "$Data" }, 0] }, 1, 0] } },
        inR2: { $sum: { $cond: [{ $ifNull: ["$StorageKey", false] }, 1, 0] } },
        employees: { $addToSet: "$Empid" },
        over5mb: { $sum: { $cond: [{ $gt: [{ $binarySize: "$Data" }, 5 * 1048576] }, 1, 0] } },
      },
    },
  ]).toArray();

  if (!tot) {
    console.log("No files.");
  } else {
    console.log(`file versions        ${tot.files}   (employees with files: ${tot.employees.length})`);
    console.log(`blobs inside MongoDB ${tot.withInline}   total ${mb(tot.inlineBytes)}   largest ${mb(tot.largest)}   average ${mb(tot.withInline ? tot.inlineBytes / tot.withInline : 0)}`);
    console.log(`already have R2 key  ${tot.inR2}`);
    console.log(`files over 5 MB      ${tot.over5mb}   <-- new uploads above MAX_UPLOAD_MB are rejected; raise it in .env if these are normal`);
    console.log(`average versions per employee: ${(tot.files / Math.max(tot.employees.length, 1)).toFixed(1)}`);
  }

  console.log("\nBy ContentType:", JSON.stringify(
    await F.aggregate([{ $group: { _id: "$ContentType", n: { $sum: 1 }, bytes: { $sum: { $binarySize: "$Data" } } } }]).toArray()
  ));
  console.log("CreatedDatetime stored as:", JSON.stringify(
    await F.aggregate([{ $group: { _id: { $type: "$CreatedDatetime" }, n: { $sum: 1 } } }]).toArray()
  ), "(string = older records; handled by the new code)");

  const worst = await F.aggregate([
    { $group: { _id: "$Empid", versions: { $sum: 1 }, bytes: { $sum: { $binarySize: "$Data" } } } },
    { $sort: { bytes: -1 } },
    { $limit: 5 },
  ]).toArray();
  console.log("Top employees by stored bytes:");
  worst.forEach((w) => console.log(`  Empid ${w._id}: ${w.versions} versions, ${mb(w.bytes)}`));

  const oddLatest = await F.aggregate([
    { $group: { _id: "$Empid", latest: { $sum: { $cond: ["$Islatest", 1, 0] } } } },
    { $match: { latest: { $ne: 1 } } },
    { $count: "n" },
  ]).toArray();
  console.log(`Employees whose number of "latest" files is not exactly 1: ${oddLatest[0]?.n || 0}`);

  console.log("\n=== EmployeeData sanity ===");
  const E = db.collection("EmployeeData");
  console.log("Employeeid stored as:", JSON.stringify(
    await E.aggregate([{ $group: { _id: { $type: "$Employeeid" }, n: { $sum: 1 } } }]).toArray()
  ));
  const dups = await E.aggregate([
    { $group: { _id: "$Employeeid", n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $count: "n" },
  ]).toArray();
  console.log(`Duplicate Employeeid values: ${dups[0]?.n || 0}  (0 means the Employeeid index could safely be made unique)`);

  console.log("\n=== Unused collection check ===");
  const names = (await db.listCollections().toArray()).map((c) => c.name);
  console.log(
    names.includes("UserSessions")
      ? "UserSessions exists but no code uses it anymore — it can be dropped in Atlas (removes its 2 indexes)."
      : "No UserSessions collection — nothing to clean up."
  );

  await client.close();
})().catch((e) => {
  console.error("AUDIT FAILED:", e.message);
  process.exit(1);
});
