const crypto = require("crypto");
const mongoose = require("mongoose");
const { pipeline } = require("stream/promises");

const EmployeeFiles = require("../models/EmployeeFiles");
const EmployeeData = require("../models/EmployeeData");
const storage = require("../services/r2Storage");

/* ── helpers ─────────────────────────────────────────────── */

const MONGO_MAX_FILE_BYTES = 15 * 1024 * 1024; // MongoDB's document limit is 16 MB

const isObjectId = (v) => /^[a-f\d]{24}$/i.test(String(v));

/* Older documents hold CreatedDatetime as text ("Mon Nov 09 2026 …" or ISO), new ones as a Date.
   Parsing both here gives a correct newest-first order for either. */
const toTime = (v) => {
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isFinite(t) ? t : 0;
};
const newestFirst = (a, b) =>
  toTime(b.CreatedDatetime) - toTime(a.CreatedDatetime) ||
  String(b._id).localeCompare(String(a._id));

/* Admins can reach every employee's files; an employee only their own */
const canAccessEmployee = (req, empId) =>
  req.auth.role === "admin" || String(req.auth.userId) === String(empId);

const denied = (res) => res.status(403).json({ message: "Access denied" });

/* %PDF- must appear within the first 1 KB (PDF spec) — the browser-supplied type alone isn't trusted */
const looksLikePdf = (buf) =>
  Buffer.isBuffer(buf) && buf.subarray(0, 1024).includes("%PDF-");

/* multer hands over filenames decoded as latin1, so "résumé.pdf" arrives as "rÃ©sumÃ©.pdf".
   Re-decode as UTF-8 when that is clearly what happened; otherwise keep the name untouched. */
const fixFilenameEncoding = (name) => {
  if (!name || /[^\x00-\xff]/.test(name)) return name;
  const decoded = Buffer.from(name, "latin1").toString("utf8");
  return decoded.includes("\ufffd") ? name : decoded;
};

