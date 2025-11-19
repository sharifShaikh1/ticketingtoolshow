const mongoose = require('mongoose');

// Schema for logging every action on a ticket
const interactionSchema = new mongoose.Schema({
  event: { type: String, required: true }, // e.g., "Ticket Created", "Assignment request sent"
  actor: { type: String, required: true }, // "Admin" or an engineer's name
  timestamp: { type: Date, default: Date.now },
});

const ticketSchema = new mongoose.Schema({
  ticketId: { type: String, unique: true },
  fieldSiteId: { type: String, unique: true },
  companyName: { type: String, required: true, trim: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company'},
  siteAddress: { type: String, required: true },
  coordinates: { latitude: Number, longitude: Number },
  // Work description may be provided as text OR as attached files.
  // Make text optional so creation can use files-only, text-only, or both.
  workDescription: { type: String, required: false },
  workDescriptionFiles: [{ type: String }],
  amount: { type: Number, required: true, min: 0 },
  expertiseRequired: { type: [String], enum: ['Networking', 'CCTV'], required: true },
  requiredEngineers: { type: Number, default: 1 },
  acceptedEngineersCount: { type: Number, default: 0 },
  
  // This correctly tracks the state of an assignment sent BY an admin TO an engineer
  assignedPersonnel: [{
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    name: String,
    role: { type: String, enum: ['Engineer', 'Site In-charge', 'Service Provider'] },
    assignmentStatus: {
      type: String,
      enum: ['pending', 'accepted', 'rejected', 'cancelled'],
      default: 'pending',
    },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
  }],
  // Project SPOC (Project Single Point of Contact) - can be ObjectId refs or manual entries
  spocs: [{ 
    type: mongoose.Schema.Types.Mixed,
    // Can be ObjectId or { name, email, phoneNumber }
  }],
  // Service Providers can be either ObjectId references or embedded documents for manual entries
  serviceProviders: [{ 
    type: mongoose.Schema.Types.Mixed,
    // Can be ObjectId or { name, email, phoneNumber }
  }],
  assignedByServiceProvider: { type: Boolean, default: false },
  
  // Track which service provider (if any) has accepted this ticket
  acceptedByServiceProvider: {
    serviceProviderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    serviceProviderName: String,
    acceptedAt: { type: Date, default: null }, // Stores full date and time
    isAccepted: { type: Boolean, default: false }
  },
  
  // Visibility configuration - who can see this ticket
  visibility: {
    type: String,
    enum: ['Draft', 'Direct Engineer', 'Service Provider', 'Visible to All'],
    default: 'Draft' // New tickets start in Draft until visibility is set
  },

  // Hide amount from specific roles - independent of visibility
  hideAmountFrom: {
    type: [String],
    enum: ['Engineer', 'Service Provider', 'Client'],
    default: [] // Empty means amount visible to all
  },
  
  // Contact person for the ticket
  contactPerson: {
    name: { type: String, trim: true },
    phoneNumber: { type: String, trim: true },
    email: { type: String, trim: true },
    // Allow new On-site Local Contact / Project (SPOC) labels while keeping legacy values for existing documents
    role: { type: String, enum: ['Project (SPOC)', 'On-site Local Contact', 'Client', 'Service Provider','Client Contact']},
  },
  
  // Updated status flow: Draft → Open → SP Queue → Assigned → In Progress → Completed → Pending Payment → Closed
  status: { 
    type: String, 
    enum: ['Draft', 'Not Published', 'SP Queue', 'Open', 'Assigned', 'In Progress', 'Completed', 'Pending Payment', 'Closed', 'On-Hold'], 
    default: 'Draft' 
  },
  
  // Activity tracking timestamps for workflow
  activityTimestamps: {
    assignedAt: { type: Date }, // When engineer accepts the ticket
    workStartedAt: { type: Date }, // When engineer starts work on-site
    completedAt: { type: Date }, // When engineer marks work as completed
    paymentProcessedAt: { type: Date }, // When payment is processed and ticket moves to Closed
  },

  // Current engineer for this ticket when the engineer 'moves to current' or starts work
  currentEngineerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

  // Date and time for the client-preferred activity window (display only)
  // `activityDate` stores the date (ISO Date). `activityTimeFrom` and `activityTimeTo`
  // are simple strings (e.g. "09:00", "09:00 AM - 12:00 PM") to avoid timezone
  // complexity at this stage — they will be displayed in the admin UI.
  activityDate: { type: Date },
  activityTimeFrom: { type: String },
  activityTimeTo: { type: String },
  // New: Precise activity window stored as full Date objects (UTC)
  activityStart: { type: Date },
  activityEnd: { type: Date },
  // New: multiple activity windows support. Each entry is a date + time range for that date.
  activityWindows: [{
    date: { type: Date }, // Date of the window (day precision)
    timeFrom: { type: String }, // e.g. '09:00'
    timeTo: { type: String } // e.g. '12:00'
  }],

  // Enhanced workflow data
  completionDetails: {
    notes: { type: String, trim: true },
    images: [{ type: String }], // Array of image URLs/paths
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    submittedAt: { type: Date },
  },

  // Engineers can request admin to assign them to a ticket. These are tracked as
  // lightweight records the admin can accept from the ticket details panel.
  accessRequests: [{
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    requestedAt: { type: Date }
  }],

  // Optional invoice uploaded by engineer or admin when work is completed
  invoice: {
    originalKey: { type: String }, // S3 key for original file
    thumbnailKey: { type: String }, // S3 key for thumbnail (images)
    filename: { type: String }, // original filename
    mimeType: { type: String },
    size: { type: Number }, // bytes
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    uploadedAt: { type: Date }
  },

  approvalDetails: {
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    reviewNotes: { type: String, trim: true },
  },

  rejectionDetails: {
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    rejectedAt: { type: Date },
    rejectionReason: { type: String, trim: true },
  },

  paymentDetails: {
    processedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    processedAt: { type: Date },
    method: { type: String, enum: ['Manual', 'UPI', 'Bank Transfer', 'Cash'], default: 'Manual' },
    reference: { type: String, trim: true },
    amount: { type: Number },
  },
  
  holdReason: { type: String, trim: true },
  remarks: { type: String, trim: true },
  paymentStatus: { type: String, enum: ['Pending', 'Paid', 'Failed'], default: 'Pending' },
  paymentIntentId: { type: String },
  paidAt: { type: Date },
  paymentOverrideUpi: { type: String },

  // ✅ THIS IS THE MISSING FIELD for the interaction log
  interactions: [interactionSchema],

  createdAt: { type: Date, default: Date.now },
  closedAt: { type: Date },
}, { timestamps: true });

const ensureTicketDefaults = (ticket) => {
  if (!ticket.hideAmountFrom) {
    ticket.hideAmountFrom = [];
  }
  if (!ticket.serviceProviders) {
    ticket.serviceProviders = [];
  }
  if (!ticket.spocs) {
    ticket.spocs = [];
  }
};

const isPublicationReady = (ticket) => {
  const hasVisibility = ticket.visibility && ticket.visibility !== 'Draft';
  const hasContacts = (ticket.serviceProviders && ticket.serviceProviders.length > 0) ||
    (ticket.spocs && ticket.spocs.length > 0);
  const hasPriceVisibility = Array.isArray(ticket.hideAmountFrom);
  return hasVisibility && hasContacts && hasPriceVisibility;
};

// This pre-save hook handles all necessary logic before saving
ticketSchema.pre('save', async function (next) {
  // Add the "Ticket Created" event only when the document is first created
  if (this.isNew) {
    this.interactions.push({ event: "Ticket Created", actor: "Admin" });

    // Generate unique ticketId
    if (!this.ticketId) {
      const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      let id;
      do {
        const randomLetters = Array(6).fill(null).map(() => letters[Math.floor(Math.random() * letters.length)]).join("");
        const randomNumbers = Math.floor(100000 + Math.random() * 900000);
        id = `${randomLetters}${randomNumbers}`;
      } while (await mongoose.model('Ticket').exists({ ticketId: id }));
      this.ticketId = id;
    }

    // Generate unique fieldSiteId
    if (!this.fieldSiteId) {
      let id;
      do {
        id = Math.floor(1000 + Math.random() * 9000).toString();
      } while (await mongoose.model('Ticket').exists({ fieldSiteId: id }));
      this.fieldSiteId = id;
    }

  }

  ensureTicketDefaults(this);

  if (!this.status) {
    this.status = 'Draft';
  }

  const readyForPublish = isPublicationReady(this);
  const publishFieldsTouched = this.isModified('status') ||
    this.isModified('visibility') ||
    this.isModified('serviceProviders') ||
    this.isModified('spocs') ||
    this.isModified('hideAmountFrom');

  // FIXED: Only auto-change to "Not Published" if explicitly trying to set status to "Open"
  // AND it's not ready. Don't change status if already set to something else.
  if (this.isModified('status') && this.status === 'Open' && !readyForPublish) {
    this.status = 'Not Published';
  }
  
  // FIXED: Also handle when ticket is being created with status 'Open' but not ready
  if (this.isNew && this.status === 'Open' && !readyForPublish) {
    this.status = 'Not Published';
  }

  // Handle activity timestamp updates based on status changes
  if (this.isModified('status')) {
    const now = new Date();
    
    // Initialize activityTimestamps if it doesn't exist
    if (!this.activityTimestamps) {
      this.activityTimestamps = {};
    }
    
    switch (this.status) {
      case 'Assigned':
        if (!this.activityTimestamps.assignedAt) {
          this.activityTimestamps.assignedAt = now;
        }
        break;
      case 'In Progress':
        if (!this.activityTimestamps.workStartedAt) {
          this.activityTimestamps.workStartedAt = now;
        }
        break;
      case 'Completed':
        if (!this.activityTimestamps.completedAt) {
          this.activityTimestamps.completedAt = now;
        }
        break;
      case 'Closed':
        if (!this.activityTimestamps.paymentProcessedAt) {
          this.activityTimestamps.paymentProcessedAt = now;
        }
        this.closedAt = now;
        break;
      default:
        // For other statuses, don't modify closedAt unless it was previously set
        if (this.status !== 'Closed' && this.closedAt) {
          this.closedAt = undefined;
        }
    }
  }

  // Maintain acceptedEngineersCount consistency with assignedPersonnel entries.
  try {
    const acceptedAssigned = (this.assignedPersonnel || []).filter(p => p.assignmentStatus === 'accepted');
    if (typeof this.acceptedEngineersCount !== 'number' || this.acceptedEngineersCount !== acceptedAssigned.length) {
      // Update the count to be authoritative from assignedPersonnel
      this.acceptedEngineersCount = acceptedAssigned.length;
    }

    // If ticket is in 'Assigned' or 'In Progress' but no accepted assigned personnel exist,
    // reset the status back to 'Open' to avoid tickets being locked into a state without engineers.
    // Only auto-revert if there are no accepted assigned personnel AND the
    // acceptedEngineersCount is zero. This avoids reverting during atomic
    // accept operations where counters and arrays may be updated in separate
    // writes.
    if ((this.status === 'Assigned' || this.status === 'In Progress') && acceptedAssigned.length === 0 && (!this.acceptedEngineersCount || this.acceptedEngineersCount === 0)) {
      // Special-case: If this change was intentional (i.e., saving in admin assign flow), the admin
      // code should have set assignedPersonnel; changing here will revert transient states.
      // To avoid noisy interaction logs, only push an interaction if the status is actually being changed.
      const prev = this.status;
      this.status = 'Open';
      if (!this.interactions) this.interactions = [];
      this.interactions.push({ event: `Auto-reverted status from ${prev} to Open due to missing assigned engineers`, actor: 'System' });
    }
  } catch (e) {
    console.warn('[TICKET HOOK] Could not ensure acceptedEngineersCount consistency', e?.message || e);
  }

  next();
});

// Add indexes for common queries
ticketSchema.index({ companyId: 1 });
ticketSchema.index({ status: 1 });
// Index for assigned personnel lookup
ticketSchema.index({ 'assignedPersonnel.userId': 1 });
ticketSchema.index({ createdAt: -1 });
// Compound index used for paginated lists by status newest-first
ticketSchema.index({ status: 1, createdAt: -1 });
// Index for SPOC lookup (replaces legacy clients)
ticketSchema.index({ spocs: 1 });
ticketSchema.index({ serviceProviders: 1 });
// Index on visibility to quickly filter by who can see the ticket
ticketSchema.index({ visibility: 1 });
// Index for service provider acceptance tracking
ticketSchema.index({ 'acceptedByServiceProvider.isAccepted': 1 });

ticketSchema.index({ 'acceptedByServiceProvider.serviceProviderId': 1 });

// Ensure findOneAndUpdate operations also keep counts and status consistent.
ticketSchema.post('findOneAndUpdate', async function (doc) {
  try {
    if (!doc) return;
    const model = mongoose.model('Ticket');
    const accepted = (doc.assignedPersonnel || []).filter(p => p.assignmentStatus === 'accepted');
    const updates = {};
    const required = doc.requiredEngineers || 1;
    if (doc.acceptedEngineersCount !== accepted.length) updates.acceptedEngineersCount = accepted.length;
    if (doc.status === 'Open' && accepted.length > 0 && accepted.length >= required) {
      updates.status = 'Assigned';
    }
    // Only auto-revert when acceptedEngineersCount is 0 to avoid reverting after an accept.
    if ((doc.status === 'Assigned' || doc.status === 'In Progress') && accepted.length === 0 && (!doc.acceptedEngineersCount || doc.acceptedEngineersCount === 0)) {
      updates.status = 'Open';
    }
    if (Object.keys(updates).length > 0) {
      updates.interactions = doc.interactions || [];
      updates.interactions.push({ event: 'Auto-sanitized after update', actor: 'System' });
      // Use raw collection update to avoid triggering other mongoose hooks and potential recursion.
      await mongoose.connection.collection('tickets').updateOne({ _id: doc._id }, { $set: updates });
    }
  } catch (e) {
    console.warn('[TICKET HOOK] post findOneAndUpdate sanitize failed', e?.message || e);
  }
});

// If updates are done via updateOne/updateMany, sanitize after update by fetching the doc.
ticketSchema.post('updateOne', { document: false, query: true }, async function (res) {
  try {
    const TicketModel = mongoose.model('Ticket');
    const doc = await TicketModel.findOne(this.getQuery());
    if (!doc) return;
    const accepted = (doc.assignedPersonnel || []).filter(p => p.assignmentStatus === 'accepted');
    const update = {};
    const required = doc.requiredEngineers || 1;
    if (doc.acceptedEngineersCount !== accepted.length) update.acceptedEngineersCount = accepted.length;
    if (doc.status === 'Open' && accepted.length > 0 && accepted.length >= required) {
      update.status = 'Assigned';
    }
    // Only auto-revert when acceptedEngineersCount is 0.
    if ((doc.status === 'Assigned' || doc.status === 'In Progress') && accepted.length === 0 && (!doc.acceptedEngineersCount || doc.acceptedEngineersCount === 0)) update.status = 'Open';
    if (Object.keys(update).length > 0) {
      update.interactions = doc.interactions || [];
      update.interactions.push({ event: 'Auto-sanitized after updateOne', actor: 'System' });
      // Use raw collection update to avoid triggering additional mongoose middleware and recursion.
      await mongoose.connection.collection('tickets').updateOne({ _id: doc._id }, { $set: update });
    }
  } catch (e) {
    console.warn('[TICKET HOOK] post updateOne sanitize failed', e?.message || e);
  }
});

module.exports = mongoose.model('Ticket', ticketSchema);

// Ensure findOneAndUpdate operations also keep counts and status consistent.
ticketSchema.post('findOneAndUpdate', async function (doc) {
  try {
    if (!doc) return;
    const model = mongoose.model('Ticket');
    const accepted = (doc.assignedPersonnel || []).filter(p => p.assignmentStatus === 'accepted');
    const updates = {};
    const required = doc.requiredEngineers || 1;
    if (doc.acceptedEngineersCount !== accepted.length) updates.acceptedEngineersCount = accepted.length;
    if (doc.status === 'Open' && accepted.length > 0 && accepted.length >= required) {
      updates.status = 'Assigned';
    }
    if ((doc.status === 'Assigned' || doc.status === 'In Progress') && accepted.length === 0) {
      updates.status = 'Open';
    }
    if (Object.keys(updates).length > 0) {
      updates.interactions = doc.interactions || [];
      updates.interactions.push({ event: 'Auto-sanitized after update', actor: 'System' });
      await model.findByIdAndUpdate(doc._id, { $set: updates });
    }
  } catch (e) {
    console.warn('[TICKET HOOK] post findOneAndUpdate sanitize failed', e?.message || e);
  }
});

