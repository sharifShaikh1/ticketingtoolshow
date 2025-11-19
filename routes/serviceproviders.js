const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const User = require('../models/User');
const Ticket = require('../models/Ticket');
const upload = require('../middleware/multer-config');
const pagination = require('../middleware/pagination');
const { validate } = require('../middleware/validate');
const logger = require('../utils/logger');

// Middleware to check if user is Service Provider
const serviceProviderMiddleware = (req, res, next) => {
    if (req.user.role === 'Service Provider') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized. Only Service Provider can access.' });
    }
};

// GET /supervisor/engineers - Fetch engineers onboarded by the service provider with pagination
router.get('/engineers', authMiddleware, serviceProviderMiddleware, pagination, async (req, res) => {
    try {
        const serviceProviderId = req.user._id;
        const { skip, limit } = req.pagination;
        const engineers = await User.find({ onboardedBy: serviceProviderId, status: 'approved' })
            .skip(skip).limit(limit).lean();
        const total = await User.countDocuments({ onboardedBy: serviceProviderId, status: 'approved' });
        req.sendPaginated(engineers, total);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching engineers', error: error.message });
    }
});

// GET /supervisor/my-engineers - Fetch all engineers onboarded by the service provider with pagination
router.get('/my-engineers', authMiddleware, serviceProviderMiddleware, pagination, async (req, res) => {
    try {
        const serviceProviderId = req.user._id;
        const { skip, limit } = req.pagination;
        const engineers = await User.find({ onboardedBy: serviceProviderId })
            .skip(skip).limit(limit).lean();
        const total = await User.countDocuments({ onboardedBy: serviceProviderId });
        req.sendPaginated(engineers, total);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching engineers', error: error.message });
    }
});

// GET /supervisor/chat-users - Fetch users a service provider can chat with
router.get('/chat-users', authMiddleware, serviceProviderMiddleware, async (req, res) => {
    try {
        const netCovetManager = await User.findOne({ role: 'NetCovet Manager' });
        res.json([netCovetManager]);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching chat users', error: error.message });
    }
});

