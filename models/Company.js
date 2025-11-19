// backend/models/Company.js
const mongoose = require('mongoose');

const companySchema = new mongoose.Schema({
  companyId: { // NEW: Unique company identifier
    type: String,
    unique: true,
    
  },
  name: {
    type: String,
    required: true,
    unique: true, // Company name should also be unique
    trim: true,
  },
  address: {
    type: String,
    required: true,
    trim: true,
  },
  gstNo: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    uppercase: true,
  },
  contactEmail: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    lowercase: true,
  },
}, { timestamps: true }); // Adds createdAt and updatedAt

// Pre-save hook to generate unique companyId
companySchema.pre('save', async function (next) {
  if (this.isNew && !this.companyId) { // Only generate if new and companyId not already set
    const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let id;
    let exists = true;
    while (exists) {
      // Generate a 7-character alphanumeric ID
      id = Array(7).fill(null).map(() => characters[Math.floor(Math.random() * characters.length)]).join('');
      // Check if it already exists in the database
      exists = await mongoose.model('Company').exists({ companyId: id });
    }
    this.companyId = id;
  }
  next();
});

module.exports = mongoose.model('Company', companySchema);

// NOTE: Field-level `unique: true` declarations exist for `companyId`, `name`, `gstNo`, and `contactEmail`.
// Index creation is performed via the migration script (`backend/scripts/create_indexes.js`) to avoid
// duplicate-index warnings and to allow controlled creation in production.