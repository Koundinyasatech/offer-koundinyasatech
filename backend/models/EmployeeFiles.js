const mongoose = require("mongoose");

/*
 * One document per uploaded file version. The file itself now lives in
 * Cloudflare R2 (StorageKey); MongoDB only keeps the metadata.
 *
 * `Data` is the legacy inline blob. It is `select: false`, so no query ever
 * loads it by accident — it is only read for files that have not been
 * migrated to R2 yet (see fileController) and by the migration script.
 */
const EmployeeDocumentSchema = new mongoose.Schema({

    Empid: Number,
    ActualfileName: String,
    FileName: String,
    filepath: String,                          // legacy: local disk path, no longer written
    ContentType: String,
    Data: { type: Buffer, select: false },     // legacy inline blob (emptied after the migration is verified)

    // ── R2 storage ──
    StorageProvider: String,                   // "r2"
    StorageKey: String,                        // employees/<Empid>/<_id>.pdf
    Size: Number,                              // bytes
    Sha256: String,                            // hex digest, used to verify the migration
    MigratedAt: Date,

    CreatedUserId: Number,
    // Date for new uploads. Older documents hold a text value; reads use .lean() and the
    // controller sorts them with a parser that understands both.
    CreatedDatetime: Date,
    Islatest: Boolean
}, {
    collection: "EmployeeFiles"
});

// Every file query filters by employee (and often by Islatest) — without this it scans the collection
EmployeeDocumentSchema.index({ Empid: 1, Islatest: 1 });

module.exports = mongoose.model(
    "EmployeeFiles",
    EmployeeDocumentSchema
);
