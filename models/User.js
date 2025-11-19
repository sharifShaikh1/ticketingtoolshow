// backend/models/User.js

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const crypto = require('crypto'); // Import the crypto module

const userSchema = new mongoose.Schema({
  fullName: { type: String, required: true, trim: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: function() { return this.role === 'Company Admin'; } },
  phoneNumber: { type: String, required: function() { return this.role === 'Engineer'; } },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  upiId: { type: String, required: function() { return this.role === 'Engineer'; }, trim: true },
  // Keep sparse: true to allow multiple null values, while enforcing uniqueness for non-null values
  employeeId: { type: String, unique: true, sparse: true },
  stripeAccountId: { type: String },
  razorpayContactId: { type: String },
  razorpayFundAccountId: { type: String },
  password: { type: String, required: true },
  documents: {
    aadhaar: { type: String, required: function() { return this.role === 'Engineer'; } },
    governmentId: { type: String, required: function() { return this.role === 'Engineer'; } },
    addressProof: { type: String, required: function() { return this.role === 'Engineer'; } },
    profilePicture: { type: String, required: function() { return this.role === 'Engineer'; } },
  },
  expertise: { type: [String], required: function() { return this.role === 'Engineer'; } },
  serviceAreas: { type: [String], default: [] },
  consent: { type: Boolean, required: function() { return this.role === 'Engineer'; } },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  role: {
    type: String,
    enum: ['Admin', 'Company Admin', 'NetCovet Manager', 'Manager', 'Service Provider', 'Engineer', 'Client', 'Site In-charge', 'PM'],
    default: 'Engineer',
  },
  region: { type: String },
  onboardedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  isPasswordTemporary: { type: Boolean, default: true },
  passwordResetToken: { type: String },
  passwordResetExpires: { type: Date },
  refreshToken: { type: String },
  refreshTokenExpires: { type: Date },
  // Optionally bind a refresh token to a device identifier for per-device sessions
  refreshTokenDeviceId: { type: String },
  refreshTokenHistory: [{
    token: { type: String },
    invalidatedAt: { type: Date },
    ip: { type: String },
    deviceId: { type: String }
  }],
  certificates: [{
    name: { type: String, required: true },
    url: { type: String, required: true },
    issuedAt: { type: Date },
  }],
  
  // Security enhancement fields
  lastLogin: { type: Date },
  lastLoginIP: { type: String },
  loginAttempts: { type: Number, default: 0 },
  lockUntil: { type: Date },
  accountLocked: { type: Boolean, default: false },
  
}, { timestamps: true }); // Adding timestamps for createdAt and updatedAt

userSchema.pre('save', async function (next) {
  // Define which roles should have an employeeId automatically generated
  const rolesRequiringEmployeeId = ['Admin', 'Company Admin', 'NetCovet Manager', 'Manager', 'Service Provider', 'Engineer'];

  // Generate a unique Employee ID for new users if not provided
  // and if their role is one that requires an employeeId
  if (this.isNew && rolesRequiringEmployeeId.includes(this.role) && !this.employeeId) {
    let id;
    let exists = true;
    while (exists) {
      // Generate a random 16-byte hex string (32 characters long)
      // This provides a very high degree of uniqueness
      const randomHex = crypto.randomBytes(16).toString('hex');
      // You can prefix it if you want, e.g., 'EMP-'
      id = `EMP-${randomHex}`;
      
      // Check if an employee with this generated ID already exists in the database
      // This loop serves as a robust safety net, though collisions are highly improbable with crypto.randomBytes
      exists = await mongoose.model('User').exists({ employeeId: id });
    }
    this.employeeId = id;
  }

  // Hash the password only if it has been modified (or is new)
  if (this.isModified('password')) {
    this.password = await bcrypt.hash(this.password, 10);
  }
  
  next();
});

// Add indexes for performance (frequently queried fields)
// Note: `email` is already declared with `unique: true` on the schema field.
// Avoid declaring the same index twice (field-level unique + schema.index).
userSchema.index({ status: 1 });
userSchema.index({ role: 1 });
userSchema.index({ companyId: 1 });
userSchema.index({ createdAt: -1 });

module.exports = mongoose.model('User', userSchema);
