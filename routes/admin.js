const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Ticket = require('../models/Ticket');
const Company = require('../models/Company');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const pagination = require('../middleware/pagination');
const { validate } = require('../middleware/validate');

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Configure Multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({ storage });
const centralUpload = require('../middleware/multer-config');

const { logSecurityEvent } = require('../middleware/securityMonitoring');

// Validate memory-uploaded file (check magic-bytes and size)
function validateMemoryUpload(req, res, next) {
    try {
        if (!req.file) return next();
        const maxBytes = parseInt(process.env.MAX_UPLOAD_BYTES || String(5 * 1024 * 1024), 10);
        if (req.file.size > maxBytes) {
            // Log the rejected upload for auditing
            logSecurityEvent({
                type: 'FILE_UPLOAD_REJECTED',
                reason: 'FILE_TOO_LARGE',
                user: req.user?.email || 'anonymous',
                userId: req.user?.id,
                originalFilename: req.file.originalname,
                route: req.originalUrl,
            }).catch(() => {});
            return res.status(400).json({ message: 'File too large' });
        }
        const detected = centralUpload.detectMimeFromBuffer(req.file.buffer.slice(0, 512));
        if (!detected) {
            logSecurityEvent({
                type: 'FILE_UPLOAD_REJECTED',
                reason: 'UNDETECTABLE_MIME',
                user: req.user?.email || 'anonymous',
                userId: req.user?.id,
                originalFilename: req.file.originalname,
                route: req.originalUrl,
            }).catch(() => {});
            return res.status(400).json({ message: 'Could not validate uploaded file' });
        }
        // allow images and pdfs only
        if (!(detected.startsWith('image/') || detected === 'application/pdf')) {
            logSecurityEvent({
                type: 'FILE_UPLOAD_REJECTED',
                reason: 'DISALLOWED_FILE_TYPE',
                detectedMime: detected,
                user: req.user?.email || 'anonymous',
                userId: req.user?.id,
                originalFilename: req.file.originalname,
                route: req.originalUrl,
            }).catch(() => {});
            return res.status(400).json({ message: 'File type not allowed' });
        }
        return next();
    } catch (err) {
        console.error('Memory upload validation error:', err);
        logSecurityEvent({
            type: 'FILE_UPLOAD_REJECTED',
            reason: 'VALIDATION_EXCEPTION',
            error: err.message,
            user: req.user?.email || 'anonymous',
            userId: req.user?.id,
            originalFilename: req.file?.originalname,
            route: req.originalUrl,
        }).catch(() => {});
        return res.status(400).json({ message: 'Invalid file upload' });
    }
}

const COMPANY_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes
let companiesCache = { data: null, timestamp: 0 };
const { authMiddleware, adminMiddleware, getUserById } = require('../middleware/authMiddleware');
const { sendApprovalEmail } = require('../utils/mailer');

// GET all engineers by status with pagination
router.get('/engineers/:status', authMiddleware, pagination, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to view engineers.' });
    }
}, async (req, res) => {
    try {
        const { status } = req.params;
        if (!['pending', 'approved'].includes(status)) {
            return res.status(400).json({ message: 'Invalid status provided' });
        }
        const { skip, limit } = req.pagination;
        const engineers = await User.find({ status, role: 'Engineer' }).select('-password').skip(skip).limit(limit).lean();
        const total = await User.countDocuments({ status, role: 'Engineer' });
        req.sendPaginated(engineers, total);
    } catch (error) {
        res.status(500).json({ message: 'Server error fetching engineers' });
    }
});

// ADMIN: Get service providers (approved or all) - paginated
router.get('/service-providers', authMiddleware, pagination, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager') next(); else return res.status(403).json({ message: 'Not authorized to view service providers.' });
}, async (req, res) => {
    try {
        const { skip, limit } = req.pagination;
        const { status } = req.query; // optional status filter
        let query = { role: 'Service Provider' };
        if (status) query.status = status;
        const users = await User.find(query).select('_id fullName email phoneNumber status region').skip(skip).limit(limit).lean();
        const total = await User.countDocuments(query);
        req.sendPaginated(users, total);
    } catch (err) {
        console.error('Error fetching service providers for admin:', err);
        res.status(500).json({ message: 'Failed to fetch service providers.' });
    }
});

