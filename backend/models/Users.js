const mongoose = require("mongoose");

const UserSchema = new mongoose.Schema({
  Id:       Number,
  UserName: String,
  Userid:   String,
  code: String,
  Role:     { type: String, enum: ['admin', 'employee'], default: 'employee' },
}, {
  collection: "Users"
});

// Looked up on login and on every authenticated admin request
UserSchema.index({ Userid: 1 });

module.exports = mongoose.model('Users', UserSchema, 'offer')
