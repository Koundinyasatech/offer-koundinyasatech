const express = require("express");
const files = require("../controllers/fileController");
const { handleUpload } = require("../middleware/uploadPdf");

/*
 * Mounted at /api (after the global authenticate guard) in login.js:
 *   app.use("/api", require("./routes/fileRoutes")({ requireAdmin }));
 *
 * Same URLs, methods and response shapes as before.
 * It must be mounted BEFORE the /api/employees/:id route so that
 * /api/employees/GetFiles is not mistaken for an employee id.
 */
module.exports = ({ requireAdmin }) => {
  const router = express.Router();

  router.get("/employees/GetFiles", files.getFilesByEmployee);

  router.post("/files/upload", requireAdmin, handleUpload, files.upload);
  router.get("/files/download/:id", files.download);
  router.delete("/files/delete/:id", requireAdmin, files.remove);

  router.get("/viewpdf/list/:id", files.listFiles);
  router.get("/viewpdf/:id", files.view);

  return router;
};