// PUT Approve or reject an engineer's application
router.put('/engineers/:userId/:action', authMiddleware, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to perform this action.' });
    }
}, getUserById, async (req, res) => {
    try {
        const { action } = req.params;
        if (!['approve', 'reject'].includes(action)) {
            return res.status(400).json({ message: 'Invalid action provided' });
        }
        const user = req.targetUser;
        
        if (action === 'approve') {
            const temporaryPassword = Math.random().toString(36).slice(-8);
            user.status = 'approved';
            user.password = temporaryPassword; // The pre-save hook will hash this
            user.isPasswordTemporary = true;
            await sendApprovalEmail(user.email, user.fullName, user.employeeId, temporaryPassword);
        } else { // action === 'reject'
            user.status = 'rejected';
        }

        await user.save();
        res.json({ message: `User successfully ${action}d.` });
    } catch (error) {
        console.error(`Error during user ${req.params.action}:`, error);
        res.status(500).json({ message: 'Server error' });
    }
});
router.put('/tickets/:ticketId/assign', authMiddleware, async (req, res, next) => {
    // Allow Admin, NetCovet Manager and Company Admin (case-insensitive)
    const role = (req.user && req.user.role) ? String(req.user.role).toLowerCase() : '';
    const allowed = ['admin', 'netcovet manager', 'company admin'];
    if (role && allowed.includes(role)) {
        next();
    } else {
        console.warn(`[AUTHZ] User ${req.user?._id} with role='${req.user?.role}' not authorized to assign tickets`);
        res.status(403).json({ message: 'Not authorized to assign tickets.' });
    }
}, async (req, res) => {
    try {
        // Accept either a single engineerId or an array engineerIds
        let { engineerId, engineerIds } = req.body;
        const ticket = await Ticket.findById(req.params.ticketId);

        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }
        if (ticket.status !== 'Open') {
            return res.status(400).json({ message: 'Only open tickets can be assigned.' });
        }

        // Normalize to array of strings
        let targets = [];
        if (engineerIds && Array.isArray(engineerIds)) targets = engineerIds.map(String);
        else if (engineerId) targets = [String(engineerId)];
        else return res.status(400).json({ message: 'No engineerId(s) provided.' });

        // Load users and prepare pushes without overwriting existing assignedPersonnel
        const users = await User.find({ _id: { $in: targets } }).select('_id fullName role');
        if (!users || users.length === 0) {
            return res.status(404).json({ message: 'No valid engineers found for provided ids.' });
        }

        const fiveMinutes = 5 * 60 * 1000;

        // For each user, decide: if there is an accessRequest for them and it's valid, mark accepted, else push pending entry
        for (const user of users) {
            const uid = user._id.toString();

            // Skip if already assigned or present
            const already = ticket.assignedPersonnel && ticket.assignedPersonnel.some(p => p.userId && p.userId.toString() === uid);
            if (already) continue;

            const accessRequest = ticket.accessRequests && ticket.accessRequests.find(r => r.userId.toString() === uid);
            if (accessRequest) {
                if (new Date() - accessRequest.requestedAt > fiveMinutes) {
                    // expired - remove it and skip
                    ticket.accessRequests = ticket.accessRequests.filter(r => r.userId.toString() !== uid);
                    continue;
                }

                // Accept immediately
                ticket.assignedPersonnel.push({
                    userId: user._id,
                    name: user.fullName,
                    role: user.role || 'Engineer',
                    assignmentStatus: 'accepted'
                });
                ticket.acceptedEngineersCount = (ticket.acceptedEngineersCount || 0) + 1;
                ticket.interactions.push({ event: `Assigned to ${user.fullName} from access request`, actor: 'Admin' });
                // remove the accessRequest record
                ticket.accessRequests = ticket.accessRequests.filter(r => r.userId.toString() !== uid);
            } else {
                // Send pending assignment (push) - do not overwrite other pending entries
                // Special-case: If admin is assigning a Service Provider directly, interpret
                // it as the SP accepting the ticket (Admin override) and mark as accepted.
                if (user.role === 'Service Provider') {
                    // If ticket already accepted by a different SP, skip
                    if (ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted && ticket.acceptedByServiceProvider.serviceProviderId.toString() !== uid) {
                        // skip - don't add another SP as accepted
                        continue;
                    }

                    // Instead of force-accepting, create a pending request for the SP so
                    // the SP may accept from their own dashboard. This mirrors the
                    // engineer pending flow and allows SPs to accept themselves.
                    ticket.assignedPersonnel.push({
                        userId: user._id,
                        name: user.fullName,
                        role: 'Service Provider',
                        assignmentStatus: 'pending',
                        requestedBy: req.user._id,
                        requestedAt: new Date()
                    });
                    ticket.accessRequests = ticket.accessRequests || [];
                    ticket.accessRequests.push({ userId: user._id, requestedAt: new Date() });
                    ticket.interactions.push({ event: `Service Provider ${user.fullName} requested to accept`, actor: 'Admin' });
                    continue; // move to next user
                }
                ticket.assignedPersonnel.push({
                    userId: user._id,
                    name: user.fullName,
                    role: user.role || 'Engineer',
                    assignmentStatus: 'pending',
                    requestedBy: req.user._id,
                    requestedAt: new Date()
                });
                ticket.interactions.push({ event: `Assignment request sent to ${user.fullName}`, actor: 'Admin' });
            }
        }

        // If after processing acceptedEngineersCount reaches requiredEngineers, set status to Assigned (do not auto-start work)
        if ((ticket.acceptedEngineersCount || 0) >= (ticket.requiredEngineers || 1)) {
            ticket.status = 'Assigned';
            // Cancel any remaining pending entries since quota met
            ticket.assignedPersonnel = ticket.assignedPersonnel.map(p => ({
                ...p,
                assignmentStatus: p.assignmentStatus === 'pending' ? 'cancelled' : p.assignmentStatus
            }));
            // Also clear any remaining access requests since engineers have been assigned
            ticket.accessRequests = [];
        }

        await ticket.save();
        // Notify the assigned users about the assignment request via socket
        try {
            const io = req.app.get('io');
            if (io) {
                users.forEach(u => {
                    try {
                        io.to(`user:${u._id.toString()}`).emit('ticket_updated', {
                            _id: ticket._id,
                            status: ticket.status,
                            updatedAt: ticket.updatedAt || new Date(),
                            companyId: ticket.companyId
                        });
                        console.log('[DEBUG] Emitted ticket_updated to user room for assignment:', `user:${u._id.toString()}`);
                    } catch (e) { console.warn('[DEBUG] Failed to emit assignment notification to user', u._id, e?.message || e); }
                });
            }
        } catch (e) { console.warn('[DEBUG] Admin assign - socket emit failure', e?.message || e); }
        res.json({ message: 'Assignment requests processed.', ticket });
    } catch (err) {
        console.error('Assignment Error:', err);
        res.status(500).json({ message: 'Server Error during assignment' });
    }
});

