const Joi = require('joi');

const validationSchemas = {
  createTicket: Joi.object({
    // Accept either companyId (ObjectId string) or companyName (string) because admin panel may send name
    companyId: Joi.string().optional(),
    companyName: Joi.string().trim().max(200).optional(),
    // Support both 'title'/'description' and legacy 'workDescription' used by the model/admin panel
    title: Joi.string().trim().max(200).optional(),
    description: Joi.string().trim().max(2000).optional(),
  // Allow empty string here because file-only uploads are permitted; the
  // create route will enforce that at least one of text or files is present.
  workDescription: Joi.string().trim().max(2000).allow('').optional(),
    siteAddress: Joi.string().trim().max(500).required(),
    latitude: Joi.number().optional(),
    longitude: Joi.number().optional(),
    amount: Joi.number().positive().required(),
    expertiseRequired: Joi.alternatives().try(
      Joi.array().items(Joi.string()).min(1),
      Joi.string()
    ).required(),
    requiredEngineers: Joi.number().integer().min(1).default(1),
    deadline: Joi.date().optional(),
    activityStart: Joi.date().optional(),
    activityEnd: Joi.date().optional(),
    activityWindows: Joi.array().items(Joi.object({
      date: Joi.date().required(),
      timeFrom: Joi.string().pattern(/^\d{2}:\d{2}$/).optional(),
      timeTo: Joi.string().pattern(/^\d{2}:\d{2}$/).optional()
    })).optional(),
    publishAction: Joi.string().valid('publish', 'notPublish').optional(),
  }),

  updateTicket: Joi.object({
    status: Joi.string().valid('Open', 'Assigned', 'In Progress', 'Completed', 'Pending Payment', 'On Hold', 'Closed').optional(),
    assignedTo: Joi.string().optional(),
    description: Joi.string().optional().max(2000),
  }),

  createUser: Joi.object({
    fullName: Joi.string().trim().min(3).max(100).required(),
    email: Joi.string().email().required(),
    role: Joi.string().valid('Admin', 'Company Admin', 'Engineer', 'Supervisor', 'NetCovet Manager', 'Manager', 'Site In-charge', 'PM', 'Client').optional(),
    phoneNumber: Joi.string().pattern(/^[0-9]{10}$/).optional(),
    password: Joi.string().min(6).optional(),
  }),

  createCompany: Joi.object({
    name: Joi.string().required().max(200),
    email: Joi.string().email().required(),
    phoneNumber: Joi.string().pattern(/^[0-9]{10}$/),
    address: Joi.string(),
    region: Joi.string(),
  }),

  updateCompany: Joi.object({
    name: Joi.string().max(200),
    email: Joi.string().email(),
    phoneNumber: Joi.string().pattern(/^[0-9]{10}$/),
    address: Joi.string(),
    region: Joi.string(),
  }),

  createMessage: Joi.object({
    conversationId: Joi.string().required(),
    text: Joi.string().trim().max(5000),
    fileKey: Joi.string().optional(),
  }),

  createConversation: Joi.object({
    ticketId: Joi.string().optional(),
    participants: Joi.array().items(Joi.string()).min(1).required(),
  }),

  // Authentication / profile schemas (shared across routes)
  login: Joi.object({
    email: Joi.string().email().required(),
    password: Joi.string().min(6).required()
  }),

  register: Joi.object({
    fullName: Joi.string().trim().min(3).max(100).required(),
    phoneNumber: Joi.string().pattern(/^[+]?[0-9]{7,15}$/).required(),
    email: Joi.string().email().required(),
    upiId: Joi.string().max(100).optional(),
    expertise: Joi.string().max(1000).required(), // comma-separated on client
    serviceAreas: Joi.string().max(1000).required(),
    aadhaarFile: Joi.string().required(),
    governmentIdFile: Joi.string().required(),
    addressProofFile: Joi.string().required(),
    profilePicture: Joi.string().required()
  }),

  updateProfile: Joi.object({
    fullName: Joi.string().trim().min(3).max(100).optional(),
    phoneNumber: Joi.string().pattern(/^[+]?[0-9]{7,15}$/).optional(),
    expertise: Joi.string().max(1000).optional(),
    serviceAreas: Joi.string().max(1000).optional(),
    upiId: Joi.string().max(100).optional()
  }),

  // Bulk create tickets payload (used by admin bulk upload)
  bulkCreateTickets: Joi.object({
    tickets: Joi.array().items(Joi.object({
      companyName: Joi.string().required(),
      workDescription: Joi.string().required(),
      amount: Joi.number().positive().required(),
      siteAddress: Joi.string().optional(),
      expertiseRequired: Joi.alternatives().try(Joi.string(), Joi.array().items(Joi.string())).optional()
    }).unknown(true)).min(1).required()
  }),
  // Allow controlling publication behavior after bulk upload (optional)
  publishAction: Joi.string().valid('publish','notPublish').optional(),

  // Ticket update related schemas
  changeTicketStatus: Joi.object({
    status: Joi.string().valid('Open', 'Assigned', 'In Progress', 'Completed', 'Pending Payment', 'Closed', 'On-Hold').required(),
    reason: Joi.string().optional(),
    remarks: Joi.string().optional()
  }),

  ticketVisibility: Joi.object({
    visibility: Joi.string().valid('Direct Engineer', 'Service Provider', 'Visible to All').required()
  }),

  ticketSettings: Joi.object({
    visibleTo: Joi.array().items(Joi.string()).optional(),
    hideAmountFrom: Joi.array().items(Joi.string().valid('Engineer', 'Service Provider', 'Client')).optional(),
    contactPerson: Joi.object({
      role: Joi.string().valid('Manual', 'Project (SPOC)', 'On-site Local Contact', 'Client', 'Service Provider').required(),
      name: Joi.when('role', { is: 'Manual', then: Joi.string().required(), otherwise: Joi.string().optional() }),
      phoneNumber: Joi.when('role', { is: 'Manual', then: Joi.string().required(), otherwise: Joi.string().optional() }),
      email: Joi.string().email().optional(),
      userId: Joi.string().optional()
    }).optional()
    ,
    // Optional activity window fields (ISO date strings or Date)
    activityStart: Joi.date().optional(),
    activityEnd: Joi.date().optional()
    ,
    activityWindows: Joi.array().items(Joi.object({
      date: Joi.date().required(),
      timeFrom: Joi.string().pattern(/^\d{2}:\d{2}$/).optional(),
      timeTo: Joi.string().pattern(/^\d{2}:\d{2}$/).optional()
    })).optional()
  }),

  // Enhanced workflow validation schemas
  startWork: Joi.object({
    latitude: Joi.number().min(-90).max(90).required(),
    longitude: Joi.number().min(-180).max(180).required()
  }),

  requestCompletion: Joi.object({
    completionNotes: Joi.string().max(2000).optional(),
    completionImages: Joi.array().items(Joi.string()).optional()
  }),

  reviewCompletion: Joi.object({
    action: Joi.string().valid('approve', 'reject').required(),
    reviewNotes: Joi.string().max(1000).optional()
  }),

  processPayment: Joi.object({
    paymentMethod: Joi.string().valid('Manual', 'UPI', 'Bank Transfer', 'Cash').optional(),
    paymentReference: Joi.string().max(200).optional(),
    paymentAmount: Joi.number().positive().optional()
  }),
};

module.exports = validationSchemas;
