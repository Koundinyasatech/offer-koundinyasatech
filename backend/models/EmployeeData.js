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

// Looked up on every authenticated request (authenticate()) and by login, add, update and file routes
EmployeeSchema.index({ Employeeid: 1 });

const EmployeeData = mongoose.model("EmployeeData", EmployeeSchema);

module.exports = EmployeeData;