// ADMIN: Create a new user (Company Admin, Client, etc.)
router.post('/users', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { fullName, email, password, role, companyId } = req.body;

        if (!fullName || !email || !password || !role) {
            return res.status(400).json({ message: 'Please enter all required fields.' });
        }

        const userExists = await User.findOne({ email });
        if (userExists) {
            return res.status(400).json({ message: 'User with that email already exists.' });
        }

        if (role === 'Company Admin' && !companyId) {
            return res.status(400).json({ message: 'Company ID is required for Company Admin role.' });
        }

        const user = new User({
            fullName,
            email,
            password, // Password will be hashed by pre-save hook
            role,
            companyId: role === 'Company Admin' ? companyId : undefined,
            status: 'approved', // Newly created users are approved by default
            isPasswordTemporary: false, // Not temporary as admin sets it
        });

        await user.save();

        res.status(201).json({ message: `User ${fullName} (${role}) created successfully.` });

    } catch (error) {
        console.error('Error creating user:', error);
        res.status(500).json({ message: 'Server error during user creation.' });
    }
});

// ADMIN: Sanitize ticket states — find tickets where status is Assigned/In Progress
// but no 'accepted' assignedPersonnel exists, or counts mismatch. This endpoint can
// be used to repair inconsistencies found by logs or scripts.
router.post('/tickets/sanitize', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        // also include tickets that are still 'Open' but already have accepted assignedPersonnel
        const tickets = await Ticket.find({
            $or: [
                {
                    status: { $in: ['Assigned', 'In Progress'] },
                    $or: [
                        { acceptedEngineersCount: 0 },
                        { acceptedEngineersCount: { $gt: 0 }, assignedPersonnel: { $not: { $elemMatch: { assignmentStatus: 'accepted' } } } }
                    ]
                },
                {
                    status: 'Open',
                    assignedPersonnel: { $elemMatch: { assignmentStatus: 'accepted' } }
                }
            ]
        }).populate('assignedPersonnel.userId', 'fullName role');

        const fixed = [];
        for (const t of tickets) {
            const accepted = (t.assignedPersonnel || []).filter(p => p.assignmentStatus === 'accepted');
            if (accepted.length > 0) {
                t.acceptedEngineersCount = accepted.length;
                const required = t.requiredEngineers || 1;
                // Only set status to Assigned when quota is met, otherwise keep status Open
                if (accepted.length >= required && (!t.status || t.status === 'Open')) {
                    t.status = 'Assigned';
                }
            } else {
                t.status = 'Open';
                t.acceptedEngineersCount = 0;
            }
            t.interactions = t.interactions || [];
            t.interactions.push({ event: 'Sanitized ticket by admin action', actor: req.user.fullName || 'Admin' });
            await t.save();
            fixed.push({ ticketId: t.ticketId || t._id, newStatus: t.status, acceptedEngineersCount: t.acceptedEngineersCount });
        }

        res.json({ message: 'Sanitized tickets', fixedCount: fixed.length, details: fixed });
    } catch (err) {
        console.error('Sanitize tickets error', err);
        res.status(500).json({ message: 'Error sanitizing tickets' });
    }
});