// POST /supervisor/engineers - Onboard a new engineer with validation
// Note: run multer upload first so req.body is populated for validation
router.post('/engineers', authMiddleware, serviceProviderMiddleware, upload.fields([
    { name: 'aadhaar', maxCount: 1 },
    { name: 'governmentId', maxCount: 1 },
    { name: 'addressProof', maxCount: 1 },
    { name: 'profilePicture', maxCount: 1 },
]), upload.validateUploadedFiles, validate('createUser'), async (req, res) => {
    const serviceProviderId = req.user.id;

    try {
        const existingUser = await User.findOne({ email: req.validatedData.email });
        if (existingUser) {
            return res.status(400).json({ message: 'User with this email already exists' });
        }

        const documents = {};
        if (req.files) {
            // Upload files to Cloudinary for permanent storage and cleanup temp files
            const { deleteFileSafe } = require('../utils/fileUtils');
            const uploadToCloud = async (file) => {
                try {
                    const res = await require('cloudinary').v2.uploader.upload(file.path, { resource_type: 'auto', folder: `serviceprovider_docs/${req.user.id}` });
                    return res.secure_url;
                } finally {
                    await deleteFileSafe(file.path);
                }
            };
            if (req.files.aadhaar) documents.aadhaar = await uploadToCloud(req.files.aadhaar[0]);
            if (req.files.governmentId) documents.governmentId = await uploadToCloud(req.files.governmentId[0]);
            if (req.files.addressProof) documents.addressProof = await uploadToCloud(req.files.addressProof[0]);
            if (req.files.profilePicture) documents.profilePicture = await uploadToCloud(req.files.profilePicture[0]);
        }

        const newUser = new User({
            fullName: req.validatedData.fullName,
            email: req.validatedData.email,
            phoneNumber: req.validatedData.phoneNumber,
            password: req.validatedData.password,
            documents,
            expertise: JSON.parse(req.body.expertise || '[]'),
            consent: true,
            role: 'Engineer',
            onboardedBy: serviceProviderId,
            status: 'pending',
        });

        await newUser.save();
        res.status(201).json({ message: 'Engineer onboarded successfully', user: newUser });
    } catch (error) {
        res.status(500).json({ message: 'Error onboarding engineer', error: error.message });
    }
});
// GET /serviceproviders/search - Search tickets accessible to this service provider
// Uses a different route path to avoid collision with /tickets/:status parameterized route
router.get('/search', authMiddleware, serviceProviderMiddleware, async (req, res) => {
    logger.info('[SP-SEARCH-START] Route handler invoked');
    logger.info(`[SP-SEARCH-START] req.query: ${JSON.stringify(req.query)}`);
    logger.info(`[SP-SEARCH-START] req.user._id: ${req.user ? req.user._id : 'NO USER'}`);
    try {
        const { q, status } = req.query;
        logger.info(`[SP-SEARCH] Extracted q="${q}", status="${status}"`);
        if (!q || q.trim().length === 0) {
            logger.info(`[SP-SEARCH] Query is empty, returning 400`);
            return res.status(400).json({ message: 'Search query is required.' });
        }
        logger.info(`[SP-SEARCH] Query is valid, proceeding...`);

    // Build admin-like search query
    const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const safeQ = escapeRegex(q);
    const searchRegex = { $regex: safeQ, $options: 'i' };
        let query = {
            $or: [
                { ticketId: searchRegex },
                { companyName: searchRegex },
                { siteAddress: searchRegex },
                { workDescription: searchRegex }
            ]
        };

        if (status) {
            const normalizedStatus = decodeURIComponent(status).replace(/-/g, ' ').trim();
            if (normalizedStatus.toLowerCase() === 'in progress') {
                query.status = 'In Progress';
                query.assignedPersonnel = { $elemMatch: { assignmentStatus: 'accepted' } };
            } else {
                query.status = normalizedStatus;
            }
        }

        const limit = parseInt(req.query.limit, 10) || 100;

        // Extract region and service provider ID early (needed for logging and filtering)
        const region = (req.user.region || '').toString();
        const serviceProviderId = req.user._id;

        // Fetch candidate tickets using admin-style search
        let tickets = await Ticket.find(query).sort({ createdAt: -1 }).limit(limit).lean();

        // Log the raw DB query and result counts so we can debug search mismatches
        try {
            const sampleCandidateIds = (tickets || []).slice(0, 20).map(t => t._id ? t._id.toString() : (t.id ? t.id.toString() : null)).filter(Boolean);
            logger.info(`[SP SEARCH] ========== START SEARCH ==========`);
            logger.info(`[SP SEARCH] User: ${req.user._id} (${req.user.fullName}), Region: "${region}"`);
            logger.info(`[SP SEARCH] Query term: "${q}"`);
            logger.info(`[SP SEARCH] DB Query: ${JSON.stringify(query)}`);
            logger.info(`[SP SEARCH] Fetched ${tickets.length} candidate tickets from DB`);
            logger.info(`[SP SEARCH] Candidate IDs: ${sampleCandidateIds.slice(0, 10).join(', ')}`);
        } catch (logE) {
            logger.info('[SP SEARCH] Fetched candidates (unable to log)', { err: logE.message });
        }

        // Build a list of engineer IDs onboarded by this SP for access checks
        const engineers = await User.find({ onboardedBy: serviceProviderId }).select('_id').lean();
        const engineerIds = engineers.map(e => e._id.toString());

        // Normalize the search query for comparison
        const qNormalized = q ? q.toString().trim().toLowerCase() : null;

        logger.info(`[SP SEARCH] Service Provider ID: ${serviceProviderId}`);
        logger.info(`[SP SEARCH] Onboarded Engineers: ${engineerIds.length} (IDs: ${engineerIds.slice(0, 5).join(', ')}...)`);
        logger.info(`[SP SEARCH] Starting visibility filter on ${tickets.length} candidates...`);

        // Visibility filter: only keep tickets visible/accessible to this SP
        const visibleTickets = tickets.filter(ticket => {
            if (!ticket) return false;
            
            const ticketLog = `[ticketId=${ticket.ticketId}, status=${ticket.status}, visibility=${ticket.visibility}]`;
            
            // Hide drafts and not-published
            if (ticket.status === 'Draft' || ticket.status === 'Not Published' || ticket.visibility === 'Draft') {
                logger.info(`[SP SEARCH FILTER] ${ticketLog} - REJECTED: Draft or Not Published`);
                return false;
            }
            // If already accepted by another SP, hide
            if (ticket.acceptedByServiceProvider?.isAccepted && ticket.acceptedByServiceProvider.serviceProviderId && ticket.acceptedByServiceProvider.serviceProviderId.toString() !== serviceProviderId) {
                logger.info(`[SP SEARCH FILTER] ${ticketLog} - REJECTED: Already accepted by another SP (${ticket.acceptedByServiceProvider.serviceProviderId})`);
                return false;
            }

            // Special-case: if the user searched for an exact ticketId, allow it regardless of region
            // (still respect Draft/Not Published and accepted-by-other-SP checks above)
            try {
                if (qNormalized && ticket.ticketId && ticket.ticketId.toString().toLowerCase() === qNormalized) {
                    logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (exact ticketId match)`);
                    return true;
                }
            } catch (e) { /* ignore */ }

            // Direct access: serviceProviders array may contain ObjectId or embedded object
            if (Array.isArray(ticket.serviceProviders)) {
                for (const sp of ticket.serviceProviders) {
                    try {
                        if (!sp) continue;
                        if (typeof sp === 'string' && sp === serviceProviderId) {
                            logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (SP in serviceProviders as string)`);
                            return true;
                        }
                        if (sp._id && sp._id.toString() === serviceProviderId) {
                            logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (SP in serviceProviders as object)`);
                            return true;
                        }
                        if (sp.toString && sp.toString() === serviceProviderId) {
                            logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (SP in serviceProviders as ObjectId)`);
                            return true;
                        }
                    } catch (e) { /* ignore */ }
                }
            }

            // Assigned engineers
            if (Array.isArray(ticket.assignedPersonnel)) {
                for (const ap of ticket.assignedPersonnel) {
                    if (!ap || !ap.userId) continue;
                    const uid = (ap.userId._id ? ap.userId._id : ap.userId).toString();
                    if (engineerIds.includes(uid)) {
                        logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (Engineer assigned: ${uid})`);
                        return true;
                    }
                }
            }

            // Interaction-based access
            if (Array.isArray(ticket.interactions) && ticket.interactions.some(i => i && i.actor === req.user.fullName)) {
                logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (SP has interacted)`);
                return true;
            }

            // Visibility flags
            if (ticket.visibility === 'Service Provider' || ticket.visibility === 'Visible to All') {
                // For Open tickets, prefer region match for SPs
                if (ticket.status === 'Open' && region) {
                    try {
                        if (ticket.siteAddress && new RegExp(region, 'i').test(ticket.siteAddress)) {
                            logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (visibility + region match: "${region}" found in "${ticket.siteAddress}")`);
                            return true;
                        }
                    } catch (e) { /* ignore regex errors */ }
                    // Not in region -> reject
                    logger.info(`[SP SEARCH FILTER] ${ticketLog} - REJECTED (visibility OK but NO REGION MATCH: region="${region}", siteAddress="${ticket.siteAddress}")`);
                    return false;
                }
                logger.info(`[SP SEARCH FILTER] ${ticketLog} - ALLOWED (visibility=${ticket.visibility}, status=${ticket.status}, or no region set)`);
                return true;
            }

            // Default: not visible
            logger.info(`[SP SEARCH FILTER] ${ticketLog} - REJECTED (default: no matching visibility rule)`);
            return false;
        });

        logger.info(`[SP SEARCH] ========== END FILTER ==========`);
        logger.info(`[SP SEARCH] Result: ${tickets.length} candidates -> ${visibleTickets.length} visible tickets`);

        // Hide amounts where configured
        const processed = visibleTickets.map(t => {
            const ticket = { ...t };
            if (Array.isArray(ticket.hideAmountFrom) && ticket.hideAmountFrom.includes('Service Provider')) {
                delete ticket.amount;
            }
            return ticket;
        });

        logger.info(`[SP SEARCH] processed.length = ${processed.length}`);
        logger.info(`[SP SEARCH] About to return response with data array`);

        // Add optional debug output when requested by client (debug=true)
        try {
            const candidateIds = (tickets || []).slice(0, 50).map(x => x._id ? x._id.toString() : (x.id ? x.id.toString() : null)).filter(Boolean);
            const visibleIds = (visibleTickets || []).slice(0, 50).map(x => x._id ? x._id.toString() : (x.id ? x.id.toString() : null)).filter(Boolean);
            logger.info(`[SP SEARCH] query="${q}" status="${status || ''}" - candidates=${tickets.length} visible=${visibleTickets.length}`);
            logger.info('[SP SEARCH] candidateIds:', candidateIds.slice(0, 20));
            logger.info('[SP SEARCH] visibleIds:', visibleIds.slice(0, 20));

            if (req.query && req.query.debug === 'true') {
                logger.info('[SP SEARCH] Returning debug response');
                return res.json({
                    data: processed,
                    debug: {
                        candidateCount: tickets.length,
                        visibleCount: visibleTickets.length,
                        candidateIds,
                        visibleIds
                    }
                });
            }
        } catch (logErr) {
            // If debug logging fails for any reason, continue and return normal payload
            logger.info('SP search debug logging failed', { error: logErr && logErr.message ? logErr.message : logErr });
        }

        logger.info(`[SP SEARCH] Returning normal response with ${processed.length} items`);
        return res.json({ data: processed });
    } catch (err) {
        logger.error('SP search error:', err);
        return res.status(500).json({ message: 'Error searching tickets.' });
    }
});

// GET /serviceproviders/ticket-counts - Get ticket counts for all statuses (BEFORE /tickets/:status to avoid collision)
router.get('/ticket-counts', authMiddleware, serviceProviderMiddleware, async (req, res) => {
    try {
        const serviceProviderId = req.user._id;
        const serviceProviderRegion = req.user.region;
        
        const counts = {
            Open: 0,
            'Self-Work Active': 0,
            'SP Queue': 0,
            'Assigned to Engineer': 0,
            'In Progress': 0,
            Completed: 0,
            'Pending Payment': 0,
            Closed: 0,
        };

        // Get engineers onboarded by this service provider
        const engineers = await User.find({ onboardedBy: serviceProviderId }).select('_id');
        const engineerIds = engineers.map(e => e._id);

        // Count Open tickets
        counts.Open = await Ticket.countDocuments({
            status: 'Open',
            'acceptedByServiceProvider.isAccepted': { $ne: true },
            ...(serviceProviderRegion ? {
                siteAddress: { $regex: new RegExp(serviceProviderRegion, 'i') },
                visibility: { $in: ['Service Provider', 'Visible to All'] }
            } : {})
        });

        // Count Self-Work Active: SP accepted and assigned to themselves
        counts['Self-Work Active'] = await Ticket.countDocuments({
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
            'acceptedByServiceProvider.isAccepted': true,
            status: 'Assigned',
            'assignedPersonnel': {
                $elemMatch: {
                    userId: serviceProviderId,
                    role: 'Service Provider',
                    assignmentStatus: 'accepted'
                }
            }
        });

        // Count SP Queue: SP accepted but no engineer accepted yet
        counts['SP Queue'] = await Ticket.countDocuments({
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
            'acceptedByServiceProvider.isAccepted': true,
            $or: [
                { assignedPersonnel: { $size: 0 } },
                { 'assignedPersonnel.assignmentStatus': { $ne: 'accepted' } }
            ]
        });

        // Count Assigned to Engineer: SP accepted and engineer accepted
        counts['Assigned to Engineer'] = await Ticket.countDocuments({
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
            'acceptedByServiceProvider.isAccepted': true,
            status: 'Assigned',
            'assignedPersonnel': {
                $elemMatch: {
                    userId: { $in: engineerIds },
                    assignmentStatus: 'accepted'
                }
            }
        });

        // Count In Progress
        counts['In Progress'] = await Ticket.countDocuments({
            status: 'In Progress',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        });

        // Count Completed
        counts.Completed = await Ticket.countDocuments({
            status: 'Completed',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        });

        // Count Pending Payment
        counts['Pending Payment'] = await Ticket.countDocuments({
            status: 'Pending Payment',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        });

        // Count Closed
        counts.Closed = await Ticket.countDocuments({
            status: 'Closed',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        });

        res.json({ counts });
    } catch (error) {
        console.error('Error fetching service provider ticket counts:', error);
        res.status(500).json({ message: 'Error fetching ticket counts', error: error.message });
    }
});

// GET /serviceproviders/tickets/:status - Fetch tickets by status (MUST be AFTER /ticket-counts to avoid collision)
router.get('/tickets/:status', authMiddleware, serviceProviderMiddleware, async (req, res) => {
    try {
        let { status } = req.params;
        
        // Convert dash-separated status to proper format with spaces
        const statusMap = {
            'open': 'Open',
            'self-work-active': 'Self-Work Active',
            'sp-queue': 'SP Queue',
            'assigned-to-engineer': 'Assigned to Engineer',
            'in-progress': 'In Progress',
            'completed': 'Completed',
            'pending-payment': 'Pending Payment',
            'closed': 'Closed'
        };
        
        status = statusMap[status.toLowerCase()] || status;
        const serviceProviderId = req.user._id;
        let tickets;

        if (status === 'Open') {
            const serviceProviderRegion = req.user.region;
            // Exclude tickets that have already been accepted by a Service Provider.
            // Those tickets are surfaced in the SP Queue instead.
            tickets = await Ticket.find({ 
                status: 'Open',
                'acceptedByServiceProvider.isAccepted': { $ne: true },
                siteAddress: { $regex: new RegExp(serviceProviderRegion, 'i') },
                visibility: { $in: ['Service Provider', 'Visible to All'] }
            });
        } else if (status === 'Self-Work Active') {
            // SP accepted ticket and is assigned themselves (role='Service Provider')
            tickets = await Ticket.find({
                'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
                'acceptedByServiceProvider.isAccepted': true,
                status: 'Assigned',
                'assignedPersonnel': {
                    $elemMatch: {
                        userId: serviceProviderId,
                        role: 'Service Provider',
                        assignmentStatus: 'accepted'
                    }
                }
            });
        } else if (status === 'SP Queue') {
            // SP accepted ticket but no engineer accepted yet (awaiting engineer assignment)
            // Use $not + $elemMatch to ensure we exclude tickets that already have any
            // assignedPersonnel with assignmentStatus 'accepted'. Using $ne on the
            // element field can incorrectly include tickets that have both accepted
            // and non-accepted entries.
            tickets = await Ticket.find({
                'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
                'acceptedByServiceProvider.isAccepted': true,
                $or: [
                    { assignedPersonnel: { $exists: false } },
                    { assignedPersonnel: { $size: 0 } },
                    { assignedPersonnel: { $not: { $elemMatch: { assignmentStatus: 'accepted' } } } }
                ]
            });
        } else if (status === 'Assigned to Engineer') {
            // SP delegated to engineer and engineer accepted
            const engineers = await User.find({ onboardedBy: serviceProviderId }).select('_id');
            const engineerIds = engineers.map(e => e._id);
            tickets = await Ticket.find({
                'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
                'acceptedByServiceProvider.isAccepted': true,
                status: 'Assigned',
                'assignedPersonnel': {
                    $elemMatch: {
                        userId: { $in: engineerIds },
                        assignmentStatus: 'accepted'
                    }
                }
            });
        } else {
            const engineers = await User.find({ onboardedBy: serviceProviderId }).select('_id');
            const engineerIds = engineers.map(e => e._id);
    
            tickets = await Ticket.find({
                status: status,
                $or: [
                    { assignedByServiceProvider: true, 'assignedPersonnel.userId': { $in: engineerIds } },
                    { 'assignedPersonnel.userId': { $in: engineerIds } }
                ]
            });
        }

        res.json(tickets);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching tickets', error: error.message });
    }
});


// GET /serviceproviders/ticket-counts - Get ticket counts (BEFORE /tickets/:status to avoid collision)
router.get('/ticket-counts', authMiddleware, serviceProviderMiddleware, async (req, res) => {
    try {
        const serviceProviderId = req.user._id;
        const serviceProviderRegion = req.user.region; // Assuming region is stored in user object
        const serviceProviderFullName = req.user.fullName; // Assuming fullName is stored in user object

        const counts = {
            Open: 0,
            'Self-Work Active': 0,
            'SP Queue': 0,
            'Assigned to Engineer': 0,
            'In Progress': 0,
            Completed: 0,
            'Pending Payment': 0,
            Closed: 0,
        };

        // 1. Get engineers onboarded by this service provider
        const engineers = await User.find({ onboardedBy: serviceProviderId }).select('_id');
        const engineerIds = engineers.map(e => e._id);

        // Query for Open tickets
        const openTicketsQuery = {
            status: 'Open',
            'acceptedByServiceProvider.isAccepted': { $ne: true },
            ...(serviceProviderRegion ? {
                siteAddress: { $regex: new RegExp(serviceProviderRegion, 'i') },
                visibility: { $in: ['Service Provider', 'Visible to All'] }
            } : {})
        };
        counts.Open = await Ticket.countDocuments(openTicketsQuery);

        // Query for Self-Work Active: SP accepted and assigned to themselves
        const selfWorkQuery = {
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
            'acceptedByServiceProvider.isAccepted': true,
            status: 'Assigned',
            'assignedPersonnel': {
                $elemMatch: {
                    userId: serviceProviderId,
                    role: 'Service Provider',
                    assignmentStatus: 'accepted'
                }
            }
        };
        counts['Self-Work Active'] = await Ticket.countDocuments(selfWorkQuery);

        // Query for SP Queue: SP accepted but no engineer accepted yet
        const spQueueQuery = {
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
            'acceptedByServiceProvider.isAccepted': true,
            $or: [
                { assignedPersonnel: { $exists: false } },
                { assignedPersonnel: { $size: 0 } },
                { assignedPersonnel: { $not: { $elemMatch: { assignmentStatus: 'accepted' } } } }
            ]
        };
        counts['SP Queue'] = await Ticket.countDocuments(spQueueQuery);

        // Query for Assigned to Engineer: SP accepted and engineer accepted
        const assignedToEngineerQuery = {
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId,
            'acceptedByServiceProvider.isAccepted': true,
            status: 'Assigned',
            'assignedPersonnel': {
                $elemMatch: {
                    userId: { $in: engineerIds },
                    assignmentStatus: 'accepted'
                }
            }
        };
        counts['Assigned to Engineer'] = await Ticket.countDocuments(assignedToEngineerQuery);

        // Query for In Progress
        const inProgressQuery = {
            status: 'In Progress',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        };
        counts['In Progress'] = await Ticket.countDocuments(inProgressQuery);

        // Query for Completed
        const completedQuery = {
            status: 'Completed',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        };
        counts.Completed = await Ticket.countDocuments(completedQuery);

        // Query for Pending Payment
        const pendingPaymentQuery = {
            status: 'Pending Payment',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        };
        counts['Pending Payment'] = await Ticket.countDocuments(pendingPaymentQuery);

        // Query for Closed
        const closedQuery = {
            status: 'Closed',
            'acceptedByServiceProvider.serviceProviderId': serviceProviderId
        };
        counts.Closed = await Ticket.countDocuments(closedQuery);

        res.json({ counts });
    } catch (error) {
        console.error('Error fetching service provider ticket counts:', error);
        res.status(500).json({ message: 'Error fetching ticket counts', error: error.message });
    }
});

// Dev helper: return the authenticated user (useful for debugging tokens)
// NOTE: This endpoint is intended for local development and debugging only.
// It requires a valid Authorization Bearer token and will return a subset of user fields.
router.get('/me', authMiddleware, async (req, res) => {
    try {
        if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
        // Return minimal safe user info for debugging
        const safe = {
            _id: req.user._id,
            id: req.user._id,
            fullName: req.user.fullName,
            email: req.user.email,
            role: req.user.role,
            status: req.user.status,
            region: req.user.region
        };
        console.info('[DEV] /serviceproviders/me requested for user:', safe._id);
        return res.json({ user: safe });
    } catch (err) {
        console.error('Dev /me error:', err);
        return res.status(500).json({ message: 'Server error' });
    }
});

module.exports = router;