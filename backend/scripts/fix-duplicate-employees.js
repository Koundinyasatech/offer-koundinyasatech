#!/usr/bin/env node
/*
 * Finds duplicate Employeeid entries in EmployeeData and makes Employeeid unique.
 * Never prints MONGO_URI.
 *
 *   cd backend
 *   node scripts/fix-duplicate-employees.js           report only (changes nothing)
 *   node scripts/fix-duplicate-employees.js --apply   delete the newer duplicates (keeps the oldest
 *                                                     record per Employeeid), then create the unique index
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const { MongoClient } = require("mongodb");

(async () => {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is missing in backend/.env");
  const apply = process.argv.includes("--apply");

  const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 20000 });
  await client.connect();
  const col = client.db().collection("EmployeeData");

  const groups = await col.aggregate([
    { $group: { _id: "$Employeeid", ids: { $push: "$_id" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]).toArray();

  if (!groups.length) console.log("No duplicate Employeeid values found.");
  for (const g of groups) {
    const docs = await col.find({ _id: { $in: g.ids } }, { projection: { Employeename: 1, code: 1, Createddatetime: 1 } })
      .sort({ _id: 1 }).toArray();
    console.log(`\nEmployeeid ${g._id} — ${docs.length} records`);
    docs.forEach((d, i) => console.log(`  ${i === 0 ? "KEEP  " : "REMOVE"} ${d._id} | ${d.Employeename} | code ${d.code} | ${d.Createddatetime}`));
    if (apply) await col.deleteMany({ _id: { $in: docs.slice(1).map((d) => d._id) } });
  }

  if (apply) {
    await col.createIndex({ Employeeid: 1 }, { unique: true });
    console.log("\nUnique index on Employeeid is in place.");
  } else if (groups.length) {
    console.log("\nReport only. Re-run with --apply to remove the REMOVE rows and add the unique index.");
  }
  await client.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