// GET user by ID
router.get('/user/:userId', authMiddleware, async (req, res) => {
    try {
        const user = await User.findById(req.params.userId).select('-password');
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }
        res.json(user);
    } catch (error) {
        res.status(500).json({ message: 'Server error fetching user' });
    }
});

// ADMIN: Get all companies
router.get('/companies', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        // Check if data is in cache and not expired
        if (companiesCache.data && (Date.now() - companiesCache.timestamp < COMPANY_CACHE_DURATION)) {
            return res.json(companiesCache.data);
        }

        const companies = await Company.find({});
        // Update cache
        companiesCache = { data: companies, timestamp: Date.now() };
        res.json(companies);
    } catch (error) {
        console.error('Error fetching companies:', error);
        res.status(500).json({ message: 'Server error fetching companies.' });
    }
});

// GET users for chat
router.get('/chat/users', authMiddleware, async (req, res) => {
    try {
        const { role, companyId } = req.user;
        let users = [];

        if (role === 'Admin' || role === 'NetCovet Manager') {
            // Admins and NetCovet Managers can chat with specific users

            // 1. Get engineers assigned to active tickets
            const activeTickets = await Ticket.find({ status: { $in: ['In Progress', 'On-Hold'] } }).select('assignedPersonnel.userId');
            const activeEngineerIds = activeTickets.map(t => t.assignedPersonnel[0]?.userId).filter(id => id);

            // 2. Get other users (non-engineers)
            const otherUsers = await User.find({
                _id: { $ne: req.user._id },
                role: { $ne: 'Engineer' }
            }).select('-password');

            // 3. Get the user objects for the active engineers
            const activeEngineers = await User.find({
                _id: { $in: activeEngineerIds }
            }).select('-password');

            // 4. Combine and deduplicate
            const userMap = new Map();
            otherUsers.forEach(u => userMap.set(u._id.toString(), u));
            activeEngineers.forEach(u => userMap.set(u._id.toString(), u));
            
            users = Array.from(userMap.values());

        } else if (role === 'Company Admin' || role === 'Client') {
            // Company Admins and Clients can only chat with NetCovet Managers
            users = await User.find({ role: 'NetCovet Manager' }).select('-password');
        } else {
            // Engineers can't initiate chats
            users = [];
        }

        res.json(users);
    } catch (error) {
        console.error('Error fetching chat users:', error);
        res.status(500).json({ message: 'Server error fetching chat users.' });
    }
});

