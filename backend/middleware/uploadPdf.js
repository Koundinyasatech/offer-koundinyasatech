/*
 * Upload middleware — PDF only, size-capped, held in memory (no disk writes,
 * so nothing is left behind in uploads/ when a request fails).
 *
 * MAX_UPLOAD_MB in .env changes the limit (default 5).
 */
const multer = require("multer");

const parsedMb = Number(process.env.MAX_UPLOAD_MB);
const MAX_UPLOAD_MB = parsedMb > 0 ? parsedMb : 5;
const MAX_UPLOAD_BYTES = Math.floor(MAX_UPLOAD_MB * 1024 * 1024);

const uploader = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10, parts: 12 },
  fileFilter: (req, file, cb) => {
    // The client-supplied type is checked here; the real file signature is checked in the controller
    if (file.mimetype !== "application/pdf") {
      const err = new Error("Only PDF files are allowed");
      err.code = "INVALID_FILE_TYPE";
      return cb(err);
    }
    cb(null, true);
  },
}).single("file");

/* Runs multer and turns its errors into clean JSON responses */
const handleUpload = (req, res, next) => {
  uploader(req, res, (err) => {
    if (!err) return next();

    if (err.code === "LIMIT_FILE_SIZE") {
      return res
        .status(413)
        .json({ message: `File is too large. Maximum size is ${MAX_UPLOAD_MB} MB.` });
    }
    if (err.code === "INVALID_FILE_TYPE") {
      return res.status(400).json({ message: err.message });
    }
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ message: err.message });
    }
    return next(err);
  });
};

module.exports = { handleUpload, MAX_UPLOAD_MB, MAX_UPLOAD_BYTES };
