const mongoose = require("mongoose");

const EmployeeSchema = new mongoose.Schema({


    Employeeid: Number,
    Employeename: String,
    Designation: String,
    Mobileno: String,
    Email: String,
    code: String,
    DOJ: String,
    DOE: String,
    Branch: String,
    CTC: { type: Number, default: null },
    tokenVersion: { type: Number, default: 0 },
    Createduserid: Number,
    Createddatetime: String,
    IsActive: Boolean

}, {
    collection: "EmployeeData"
});

// Looked up on every authenticated request (authenticate()) and by login, add, update and file routes.
// UNIQUE: the database itself rejects a second record with the same Employeeid.
EmployeeSchema.index({ Employeeid: 1 }, { unique: true });

const EmployeeData = mongoose.model("EmployeeData", EmployeeSchema);

// If old duplicates exist the unique index can't build — say so clearly instead of failing silently
EmployeeData.on("index", (err) => {
  if (err) console.error("❌ Unique index on Employeeid NOT created (duplicates exist). Run: node scripts/fix-duplicate-employees.js");
});

module.exports = EmployeeData;