// ADMIN: Create a new company
router.post('/companies', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        // ✅ CORRECTED: Destructure gstNo from req.body, remove phone
        const { name, address, gstNo, contactEmail } = req.body;

        // ✅ CORRECTED: Validate gstNo, not phone
        if (!name || !address || !gstNo || !contactEmail) {
            return res.status(400).json({ message: 'Please enter all required company fields.' });
        }

        // Check for uniqueness before creating
        const companyExists = await Company.findOne({
            $or: [
                { name: name },
                { gstNo: gstNo },
                { contactEmail: contactEmail }
            ]
        });
        if (companyExists) {
            let field = '';
            // Make checks case-insensitive for name and email as per schema definition
            if (companyExists.name.toLowerCase() === name.toLowerCase()) field = 'name';
            else if (companyExists.gstNo === gstNo.toUpperCase()) field = 'GST number'; // Compare uppercase GST
            else if (companyExists.contactEmail.toLowerCase() === contactEmail.toLowerCase()) field = 'contact email';
            return res.status(400).json({ message: `A company with this ${field} already exists.` });
        }

        const company = new Company({
            name,
            address,
            gstNo, // ✅ CORRECTED: Pass gstNo to the constructor
            contactEmail
            // Removed 'phone' from here as it's not in your Company schema
        });

        await company.save(); // companyId will be auto-generated by the pre-save hook
        // Invalidate cache after creating a new company
        companiesCache = { data: null, timestamp: 0 };

        res.status(201).json({
            message: `Company ${name} created successfully.`,
            company: {
                _id: company._id,
                companyId: company.companyId, // Include the auto-generated companyId
                name: company.name,
                address: company.address,
                gstNo: company.gstNo,
                contactEmail: company.contactEmail
            }
        });

    } catch (error) {
        console.error('Error creating company:', error);
        // Handle Mongoose validation errors specifically
        if (error.name === 'ValidationError') {
            const messages = Object.values(error.errors).map(val => val.message);
            return res.status(400).json({ message: `Validation failed: ${messages.join(', ')}` });
        }
        res.status(500).json({ message: 'Server error during company creation.' });
    }
});

// ADMIN: Add a certificate for a user
router.post('/users/:userId/certificates', authMiddleware, adminMiddleware, upload.single('certificate'), validateMemoryUpload, async (req, res) => {
    try {
        const { userId } = req.params;
        const { name, issuedAt } = req.body;

        if (!req.file) {
            return res.status(400).json({ message: 'Certificate file is required.' });
        }
        if (!name) {
            return res.status(400).json({ message: 'Certificate name is required.' });
        }

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ message: 'User not found.' });
        }

        // Upload to Cloudinary
        if (!req.file) {
            return res.status(400).json({ message: 'Certificate file is required.' });
        }

        // Create a data URI for Cloudinary
        const dataUri = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;

        const result = await cloudinary.uploader.upload(dataUri, {
            folder: `certificates/${userId}`,
            resource_type: 'auto'
        });

        const newCertificate = {
            name,
            url: result.secure_url,
            issuedAt: issuedAt ? new Date(issuedAt) : undefined,
        };

        user.certificates.push(newCertificate);
        await user.save();

        res.status(201).json({ message: 'Certificate added successfully.', user });

    } catch (error) {
        console.error('Error adding certificate:', error);
        res.status(500).json({ message: 'Server error while adding certificate.' });
    }
});

module.exports = router;