/* Header-safe Content-Disposition (handles quotes and non-ASCII names) */
const contentDisposition = (type, name) => {
  const safe = String(name || "document.pdf").replace(/[\r\n"\\]/g, "_");
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
};

const fail = (res, err) => {
  console.log(err);
  if (res.headersSent) return res.destroy(err);
  if (err?.code === "STORAGE_NOT_CONFIGURED") {
    return res.status(503).json({ message: err.message });
  }
  return res.status(500).json({ message: err.message });
};

/* Metadata only — `Data` is select:false, so it is never loaded here. */
const FILE_META = "Empid ActualfileName FileName ContentType CreatedDatetime Islatest StorageKey";

/* :id is either a file's _id or an employee id (→ that employee's latest file) */
const findFileMeta = async (idParam) => {
  if (isObjectId(idParam)) {
    return EmployeeFiles.findById(idParam).select(FILE_META).lean();
  }
  const empId = Number(idParam);
  if (!Number.isInteger(empId)) return null;
  const rows = await EmployeeFiles.find({ Empid: empId, Islatest: true })
    .select(FILE_META)
    .lean();
  return rows.sort(newestFirst)[0] || null;
};

/* Streams a file to the client: from R2, or — for files not migrated yet — from MongoDB */
const sendFile = async (res, file, disposition) => {
  const filename = file.ActualfileName || file.FileName || "document.pdf";

  res.setHeader("Content-Type", file.ContentType || "application/pdf");
  res.setHeader("Content-Disposition", contentDisposition(disposition, filename));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (file.StorageKey) {
    let obj;
    try {
      obj = await storage.getObject(file.StorageKey);
    } catch (err) {
      if (storage.isNotFound(err)) {
        return res.status(404).json({ message: "File not found in storage" });
      }
      throw err;
    }
    if (obj.contentLength != null) res.setHeader("Content-Length", obj.contentLength);
    await pipeline(obj.body, res);
    return;
  }

  // Legacy path: blob still inside MongoDB (only this branch ever loads `Data`)
  const legacy = await EmployeeFiles.findById(file._id).select("Data");
  if (!legacy?.Data?.length) {
    return res.status(404).json({ message: "File not found" });
  }
  const bytes = Buffer.from(legacy.Data); // exact copy — never the shared Buffer pool
  res.setHeader("Content-Length", bytes.length);
  res.end(bytes);
};

/* ── handlers ────────────────────────────────────────────── */

/* GET /api/employees/GetFiles?Empid=  — metadata only */
exports.getFilesByEmployee = async (req, res) => {
  try {
    const { Empid } = req.query;
    if (!Empid) return res.status(400).json({ message: "Empid is required" });

    const empId = Number(Empid);
    if (!Number.isInteger(empId)) return res.status(400).json({ message: "Invalid Empid" });
    if (!canAccessEmployee(req, empId)) return denied(res);

    const data = await EmployeeFiles.find({ Empid: empId })
      .select("Empid ActualfileName FileName CreatedDatetime Islatest")
      .lean();

    res.json(
      data.sort(newestFirst).map((f) => ({
        Empid: f.Empid,
        ActualfileName: f.ActualfileName,
        FileName: f.FileName,
        CreatedDatetime: f.CreatedDatetime,
        Islatest: f.Islatest,
      }))
    );
  } catch (err) {
    fail(res, err);
  }
};

/* GET /api/viewpdf/list/:id  — all versions for an employee, metadata only */
exports.listFiles = async (req, res) => {
  try {
    const empId = Number(req.params.id);
    if (!Number.isInteger(empId)) return res.status(400).json({ message: "Invalid employee id" });
    if (!canAccessEmployee(req, empId)) return denied(res);

    const files = await EmployeeFiles.find({ Empid: empId })
      .select("ActualfileName FileName ContentType CreatedDatetime Islatest")
      .lean();

    if (!files.length) return res.status(404).json({ message: "No files found" });

    res.json(
      files.sort(newestFirst).map((f) => ({
        id: f._id,
        ActualfileName: f.ActualfileName,
        FileName: f.FileName,
        ContentType: f.ContentType,
        CreatedDatetime: f.CreatedDatetime,
        Islatest: f.Islatest,
      }))
    );
  } catch (err) {
    fail(res, err);
  }
};

const serve = (disposition) => async (req, res) => {
  try {
    const file = await findFileMeta(req.params.id);
    if (!file) return res.status(404).json({ message: "File not found" });
    if (!canAccessEmployee(req, file.Empid)) return denied(res);
    await sendFile(res, file, disposition);
  } catch (err) {
    fail(res, err);
  }
};

/* GET /api/viewpdf/:id */
exports.view = serve("inline");

/* GET /api/files/download/:id */
exports.download = serve("attachment");

/* POST /api/files/upload  (admin) — multipart: employeeId + file */
exports.upload = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "No file uploaded. Send a PDF in the 'file' field." });
    }

    const empId = Number(req.body.employeeId);
    if (!Number.isInteger(empId) || empId <= 0) {
      return res.status(400).json({ message: "A valid employeeId is required" });
    }
    if (!looksLikePdf(req.file.buffer)) {
      return res.status(400).json({ message: "The uploaded file is not a valid PDF" });
    }
    // R2 configured -> file goes to object storage. Not configured -> it is stored in MongoDB instead
    // (same API, just uses the 512 MB database quota). MongoDB documents are capped at 16 MB.
    const useObjectStorage = storage.isConfigured();
    if (!useObjectStorage && req.file.buffer.length > MONGO_MAX_FILE_BYTES) {
      return res.status(413).json({ message: "File is too large to store without object storage (limit 15 MB)" });
    }
    if (!(await EmployeeData.exists({ Employeeid: empId }))) {
      return res.status(404).json({ message: "Employee not found" });
    }

    const buffer = req.file.buffer;
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    const _id = new mongoose.Types.ObjectId();
    const key = useObjectStorage ? storage.buildKey(empId, _id) : null;
    const generatedName = `${Date.now()}_${Math.round(Math.random() * 1000000)}.pdf`;
    const createdBy = Number(req.auth.userId);

    const record = {
      _id,
      Empid: empId,
      ActualfileName: fixFilenameEncoding(req.file.originalname),
      FileName: generatedName,
      ContentType: "application/pdf",
      Size: buffer.length,
      Sha256: sha256,
      CreatedUserId: Number.isFinite(createdBy) ? createdBy : undefined,
      CreatedDatetime: new Date(),
      Islatest: true,
    };

    // 1) file to R2 first — if this fails nothing was written to MongoDB
    if (useObjectStorage) {
      await storage.putObject({ key, body: buffer, contentType: "application/pdf" });
      record.StorageProvider = "r2";
      record.StorageKey = key;
    } else {
      record.StorageProvider = "mongodb";
      record.Data = buffer;
    }

    // 2) record in MongoDB — if this fails, remove the object we just stored
    try {
      await EmployeeFiles.create(record);
    } catch (err) {
      if (key) await storage.deleteObject(key).catch((e) => console.log("Orphan cleanup failed:", key, e.message));
      throw err;
    }

    // 3) earlier versions stay (history is kept) but are no longer "latest".
    //    Done after the insert so an employee never has zero latest files.
    try {
      await EmployeeFiles.updateMany(
        { Empid: empId, _id: { $ne: _id } },
        { $set: { Islatest: false } }
      );
    } catch (err) {
      console.log("Could not demote previous versions for employee", empId, err.message);
    }

    res.status(200).json({ message: "File uploaded successfully" });
  } catch (err) {
    fail(res, err);
  }
};

/* DELETE /api/files/delete/:id  (admin) */
exports.remove = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid file ID" });

    const file = await EmployeeFiles.findById(req.params.id)
      .select("Empid Islatest StorageKey")
      .lean();
    if (!file) return res.status(404).json({ message: "File not found" });

    await EmployeeFiles.deleteOne({ _id: file._id });

    // Remove the stored object too; if that fails the record is already gone, so just log the key
    if (file.StorageKey) {
      try {
        await storage.deleteObject(file.StorageKey);
      } catch (err) {
        console.log("Could not delete stored object (orphaned):", file.StorageKey, err.message);
      }
    }

    // The newest remaining version becomes the latest one
    if (file.Islatest) {
      const remaining = await EmployeeFiles.find({ Empid: file.Empid })
        .select("CreatedDatetime")
        .lean();
      const next = remaining.sort(newestFirst)[0];
      if (next) {
        await EmployeeFiles.updateOne({ _id: next._id }, { $set: { Islatest: true } });
      }
    }

    res.json({ message: "File deleted successfully" });
  } catch (err) {
    fail(res, err);
  }
};
