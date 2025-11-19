const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Ticket = require('../models/Ticket');
const User = require('../models/User');
const Company = require('../models/Company');
const { authMiddleware, adminMiddleware, companyAdminMiddleware, netCovetManagerMiddleware } = require('../middleware/authMiddleware');
const axios = require('axios');
const reteLimit = require('express-rate-limit');
const { sendTicketNotificationEmail } = require('../utils/mailer');
const pagination = require('../middleware/pagination');
const { validate } = require('../middleware/validate');
const {param, validationResult } = require('express-validator');
const fs = require('fs');
const upload = require('../middleware/multer-config');
const cloudinary = require('../utils/cloudinary');
const path = require('path');
const { uploadToS3, getFileStreamFromS3 } = require('../s3');

const CONTACT_ROLE_MAP = {
    'Project (SPOC)': 'SPOC',
  'On-site Local Contact': 'Service Provider',
    'Client': 'Client',
  'Service Provider': 'Service Provider'
};
// Helper function to filter ticket based on visibility settings
const shouldHideTicket = (ticket, user) => {
    // Admin and NetCovet Manager always see everything including Draft tickets
    if (['Admin', 'NetCovet Manager', 'Company Admin'].includes(user.role)) {
        return false;
    }
    
    // Check if user is assigned to this ticket - if so, always show it
    const isAssigned = ticket.assignedPersonnel && ticket.assignedPersonnel.some(ap => 
        ap.userId && ap.userId.toString() === user._id.toString()
    );
    
    if (isAssigned) {
        return false; // Show ticket if user is assigned, regardless of visibility
    }
    
    // Hide tickets accepted by service provider (unless the user is that service provider)
    if (ticket.acceptedByServiceProvider?.isAccepted) {
        // If service provider accepted it, only show to that SP or to admins/managers (already returned above)
        if (user.role === 'Service Provider' && ticket.acceptedByServiceProvider.serviceProviderId.toString() === user._id.toString()) {
            return false; // Show to the SP who accepted it
        }
        return true; // Hide from all others (including other SPs)
    }
    
    // FIXED: Hide Draft and Not Published tickets from everyone except admins
    if (ticket.status === 'Draft' || ticket.visibility === 'Draft' || ticket.status === 'Not Published') {
        return true;
    }
    
    // Handle visibility options
    if (ticket.visibility === 'Direct Engineer') {
        // Only visible to Engineers (and admins already returned above)
        return user.role !== 'Engineer';
    } else if (ticket.visibility === 'Service Provider') {
        // Only visible to Service Providers (and admins already returned above)
        return user.role !== 'Service Provider';
    } else if (ticket.visibility === 'Visible to All') {
        // Visible to everyone
        return false;
    }
    
    // FIXED: Hide tickets with no visibility set or Draft visibility
    if (!ticket.visibility || ticket.visibility === 'Draft') {
        return true;
    }
    
    // Fallback: hide by default to be safe
    return true;
};

// Helper function to hide ticket amount if necessary
const hidePriceIfNeeded = (ticket, user) => {
    // Handle null/undefined ticket
    if (!ticket) {
        return null;
    }
    
    const ticketObject = ticket.toObject ? ticket.toObject() : { ...ticket };
    
    // Check if amount should be hidden from this user's role
    const shouldHideAmount = 
        // Old logic: Engineer and ticket assigned by service provider
        (user.role === 'Engineer' && ticket.assignedByServiceProvider) ||
        // New logic: Check if role is in hideAmountFrom array
        (ticket.hideAmountFrom && ticket.hideAmountFrom.includes(user.role));
    
    if (shouldHideAmount) {
        delete ticketObject.amount;
    }
    
    return ticketObject;
};

const getCollectionLength = (value) => {
    if (!value) {
        return 0;
    }
    if (Array.isArray(value)) {
        return value.length;
    }
    if (typeof value.length === 'number') {
        return value.length;
    }
    return 0;
};

const isTicketPublishReady = (ticket) => {
    if (!ticket) {
        return false;
    }
    const hasVisibility = ticket.visibility && ticket.visibility !== 'Draft';
    const hasContacts = getCollectionLength(ticket.serviceProviders) > 0 ||
        getCollectionLength(ticket.spocs) > 0;
    const hasPriceVisibility = Array.isArray(ticket.hideAmountFrom);
    return Boolean(hasVisibility && hasContacts && hasPriceVisibility);
};

const decodeStatusParam = (req, res, next) => {
  if (req.params.status) {
    req.params.status = decodeURIComponent(req.params.status);
  }
  next();
};

// Helper function for distance calculation (remains unchanged)
function getDistance(coords1, coords2) {
    const R = 6371; // Radius of the Earth in kilometers
    const dLat = (coords2.latitude - coords1.latitude) * (Math.PI / 180);
    const dLon = (coords2.longitude - coords1.longitude) * (Math.PI / 180);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(coords1.latitude * (Math.PI / 180)) * Math.cos(coords2.latitude * (Math.PI / 180)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c; // Distance in km
}

// Helper to strip a leading company/establishment token from an address string to
// improve geocoding accuracy when users paste addresses that include the company name.
function stripLeadingCompanyNameForGeocode(text) {
    if (!text || typeof text !== 'string') return text;
    const parts = text.split(',').map(p => p.trim()).filter(Boolean);
    const hasHouseOrUnit = (s) => /\b(no\.?|unit|flat|apt|plot|house|building|\b\d{1,5}[\/-]?\d{0,5}\b)\b/i.test(s);
    for (let i = 0; i < parts.length; i++) {
        if (hasHouseOrUnit(parts[i])) {
            return parts.slice(i).join(', ');
        }
    }
    const companyKeywords = ['limited', 'ltd', 'pvt', 'llp', 'services', 'solutions', 'tech', 'private', 'inc'];
    const first = (parts[0] || '').toLowerCase();
    if (companyKeywords.some(k => first.includes(k))) {
        return parts.slice(1).join(', ');
    }
    return text;
}

// Normalize multipart/form-data ticket fields (must run after multer)
function parseTicketFormData(req, res, next) {
    try {
        const data = { ...req.body };

        // Parse JSON-encoded arrays sent in FormData
        if (data.expertiseRequired && typeof data.expertiseRequired === 'string') {
            try { data.expertiseRequired = JSON.parse(data.expertiseRequired); } catch (e) { /* leave as-is */ }
        }
        if (data.hideAmountFrom && typeof data.hideAmountFrom === 'string') {
            try { data.hideAmountFrom = JSON.parse(data.hideAmountFrom); } catch (e) { /* leave as-is */ }
        }
        if (data.serviceProviders && typeof data.serviceProviders === 'string') {
            try { data.serviceProviders = JSON.parse(data.serviceProviders); } catch (e) { /* leave as-is */ }
        }
        if (data.spocs && typeof data.spocs === 'string') {
            try { data.spocs = JSON.parse(data.spocs); } catch (e) { /* leave as-is */ }
        }

        // Numeric conversions
        if (data.latitude) data.latitude = parseFloat(data.latitude);
        if (data.longitude) data.longitude = parseFloat(data.longitude);
        if (data.amount) data.amount = parseFloat(data.amount);
        if (data.requiredEngineers) data.requiredEngineers = parseInt(data.requiredEngineers, 10);
        // Parse activityStart/activityEnd if present (accept ISO strings)
        if (data.activityStart) {
            const d = new Date(data.activityStart);
            if (!isNaN(d.getTime())) data.activityStart = d;
        }
        if (data.activityEnd) {
            const d2 = new Date(data.activityEnd);
            if (!isNaN(d2.getTime())) data.activityEnd = d2;
        }
        // Parse activityWindows (JSON array of { date, timeFrom, timeTo }) if present
        if (data.activityWindows && typeof data.activityWindows === 'string') {
            try {
                data.activityWindows = JSON.parse(data.activityWindows);
                if (Array.isArray(data.activityWindows)) {
                    data.activityWindows = data.activityWindows.map(w => {
                        const out = { ...w };
                        if (out.date) {
                            // Normalize date-only strings into Date at local midnight
                            try {
                                const parts = out.date.split('-').map(Number);
                                if (parts.length === 3) {
                                    out.date = new Date(parts[0], parts[1]-1, parts[2]);
                                } else {
                                    const d = new Date(out.date);
                                    if (!isNaN(d.getTime())) out.date = d;
                                }
                            } catch (e) {
                                // leave as-is
                            }
                        }
                        return out;
                    });
                }
            } catch (e) { /* ignore parse errors - leave as-is */ }
        }

        // Attach normalized body for downstream validation
        req.body = data;
        next();
    } catch (err) {
        return res.status(400).json({ message: 'Invalid form data', details: err.message });
    }
}

// --- REFACTORED FUNCTION FOR EMAIL-BASED TICKET CREATION LOGIC ---
const processEmailTicketCreation = async (senderEmail, subject, body, res) => {
    let sender;
    try {
        // 1. Basic validation of incoming email data
        if (!senderEmail || !subject || !body) {
            if (!res.headersSent) {
                return res.status(400).json({ message: 'Missing senderEmail, subject, or body.' });
            }
        }

        // 2. Validate subject for ticket creation intent
        if (!subject.toLowerCase().includes('create ticket')) {
            if (!res.headersSent) {
                return res.status(400).json({ message: 'Subject must contain "create ticket".' });
            }
        }

        // 3. Find sender user in the database
        sender = await User.findOne({ email: senderEmail });
        if (!sender) {
            if (!res.headersSent) {
                return res.status(404).json({ message: 'Sender email not found in our system.' });
            }
        } else {

            // IMPORTANT: Corrected role comparison to match database casing
            if (!(sender.role === 'Admin' || sender.role === 'Company Admin')) {
                if (!res.headersSent) {
                    return res.status(403).json({ message: 'Not authorized to create tickets via email. Only Admin and Company Admin roles are allowed.' });
                }
            }
        }

        // Helper to strip HTML from a string
        const stripHtmlAndDecodeEntities = (htmlString) => {
            // Replace <br> tags with newline
            let text = htmlString.replace(/<br\s*\/?>/gi, '\n'); 
            // Replace common block-level closing HTML tags with newlines
            text = text.replace(/<\/(div|p|li|ul|ol|h[1-6])>/gi, '\n'); 
            // Strip all other HTML tags
            text = text.replace(/<[^>]*>?/gm, ''); 
            // Decode common HTML entities
            text = text.replace(/&amp;/g, '&')
                       .replace(/&lt;/g, '<')
                       .replace(/&gt;/g, '>')
                       .replace(/&quot;/g, '"')
                       .replace(/&#39;/g, "'");
            // Normalize multiple newlines to single, trim, and remove empty lines
            text = text.replace(/\n{2,}/g, '\n')
                       .split('\n')
                       .map(line => line.trim())
                       .filter(line => line !== '')
                       .join('\n');
            return text;
        };

        // --- NEW: More robust parsing using regex directly on the raw body ---
        // This approach tries to extract values based on patterns, rather than relying on line breaks.
        // It's more resilient to varied HTML structures.
        const extractValue = (keyPattern, text) => {
            // Regex to capture value after keyPattern:, stopping before next known key or end of string
            // This is made more flexible by not strictly looking for <div>, but any key pattern
            const regex = new RegExp(`${keyPattern}:\s*(.*?)(?:(?:Work Description|Site Address|Amount|Expertise Required|Company Name):|$)`, 'is'); // 's' flag for dotall, 'i' for case-insensitive
            const match = text.match(regex);
            // After matching, strip any remaining HTML from the captured value
            return match && match[1] ? stripHtmlAndDecodeEntities(match[1].trim()) : null;
        };

        // Extract values from the original HTML body
        const workDescription = extractValue('Work Description', body);
        const siteAddress = extractValue('Site Address', body);
        const amount = extractValue('Amount', body); 
        const expertiseRequired = extractValue('Expertise Required', body);
        const companyNameFromEmail = extractValue('Company Name', body);


        // 5. Validate essential ticket fields extracted from email
        if (!workDescription) {
            if (!res.headersSent) return res.status(400).json({ message: 'Missing "Work Description" in email body. Please ensure it\'s formatted as "Work Description: Your text".' });
        }
        if (!amount) {
            if (!res.headersSent) return res.status(400).json({ message: 'Missing "Amount" in email body. Please ensure it\'s formatted as "Amount: Your number".' });
        }
        if (!expertiseRequired) {
            if (!res.headersSent) return res.status(400).json({ message: 'Missing "Expertise Required" in email body. Please ensure it\'s formatted as "Expertise Required: Your text".' });
        }
        if (!siteAddress) { 
            if (!res.headersSent) return res.status(400).json({ message: 'Missing "Site Address" in email body. Please ensure it\'s formatted as "Site Address: Your address".' });
        }

        // 6. Determine company ID and name based on sender role
        let ticketCompanyId = null;
        let finalCompanyName = 'N/A'; 

        if (sender.role === 'Company Admin') {
            ticketCompanyId = sender.companyId;
            const company = await Company.findById(ticketCompanyId);
            if (company) {
                finalCompanyName = company.name;
            } else {
                console.warn(`Company Admin ${sender.email} is linked to non-existent company ID: ${ticketCompanyId}. Ticket will be created without a specific company name.`);
                if (!res.headersSent) return res.status(400).json({ message: 'Your associated company could not be found. Please contact support.' });
            }
        } else if (sender.role === 'Admin') {
            if (companyNameFromEmail) {
                const company = await Company.findOne({ name: companyNameFromEmail });
                if (company) {
                    ticketCompanyId = company._id;
                    finalCompanyName = company.name;
                } else {
                    if (!res.headersSent) {
                        return res.status(400).json({ message: `Company '${companyNameFromEmail}' not found. Admin must specify a valid company name.` });
                    }
                }
            } else {
                if (!res.headersSent) {
                     return res.status(400).json({ message: 'Admin users must provide "Company Name" in the email body.' });
                }
            }
        }

        // Convert amount to a number
        const parsedAmount = parseFloat(amount.replace(/[^0-9.]/g, '')); 
        if (isNaN(parsedAmount)) {
            if (!res.headersSent) return res.status(400).json({ message: 'Invalid "Amount" format. Please provide a numeric value (e.g., 2500).' });
        }

        // 7. Geocode the address (now optional and fault-tolerant)
        let finalSiteAddress = siteAddress; 
        let finalCoordinates = null; 

        if (siteAddress) { 
            try {
                const geocodeResponse = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
                    params: {
                        address: siteAddress,
                        key: process.env.GOOGLE_MAPS_API_KEY,
                        componentRestrictions: 'country:IN',
                    }
                });
                if (geocodeResponse.data.status !== 'OK' || !geocodeResponse.data.results[0]) {
                    const stripped = stripLeadingCompanyNameForGeocode(siteAddress);
                    if (stripped && stripped !== siteAddress) {
                        const fallback = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
                            params: { address: stripped, key: process.env.GOOGLE_MAPS_API_KEY, componentRestrictions: 'country:IN' }
                        });
                        if (fallback && fallback.data && fallback.data.status === 'OK' && fallback.data.results[0]) {
                            geocodeResponse.data.results[0] = fallback.data.results[0];
                            siteAddress = fallback.data.results[0].formatted_address || stripped;
                        }
                    }
                }
                if (geocodeResponse.data.status === 'OK' && geocodeResponse.data.results[0]) {
                    const { lat, lng } = geocodeResponse.data.results[0].geometry.location;
                    finalSiteAddress = geocodeResponse.data.results[0].formatted_address;
                    finalCoordinates = { latitude: lat, longitude: lng };
                    console.log(`Geocoding successful for: ${siteAddress}`);
                } else {
                    console.warn(`Geocoding failed for address: "${siteAddress}". Status: ${geocodeResponse.data.status}. Proceeding without validated coordinates.`);
                }
            } catch (geocodeError) {
                console.error(`Error during geocoding for address "${siteAddress}":`, geocodeError.message);
                console.warn('Proceeding with ticket creation without validated coordinates due to geocoding error.');
            }
        } else {
            console.warn('No siteAddress provided in email body. Ticket will be created without a site address or coordinates.');
        }

        // 8. Create and save the new ticket
        const newTicket = new Ticket({
            companyId: ticketCompanyId,
            companyName: finalCompanyName, 
            workDescription,
            siteAddress: finalSiteAddress, 
            coordinates: finalCoordinates, 
            amount: parsedAmount, 
            expertiseRequired: expertiseRequired.split(',').map(e => e.trim()).filter(Boolean), 
            status: 'Open',
            paymentStatus: 'Pending',
            createdBy: sender._id,
            interactions: [{ event: 'Ticket created via email', actor: sender.fullName }],
        });

        await newTicket.save();

        // 9. Send success notification email
        const successSubject = `Ticket #${newTicket.ticketId} Created Successfully`;
        const successBody = `
            <p>Dear ${sender.fullName},</p>
            <p>Your ticket has been successfully created with the following details:</p>
            <ul>
                <li><b>Ticket ID:</b> ${newTicket.ticketId}</li>
                <li><b>Work Description:</b> ${newTicket.workDescription}</li>
                <li><b>Site Address:</b> ${newTicket.siteAddress || 'N/A'}</li>
                <li><b>Amount:</b> ₹${newTicket.amount}</li>
                <li><b>Expertise Required:</b> ${newTicket.expertiseRequired.join(', ')}</li>
                <li><b>Status:</b> ${newTicket.status}</li>
            </ul>
            <p>We will notify you of any updates.</p>
            <p>Best Regards,<br>The Field Engineer System Team</p>
        `;
        await sendTicketNotificationEmail(senderEmail, successSubject, successBody);

        // 10. Send successful HTTP response
        if (!res.headersSent) {
            res.status(201).json({ message: 'Ticket created successfully from email.', ticketId: newTicket.ticketId });
        }

    } catch (error) {
        // 11. Handle errors during ticket creation process
        console.error('Error creating ticket from email:', error);
        const errorMessage = error.message || 'Server error creating ticket from email.';

        // 12. Send error notification email (if sender email is available)
        const errorSubject = 'Failed to Create Ticket';
        const errorBody = `
            <p>Dear ${sender ? sender.fullName : senderEmail.split('@')[0]},</p>
            <p>We encountered an issue while trying to create your ticket.</p>
            <p><b>Error:</b> ${errorMessage}</p>
            <p>Please ensure your email subject contains "create ticket" and the body includes all required fields (Work Description, Amount, Expertise Required, Site Address) in the exact format.</p>
            <p>Example for Company Admin:</p>
            <pre>
Work Description: Servers Jam.
Site Address: 456 Industrial Area, Chennai, India
Amount: 2500
Expertise Required: Networking
            </pre>
            <p>Example for Admin:</p>
            <pre>
Company Name: Your Company Name
Work Description: Servers Jam.
Site Address: 456 Industrial Area, Chennai, India
Amount: 2500
Expertise Required: Networking
            </pre>
            <p>If the issue persists, please contact support.</p>
            <p>Best Regards,<br>The Field Engineer System Team</p>
        `;
        if (senderEmail) {
            await sendTicketNotificationEmail(senderEmail, errorSubject, errorBody);
        }
        // 13. Send error HTTP response
        if (!res.headersSent) {
            res.status(500).json({ message: errorMessage });
        }
    }
};

function authorizeRoles(...allowedRoles){
    return(req, res, next)=>{
        if(!allowedRoles.includes(req.user.role)){
            return res.status(403).json({message: 'You do not have permission to perform this.'});

        }
        next();
    }
}

const ticketRateLimiter = reteLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // 5 requests per windowMs
    message:{message: 'Too many requests. Please try again later.'}
})

// --- Replace the previous '/status/:status' route with a shared handler and compatibility routes ---

// Shared handler used by canonical and legacy routes
const listTicketsByStatusHandler = async (req, res, rawStatus) => {
  try {
    // Accept explicit rawStatus (when called from compatibility routes) or from req.params
    let statusParam = rawStatus || (req.params && req.params.status) || '';
    // Normalize and decode
    statusParam = decodeURIComponent(String(statusParam)).replace(/-/g, ' ').trim(); // e.g. "On-Hold" -> "On Hold"
    const allowed = ['Draft', 'Not Published', 'SP Queue', 'Open', 'Assigned', 'In Progress', 'Completed', 'Pending Payment', 'Closed', 'On Hold'];

        if (!allowed.includes(statusParam)) {
      return res.status(400).json({ message: 'Invalid status.' });
    }

    // Build query
    let query = {};
    if (statusParam === 'Draft') {
      query = {
        $or: [
          { status: 'Draft' },
          { visibility: 'Draft' }
        ]
      };
    } else if (statusParam === 'Not Published') {
      // FIXED: Explicitly filter for Not Published status only
      query = { status: 'Not Published' };
        } else if (statusParam === 'Open') {
                // When requesting Open tickets, privileged users (Admin/NetCovet Manager/Company Admin)
                // should see all Open tickets (including those accepted by a Service Provider) because
                // Admins need full visibility. Non-privileged users should not see SP-accepted tickets.
                const privilegedForOpen = req.user && ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
                if (privilegedForOpen) {
                    query = { status: 'Open' };
                } else {
                    // Tickets accepted by a Service Provider are surfaced in the SP Queue endpoint instead.
                    query = { status: 'Open', 'acceptedByServiceProvider.isAccepted': { $ne: true } };
                }
        } else if (statusParam.toLowerCase() === 'in progress') {
            // Admins and managers should be able to view all In Progress tickets
            // (the dashboard counts them regardless of assignedPersonnel entries).
            // Non-privileged users (Engineers/SP) still only see In Progress tickets
            // where they have an accepted assignment entry.
            const isPrivileged = req.user && ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
            query = { status: 'In Progress' };
            if (!isPrivileged) {
                query.assignedPersonnel = { $elemMatch: { assignmentStatus: 'accepted' } };
            }
    } else if (statusParam === 'Assigned') {
      query = { status: 'Assigned' };
    } else if (statusParam === 'Completed') {
      query = { status: 'Completed' };
    } else if (statusParam === 'Pending Payment') {
      query = { status: 'Pending Payment' };
    } else {
      query = { status: statusParam };
    }

        // Special-case: when clients call /status/SP Queue we want to return the
        // same results as the admin-only `/sp-queue` endpoint (tickets accepted by
        // service providers but still awaiting engineer assignment). The canonical
        // status-based route may be called by the admin UI, so implement the same
        // filtering here to avoid mismatches where tickets are accepted by an SP
        // but still have status 'Open' and therefore wouldn't match `status: 'SP Queue'`.
        if (statusParam === 'SP Queue') {
            // Only Admin and NetCovet Manager may view the SP Queue via this path.
            if (!['Admin', 'NetCovet Manager'].includes(req.user.role)) {
                return res.status(403).json({ message: 'Not authorized to view SP queue tickets.' });
            }

            const { skip, limit } = req.pagination || { skip: 0, limit: 20 };
            const rawQuery = {
                'acceptedByServiceProvider.isAccepted': true,
                $or: [
                    { assignedPersonnel: { $exists: false } },
                    { assignedPersonnel: { $size: 0 } },
                    { assignedPersonnel: { $not: { $elemMatch: { assignmentStatus: 'accepted', role: 'Engineer' } } } }
                ]
            };

            let spTickets = await Ticket.find(rawQuery)
                .sort({ 'acceptedByServiceProvider.acceptedAt': -1 })
                .skip(skip)
                .limit(limit)
                .populate('acceptedByServiceProvider.serviceProviderId', 'fullName phoneNumber')
                .populate('assignedPersonnel.userId', 'fullName')
                .lean();

            // Filter out self-assigned and tickets that already have an accepted engineer
            const debugMode = req.query && req.query.debug === 'true';
            const debugInfo = [];
            spTickets = spTickets.filter(ticket => {
                let reason = 'included';
                try {
                    const spSelfAssigned = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => {
                        const apUserId = ap.userId && (ap.userId._id ? ap.userId._id.toString() : ap.userId.toString());
                        const spId = ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.serviceProviderId ? ticket.acceptedByServiceProvider.serviceProviderId.toString() : null;
                        return spId && apUserId === spId && ap.assignmentStatus === 'accepted';
                    });

                    if (spSelfAssigned) {
                        reason = 'excluded: sp_self_assigned';
                        if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason });
                        return false;
                    }

                    const hasAcceptedEngineer = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => ap.assignmentStatus === 'accepted');
                    if (hasAcceptedEngineer) {
                        reason = 'excluded: has_accepted_engineer';
                        if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason });
                        return false;
                    }

                    if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason });
                    return true;
                } catch (e) {
                    console.error('[SP-QUEUE] Filter error for ticket', ticket._id, e);
                    if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason: 'excluded: filter_error', error: e.message });
                    return false;
                }
            });

            const total = await Ticket.countDocuments(rawQuery);
            const payload = {
                data: spTickets.map(ticket => hidePriceIfNeeded(ticket, req.user)),
                pagination: {
                    page: Math.floor((req.pagination && req.pagination.skip) / (req.pagination && req.pagination.limit) || 0) + 1,
                    limit: (req.pagination && req.pagination.limit) || 20,
                    total,
                    pages: Math.ceil(total / ((req.pagination && req.pagination.limit) || 20)),
                    hasNext: Math.floor((req.pagination && req.pagination.skip) / ((req.pagination && req.pagination.limit) || 20)) + 1 < Math.ceil(total / ((req.pagination && req.pagination.limit) || 20)),
                    hasPrev: Math.floor((req.pagination && req.pagination.skip) / ((req.pagination && req.pagination.limit) || 20)) > 0
                }
            };

            if (debugMode) payload.debug = { countFetched: spTickets.length, items: debugInfo };
            return res.json(payload);
        }

        if (req.user && req.user.role === 'Company Admin') {
      query.companyId = req.user.companyId;
    }

        // DEBUG: Log the requester role and id to help troubleshoot count/list mismatches
        try {
            console.debug('[TICKETS] listTicketsByStatusHandler called by user:', { id: req.user?._id?.toString(), role: req.user?.role, requestedStatus: statusParam, query });
        } catch (e) {
            // ignore logging errors
        }

    // Use pagination middleware values, with fallback
    const { skip, limit } = req.pagination || { skip: 0, limit: 20 };

            // DEBUG: If an Admin requests the Open list, log the DB query and returned IDs
            if (req.user && req.user.role === 'Admin' && statusParam === 'Open') {
                try {
                    console.debug('[TICKETS DEBUG] Admin requesting Open tickets. Query:', JSON.stringify(query));
                } catch (e) {}
            }

            const tickets = await Ticket.find(query)
                            .sort({ createdAt: -1 })
                            .skip(skip)
                            .limit(limit)
                            .populate({ path: 'assignedPersonnel.userId', select: 'fullName' })
                            .populate({ path: 'serviceProviders', select: 'fullName phoneNumber' })
                            .populate({ path: 'spocs', select: 'fullName phoneNumber' })
                            .lean();

                // DEBUG: For Draft status and Admin role, log the IDs returned on this page
                try {
                    if ((statusParam === 'Draft' || statusParam === 'Draft') && req.user && req.user.role === 'Admin') {
                        const pageInfo = req.pagination || { page: 1, limit };
                        console.debug('[TICKETS] Draft page fetched', { page: pageInfo.page || Math.floor(skip/limit)+1, limit: pageInfo.limit || limit, ids: tickets.map(t => t._id) });
                    }
                } catch (e) { /* ignore logging errors */ }

            const total = await Ticket.countDocuments(query);

            // DEBUG: Log the IDs returned for Admin Open requests to help diagnose visibility
            if (req.user && req.user.role === 'Admin' && statusParam === 'Open') {
                try {
                    console.debug('[TICKETS DEBUG] Admin Open page IDs:', tickets.map(t => t._id));
                } catch (e) {}
            }

                // FIXED: Apply visibility filtering for non-admin users
                let filteredTickets = tickets;
                const isPrivileged = ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
                if (!isPrivileged) {
                    filteredTickets = tickets.filter(ticket => !shouldHideTicket(ticket, req.user));
                }

                // NORMALIZE: When listing Draft view, some documents may match because their
                // `visibility` is 'Draft' even if `status` is missing or not 'Draft'. The
                // frontend filters strictly on `ticket.status === 'Draft'` which can cause
                // a DB-count vs visible-items mismatch. Normalize such documents so the
                // client sees them in the Draft list.
                try {
                    if (statusParam === 'Draft') {
                        filteredTickets = filteredTickets.map(t => {
                            if ((t.visibility === 'Draft') && (!t.status || t.status !== 'Draft')) {
                                // Set status for display only (do not persist)
                                t.status = 'Draft';
                            }
                            return t;
                        });
                    }
                } catch (e) {
                    // ignore normalization errors
                }

            // Compute a pagination total that reflects what the requesting user can actually see.
            // For privileged users we can use the DB count. For others, we must count the
            // visibility-filtered set across ALL matching documents.
            let paginationTotal = typeof total === 'number' ? total : filteredTickets.length;
            if (!isPrivileged) {
                // Fetch minimal fields for all matching docs (no skip/limit) and apply visibility filter
                const allMatching = await Ticket.find(query)
                    .select('status visibility assignedPersonnel acceptedByServiceProvider companyId')
                    .lean();
                paginationTotal = allMatching.filter(ticket => !shouldHideTicket(ticket, req.user)).length;
            }

            if (req.sendPaginated) {
                return req.sendPaginated(filteredTickets.map(ticket => hidePriceIfNeeded(ticket, req.user)), paginationTotal);
            } else {
                const pages = Math.ceil(paginationTotal / limit);
                return res.json({
                    data: filteredTickets.map(ticket => hidePriceIfNeeded(ticket, req.user)),
                    pagination: { page: Math.floor(skip / limit) + 1, limit, total: paginationTotal, pages, hasNext: Math.floor(skip / limit) + 1 < pages, hasPrev: Math.floor(skip / limit) > 0 }
                });
            }
  } catch (err) {
    console.error('Ticket fetch error:', err);
    return res.status(500).json({ message: 'Could not fetch tickets.' });
  }
};

// Compatibility: create lightweight routes that existed previously so admin-panel doesn't break.
// These map legacy paths like '/Open' or '/In-Progress' to the new handler.
const legacyStatusPaths = ['Draft', 'Not Published', 'SP Queue', 'Open', 'Assigned', 'In Progress', 'Completed', 'Pending Payment', 'On-Hold', 'On Hold', 'Closed'];
legacyStatusPaths.forEach((raw) => {
    // encode segment to match how clients may call it
    const segmentSpace = encodeURIComponent(raw); // e.g. 'Not%20Published'
    // Also accept hyphenated legacy paths like 'Not-Published' which some frontends use
    const segmentHyphen = encodeURIComponent(raw.replace(/\s+/g, '-'));

    const register = (segment) => {
        router.get(
            `/${segment}`,
            authMiddleware,
            pagination,
            authorizeRoles('Admin', 'NetCovet Manager', 'Company Admin'),
            ticketRateLimiter,
            (req, res) => listTicketsByStatusHandler(req, res, raw)
        );
    };

    // Register both if they differ
    register(segmentSpace);
    if (segmentHyphen !== segmentSpace) register(segmentHyphen);
});

// GET ticket counts for all statuses - SINGLE ENDPOINT (not 4 requests)
router.get('/stats/counts', authMiddleware, async (req, res) => {
  try {
    const statuses = ['Draft', 'Not Published', 'SP Queue', 'Open', 'Assigned', 'In Progress', 'Completed', 'Pending Payment', 'Closed', 'On Hold'];
    const counts = {};

        for (const status of statuses) {
            let query = {};
            if (status === 'Draft') {
                query = {
                    $or: [
                        { status: 'Draft' },
                        { visibility: 'Draft' }
                    ]
                };
            } else if (status === 'Not Published') {
                query = { status: 'Not Published' };
            } else if (status === 'In Progress') {
                query = {
                    status: 'In Progress',
                    assignedPersonnel: { $elemMatch: { assignmentStatus: 'accepted' } }
                };
            } else if (status === 'SP Queue') {
                // SP Queue = Open tickets accepted by SP, no engineer assigned yet
                query = {
                    status: 'Open',
                    'acceptedByServiceProvider.isAccepted': true,
                    $or: [
                        { assignedPersonnel: { $exists: false } },
                        { assignedPersonnel: { $size: 0 } },
                        { assignedPersonnel: { $not: { $elemMatch: { assignmentStatus: 'accepted', role: 'Engineer' } } } }
                    ]
                };
            } else if (status === 'Open') {
                // When reporting counts for Open, privileged users should see all Open tickets
                // including those accepted by a Service Provider. Non-privileged users should not.
                const privilegedForCounts = req.user && ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
                if (privilegedForCounts) {
                    query = { status: 'Open' };
                } else {
                    query = { status: 'Open', 'acceptedByServiceProvider.isAccepted': { $ne: true } };
                }
            } else {
                query = { status };
            }

            if (req.user.role === 'Company Admin') {
                query.companyId = req.user.companyId;
            }

            // For privileged roles (Admin/NetCovet Manager/Company Admin) return DB counts directly.
            // For other roles, apply the same visibility logic used when listing tickets so the
            // counts reflect what the user actually sees in the UI. This prevents off-by-one
            // differences where a ticket matches the DB query but is hidden by visibility rules.
            const isPrivileged = ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
                                if (isPrivileged) {
                                        counts[status] = await Ticket.countDocuments(query);
                                        // DEBUG: If Admin and Draft, log full list of IDs counted
                                        try {
                                            if (status === 'Draft' && req.user && req.user.role === 'Admin') {
                                                const ids = await Ticket.find(query).select('_id').lean();
                                                console.debug('[TICKETS] Draft count IDs (db):', ids.map(d => d._id));
                                            }
                                        } catch (e) {}
                                } else {
                // Fetch minimal fields needed for visibility checks and filter in JS
                const docs = await Ticket.find(query)
                    .select('status visibility assignedPersonnel acceptedByServiceProvider companyId')
                    .lean();
                        counts[status] = docs.filter(ticket => !shouldHideTicket(ticket, req.user)).length;
                }
                // DEBUG: Log computed count for each status
                try { console.debug('[TICKETS] counts status:', status, 'dbQueryCount?', counts[status]); } catch (e) {}
            }

    // Prevent intermediate caches or clients from returning 304 Not Modified without a body
    // Force fresh response for counts to avoid stale UI due to caching/ETag issues
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.json({ counts });
  } catch (err) {
    console.error('Error fetching ticket counts:', err);
    res.status(500).json({ message: 'Could not fetch ticket counts.' });
  }
});

// DEBUG: Return all Draft ticket IDs (admin-only) to help diagnose count vs listing mismatches
router.get('/debug/draft-ids', authMiddleware, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized' });
        }

        const query = { $or: [ { status: 'Draft' }, { visibility: 'Draft' } ] };
        if (req.user.role === 'Company Admin') query.companyId = req.user.companyId;

        const docs = await Ticket.find(query).sort({ createdAt: -1 }).select('_id createdAt status visibility assignedPersonnel serviceProviders spocs').lean();
        console.debug('[TICKETS] debug/draft-ids fetched', { count: docs.length, ids: docs.map(d => d._id) });
        return res.json({ total: docs.length, ids: docs.map(d => d._id), docs });
    } catch (err) {
        console.error('Error fetching debug draft ids:', err);
        res.status(500).json({ message: 'Could not fetch draft ids.' });
    }
});

// SERVICE PROVIDER: Get tickets available for service providers
router.get('/serviceprovider/available', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'Service Provider') {
            return res.status(403).json({ message: 'Not authorized.' });
        }

        const sp = await User.findById(req.user._id);
        const { city } = req.query;

        // Base query: Open tickets that are visible to Service Providers or Visible to All
        let query = {
            status: 'Open',
            $or: [
                { visibility: 'Service Provider' },
                { visibility: 'Visible to All' },
                { visibility: { $exists: false } }
            ]
        };

        if (city) {
            query.siteAddress = { $regex: city, $options: 'i' };
        } else if (sp.serviceAreas && sp.serviceAreas.length > 0) {
            query.siteAddress = { $in: sp.serviceAreas.map(area => new RegExp(area, 'i')) };
        }

        let tickets = await Ticket.find(query).lean();

        // Hide tickets accepted by other Service Providers and apply general visibility rules
        tickets = tickets.filter(ticket => {
            try {
                // If ticket accepted by an SP that is not this user, hide it
                if (ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted) {
                    const spId = ticket.acceptedByServiceProvider.serviceProviderId && (ticket.acceptedByServiceProvider.serviceProviderId._id ? ticket.acceptedByServiceProvider.serviceProviderId._id.toString() : ticket.acceptedByServiceProvider.serviceProviderId.toString());
                    if (spId && spId !== req.user._id.toString()) return false;
                }
                return !shouldHideTicket(ticket, req.user);
            } catch (e) {
                console.error('SP available filter error for ticket', ticket._id, e);
                return false;
            }
        });

        res.json(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)));
    } catch (err) {
        console.error('Error fetching serviceprovider available tickets:', err);
        res.status(500).json({ message: 'Server Error' });
    }
});

// SERVICE PROVIDER: Get tickets in the user's own queue
router.get('/serviceprovider/my-queue', authMiddleware, pagination, async (req, res) => {
    try {
        if (req.user.role !== 'Service Provider') {
            return res.status(403).json({ message: 'Not authorized.' });
        }

        const { skip, limit } = req.pagination;

        // SP should see ALL tickets they accepted, regardless of status
        // This includes tickets where engineers have been assigned (Assigned, In Progress, Completed, etc.)
        const query = {
            'acceptedByServiceProvider.isAccepted': true,
            'acceptedByServiceProvider.serviceProviderId': req.user._id
        };

        const tickets = await Ticket.find(query)
            .sort({ 'acceptedByServiceProvider.acceptedAt': -1 })
            .skip(skip)
            .limit(limit)
            .populate('assignedPersonnel.userId', 'fullName')
            .lean();

        const total = await Ticket.countDocuments(query);

        if (req.sendPaginated) {
            return req.sendPaginated(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)), total);
        } else {
            const pages = Math.ceil(total / limit);
            return res.json({
                data: tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)),
                pagination: {
                    page: Math.floor(skip / limit) + 1,
                    limit,
                    total,
                    pages,
                    hasNext: Math.floor(skip / limit) + 1 < pages,
                    hasPrev: Math.floor(skip / limit) > 0
                }
            });
        }
    } catch (err) {
        console.error('Error fetching service provider queue:', err);
        res.status(500).json({ message: 'Could not fetch your ticket queue.' });
    }
});

// GET available SPOC and serviceProviders for contact person selection
router.get('/contacts/available', authMiddleware, async (req, res) => {
  try {
    if (!['Admin', 'NetCovet Manager'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const spocsAndserviceProviders = await User.find({
      role: { $in: ['SPOC', 'Service Provider', 'On-site Local Contact'] },
      status: 'approved'
    }).select('_id fullName phoneNumber email role').lean();

    res.json(spocsAndserviceProviders);
  } catch (err) {
    console.error('Error fetching contacts:', err);
    res.status(500).json({ message: 'Could not fetch contacts.' });
  }
});
// ========== SERVICE PROVIDER TICKET ACCEPTANCE WORKFLOW ==========

// GET: List all tickets accepted by service providers but without engineer assignment
// Accessible only by Admin and NetCovet Manager
// Using /sp-queue path to show tickets in the SP queue (accepted by SP, waiting for engineer assignment)
// Shows tickets accepted by SP that are waiting for ENGINEER assignment (not SP self-work)
router.get('/sp-queue', authMiddleware, pagination, async (req, res) => {
    console.error('🚨🚨🚨 SP-QUEUE ENDPOINT CALLED 🚨🚨🚨');
    try {
        // Only Admin and NetCovet Manager can view this
        if (!['Admin', 'NetCovet Manager'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized to view SP queue tickets.' });
        }

        const { skip, limit } = req.pagination;

        // Find tickets that are accepted by SP but awaiting engineer assignment
        // Exclude tickets that already have an accepted engineer (role 'Engineer') at the DB level
        // Only show tickets in 'Open' status (not Completed, Pending Payment, Closed, etc.)
        const query = {
            status: 'Open',  // CRITICAL: Only show Open tickets in SP Queue
            'acceptedByServiceProvider.isAccepted': true,
            $or: [
                { assignedPersonnel: { $exists: false } },
                { assignedPersonnel: { $size: 0 } },
                { assignedPersonnel: { $not: { $elemMatch: { assignmentStatus: 'accepted', role: 'Engineer' } } } }
            ]
        };

        // DEBUG: Count how many match before fetching
        const countBefore = await Ticket.countDocuments(query);
        console.error('🔴 [SP-QUEUE] EXPLICIT DEBUG');
        console.error('[SP-QUEUE] Query:', JSON.stringify(query));
        console.error('[SP-QUEUE] Total matching query:', countBefore);

        let tickets = await Ticket.find(query)
            .sort({ 'acceptedByServiceProvider.acceptedAt': -1 })
            .skip(skip)
            .limit(limit)
            .populate('acceptedByServiceProvider.serviceProviderId', 'fullName phoneNumber')
            .populate('assignedPersonnel.userId', 'fullName')
            .lean();

        // Filter out tickets where SP has self-assigned themselves
        // Keep only tickets that need engineer allocation
        const debugMode = req.query && req.query.debug === 'true';
        const debugInfo = [];
        tickets = tickets.filter(ticket => {
            let reason = 'included';
            try {
                // Check if SP is the only assignee with 'accepted' status (self-work case)
                const spSelfAssigned = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => {
                    // ap.userId may be populated object or ObjectId; handle both
                    const apUserId = ap.userId && (ap.userId._id ? ap.userId._id.toString() : ap.userId.toString());
                    const spId = ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.serviceProviderId ? ticket.acceptedByServiceProvider.serviceProviderId.toString() : null;
                    return spId && apUserId === spId && ap.assignmentStatus === 'accepted';
                });

                if (spSelfAssigned) {
                    reason = 'excluded: sp_self_assigned';
                    if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason });
                    return false;
                }

                // Include: No one accepted yet, or engineers are pending/rejected
                const hasAcceptedEngineer = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => ap.assignmentStatus === 'accepted');
                if (hasAcceptedEngineer) {
                    reason = 'excluded: has_accepted_engineer';
                    if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason });
                    return false;
                }

                if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason });
                return true;
            } catch (e) {
                // On error, exclude the ticket to be safe and log
                console.error('[SP-QUEUE] Filter error for ticket', ticket._id, e);
                if (debugMode) debugInfo.push({ ticketId: ticket.ticketId || ticket._id, reason: 'excluded: filter_error', error: e.message });
                return false;
            }
        });

            // ADMIN DEBUG: print brief accepted/assigned summary for each ticket when an Admin requests SP-queue
            try {
                if (req.user && ['Admin', 'NetCovet Manager'].includes(req.user.role)) {
                    console.debug('[SP-QUEUE DEBUG] Admin requested SP-queue. Fetched tickets:', tickets.length);
                    tickets.forEach(t => {
                        try {
                            const tid = t.ticketId || t._id;
                            const accepted = t.acceptedByServiceProvider && t.acceptedByServiceProvider.isAccepted ? true : false;
                            const spId = t.acceptedByServiceProvider && t.acceptedByServiceProvider.serviceProviderId ? (t.acceptedByServiceProvider.serviceProviderId._id || t.acceptedByServiceProvider.serviceProviderId).toString() : null;
                            const assignedSummary = Array.isArray(t.assignedPersonnel) ? t.assignedPersonnel.map(ap => ({ id: ap.userId && (ap.userId._id ? ap.userId._id.toString() : ap.userId.toString()), role: ap.role, status: ap.assignmentStatus })) : [];
                            console.debug(`[SP-QUEUE DEBUG] ticket ${tid} accepted=${accepted} spId=${spId} assignedPersonnel=${JSON.stringify(assignedSummary)}`);
                        } catch (e) {
                            console.debug('[SP-QUEUE DEBUG] error summarizing ticket', t._id, e.message);
                        }
                    });
                }
            } catch (e) {
                /* swallow debug logging errors */
            }

        const total = await Ticket.countDocuments(query);
        // Note: Total count is approximate since we filter in code, but good enough for pagination

        // DEBUG: Log all returned tickets' statuses
        console.error('🔴 [SP-QUEUE] Returning', tickets.length, 'tickets to client. Statuses:', tickets.map(t => ({ id: t.ticketId, status: t.status })));

        const payload = {
            data: tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)),
            pagination: {
                page: Math.floor(skip / limit) + 1,
                limit,
                total,
                pages: Math.ceil(total / limit),
                hasNext: Math.floor(skip / limit) + 1 < Math.ceil(total / limit),
                hasPrev: Math.floor(skip / limit) > 0
            }
        };

        if (debugMode) payload.debug = { countFetched: tickets.length, items: debugInfo };

        // ADMIN TRANSPORT DEBUG: add lightweight headers so we can verify the proxy
        // and browser actually receive the response payload. We set a count and
        // a truncated comma-separated list of ticket IDs (bounded to avoid huge headers).
        try {
            if (req.user && ['Admin', 'NetCovet Manager'].includes(req.user.role)) {
                const ids = tickets.map(t => (t.ticketId || (t._id && t._id.toString()) || '')).filter(Boolean);
                const idsJoined = ids.join(',');
                // Limit header length to a reasonable size to avoid proxy/header truncation issues
                const maxHeaderLen = 1600;
                res.set('X-SP-QUEUE-COUNT', String(ids.length));
                res.set('X-SP-QUEUE-IDS', idsJoined.length > maxHeaderLen ? idsJoined.slice(0, maxHeaderLen) + '...' : idsJoined);
            }
        } catch (e) {
            // Do not fail the request if header setting fails
            console.debug('[SP-QUEUE DEBUG] Could not set debug headers:', e.message);
        }

        res.json(payload);
    } catch (err) {
        console.error('Error fetching SP queue tickets:', err);
        res.status(500).json({ message: 'Could not fetch SP queue tickets.' });
    }
});

// Diagnostic helper: Evaluate a specific ticket against SP Queue inclusion rules
// Admin-only. Use for debugging why a ticket is/n't in SP Queue
router.get('/sp-queue/debug/:ticketId', authMiddleware, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized to use debug endpoint.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId)
            .populate('assignedPersonnel.userId', 'fullName')
            .lean();
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        const result = { ticketId: ticket.ticketId || ticket._id, status: ticket.status };

        result.acceptedByServiceProvider = !!(ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted);
        result.acceptedByServiceProvider_details = ticket.acceptedByServiceProvider || null;

        // Determine if SP self-assigned
        let spSelfAssigned = false;
        try {
            if (Array.isArray(ticket.assignedPersonnel) && ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.serviceProviderId) {
                const spId = ticket.acceptedByServiceProvider.serviceProviderId.toString();
                spSelfAssigned = ticket.assignedPersonnel.some(ap => {
                    const apUserId = ap.userId && (ap.userId._id ? ap.userId._id.toString() : ap.userId.toString());
                    return apUserId === spId && ap.assignmentStatus === 'accepted' && (ap.role === 'Service Provider' || ap.role === 'service provider');
                });
            }
        } catch (e) {
            result.spSelfAssigned_error = e.message;
        }
        result.spSelfAssigned = spSelfAssigned;

        // Determine if any engineer accepted
        const hasAcceptedEngineer = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => ap.assignmentStatus === 'accepted' && ap.role === 'Engineer');
        result.hasAcceptedEngineer = !!hasAcceptedEngineer;

        // Final decision according to SP Queue logic
        const wouldBeIncluded = result.acceptedByServiceProvider && !result.spSelfAssigned && !result.hasAcceptedEngineer;
        result.wouldBeIncluded = !!wouldBeIncluded;

        return res.json(result);
    } catch (err) {
        console.error('SP Queue debug error:', err);
        return res.status(500).json({ message: 'Server error' });
    }
});

// Canonical explicit route (preferred)
router.get(
  '/status/:status',
  decodeStatusParam,
  authMiddleware,
  pagination,
  authorizeRoles('Admin', 'NetCovet Manager', 'Company Admin'),
  param('status').isIn(['Draft','Not Published','SP Queue','Open','Assigned','In Progress','Completed','Pending Payment','Closed','On-Hold','On Hold']).withMessage('Invalid status.'),
  ticketRateLimiter,
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: errors.array()[0].msg });
    }
    return listTicketsByStatusHandler(req, res, req.params.status);
  }
);

// ADMIN: Create a new ticket


router.post('/', authMiddleware, upload.array('workDescriptionFiles', 5), upload.validateUploadedFiles, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager' || req.user.role === 'Company Admin') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to create tickets.' });
    }
}, parseTicketFormData, validate('createTicket'), async (req, res) => {
    console.log('req.body', req.body);
    try {
        console.debug('[DEBUG] req.body.activityWindows type:', typeof req.body.activityWindows, 'value:', req.body.activityWindows);
    } catch (e) {}
    try {
        const ticketData = { ...req.body };
        const publishActionRaw = (ticketData.publishAction || '').toString();
        delete ticketData.publishAction;
        const publishAction = publishActionRaw.trim().toLowerCase();

        const workDescriptionFiles = [];

        if (req.files && req.files.length > 0) {
            const { deleteFileSafe } = require('../utils/fileUtils');
            for (const file of req.files) {
                try {
                    const result = await cloudinary.uploader.upload(file.path, {
                        folder: 'ticket_work_descriptions',
                        resource_type: 'auto'
                    });
                    workDescriptionFiles.push(result.secure_url);
                } catch (uploadErr) {
                    // attempt to remove temp file even on upload failure
                    try { await deleteFileSafe(file.path); } catch (e) {}
                    throw uploadErr;
                }
                // cleanup temp file after successful upload
                try { await deleteFileSafe(file.path); } catch (e) {}
            }
        }

        ticketData.workDescriptionFiles = workDescriptionFiles;

        // Accept tickets that have either textual workDescription OR uploaded files (or both).
        // If neither is provided, reject with a clear error.
        const hasTextDesc = ticketData.workDescription && String(ticketData.workDescription).trim().length > 0;
        const hasFilesDesc = Array.isArray(ticketData.workDescriptionFiles) && ticketData.workDescriptionFiles.length > 0;
        if (!hasTextDesc && !hasFilesDesc) {
            return res.status(400).json({ message: 'Please provide a work description as text, attach at least one file, or both.' });
        }

        const ticket = new Ticket(ticketData);
        try {
            console.debug('[DEBUG] ticketData.activityWindows before save:', Array.isArray(ticketData.activityWindows) ? JSON.stringify(ticketData.activityWindows) : ticketData.activityWindows);
        } catch (e) {}
        if (req.user.role === 'Company Admin') {
            ticket.companyId = req.user.companyId;
        }
        ticket.acceptedEngineersCount = 0; // Initialize accepted engineers count

        // Only geocode the siteAddress when coordinates were NOT explicitly provided by the client
        // (admin panel posts latitude/longitude when the user selects a place). If coordinates
        // are present, prefer those — do not overwrite them with server geocoding results.
        if (ticket.siteAddress && (!ticket.coordinates || !ticket.coordinates.latitude || !ticket.coordinates.longitude)) {
            try {
                const geocodeResponse = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
                    params: {
                        address: ticket.siteAddress,
                        key: process.env.GOOGLE_MAPS_API_KEY
                    }
                });

                if (geocodeResponse.data.status === 'OK' && geocodeResponse.data.results.length > 0) {
                    const { lat, lng } = geocodeResponse.data.results[0].geometry.location;
                    ticket.coordinates = { latitude: lat, longitude: lng };
                    console.log(`[GEOCODING] Successfully set coordinates for ticket: ${lat}, ${lng}`);
                } else {
                    console.warn(`[GEOCODING] Failed for address: "${ticket.siteAddress}". Status: ${geocodeResponse.data.status}`);
                    // Attempt a fallback: remove leading company name (e.g., "Allied Digital Services Limited(RMS), ...")
                    try {
                        const stripped = stripLeadingCompanyNameForGeocode(ticket.siteAddress);
                        if (stripped && stripped !== ticket.siteAddress) {
                            const fallback = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
                                params: { address: stripped, key: process.env.GOOGLE_MAPS_API_KEY }
                            });
                            if (fallback && fallback.data && fallback.data.status === 'OK' && fallback.data.results.length > 0) {
                                const { lat: fLat, lng: fLng } = fallback.data.results[0].geometry.location;
                                ticket.coordinates = { latitude: fLat, longitude: fLng };
                                ticket.siteAddress = fallback.data.results[0].formatted_address || stripped;
                                console.log(`[GEOCODING] Fallback geocode successful for: "${stripped}" -> ${fLat}, ${fLng}`);
                            }
                        }
                    } catch (e) {
                        console.error('[GEOCODING] Fallback geocoding failed:', e.message);
                    }
                }
            } catch (geocodeError) {
                console.error('[GEOCODING] Error during geocoding:', geocodeError.message);
            }
        } else if (ticket.siteAddress) {
            // Coordinates were provided by User — log and keep them
            try {
                if (ticket.coordinates && ticket.coordinates.latitude && ticket.coordinates.longitude) {
                    console.log(`[GEOCODING] Skipping server geocode because User provided coordinates: ${ticket.coordinates.latitude}, ${ticket.coordinates.longitude}`);
                }
            } catch (e) { /* ignore logging errors */ }
        }
        
        // Handle Service Providers - store as embedded documents for manual entries
        if (ticketData.serviceProviders && Array.isArray(ticketData.serviceProviders)) {
            ticket.serviceProviders = ticketData.serviceProviders.map(sp => {
                if (typeof sp === 'object' && sp.name) {
                    // Manual entry - store directly with a MongoDB ObjectId for future deletion
                    return {
                        _id: new mongoose.Types.ObjectId(),
                        name: sp.name,
                        fullName: sp.name, // Add fullName for consistency with User model
                        email: sp.email || '',
                        phoneNumber: sp.phoneNumber
                    };
                }
                return sp; // In case it's an ObjectId reference
            });
        }
        
        // Normalize newer frontend field `projectSpoc` -> normalize to `spocs`
        // Some frontends now send a project SPOC field instead of 'clients'. To avoid
        // breaking the existing server-side processing (and bulk/email flows), normalize
        // `projectSpoc` into `ticketData.spocs` so the block below can handle both shapes.
        if (ticketData.projectSpoc && !ticketData.spocs) {
            ticketData.spocs = Array.isArray(ticketData.projectSpoc) ? ticketData.projectSpoc : [ticketData.projectSpoc];
        }

        // Handle SPOCs - store as embedded documents for manual entries
        if (ticketData.spocs && Array.isArray(ticketData.spocs)) {
            ticket.spocs = ticketData.spocs.map(spoc => {
                if (typeof spoc === 'object' && spoc.name) {
                    // Manual entry - store directly with a MongoDB ObjectId for future deletion
                    return {
                        _id: new mongoose.Types.ObjectId(),
                        name: spoc.name,
                        fullName: spoc.name, // Add fullName for consistency with User model
                        email: spoc.email || '',
                        phoneNumber: spoc.phoneNumber
                    };
                }
                return spoc; // In case it's an ObjectId reference
            });
        }
        
        // Ensure optional arrays exist before evaluating publish intent
        if (!Array.isArray(ticket.hideAmountFrom)) {
            ticket.hideAmountFrom = [];
        }
        if (!Array.isArray(ticket.serviceProviders)) {
            ticket.serviceProviders = ticket.serviceProviders ? [ticket.serviceProviders] : [];
        }
        if (!Array.isArray(ticket.spocs)) {
            ticket.spocs = ticket.spocs ? [ticket.spocs] : [];
        }

        const readyForPublish = isTicketPublishReady(ticket);

        if (publishAction === 'publish') {
            // Set default visibility if not provided
            if (!ticket.visibility || ticket.visibility === 'Draft') {
                ticket.visibility = 'Visible to All';
            }
            
            // Re-check if ready for publish after setting visibility
            const readyForPublishAfterVisibility = isTicketPublishReady(ticket);
            if (!readyForPublishAfterVisibility) {
                return res.status(400).json({ message: 'Ticket cannot be published until visibility and contact settings are completed.' });
            }
            
            ticket.status = 'Open';
            ticket.interactions.push({ event: 'Ticket published on creation', actor: req.user.fullName || 'System' });
        } else if (publishAction === 'notpublish') {
            // If ticket is not ready, save as Draft instead of Not Published
            if (readyForPublish) {
                ticket.status = 'Not Published';
                ticket.interactions.push({ event: 'Ticket saved as Not Published', actor: req.user.fullName || 'System' });
            } else {
                ticket.status = 'Draft';
            }
        } else {
            // Default action: Open if ready, otherwise keep Draft
            ticket.status = readyForPublish ? 'Open' : 'Draft';
            if (ticket.status === 'Open') {
                ticket.interactions.push({ event: 'Ticket created and opened', actor: req.user.fullName || 'System' });
            }
        }
        
        await ticket.save();
        // If this ticket's conversation was archived earlier (e.g., after being closed) — unarchive it
        try {
            const Conversation = require('../models/Conversation');
            const conv = await Conversation.findOne({ ticketId: ticket._id });
            if (conv && conv.archived) {
                await Conversation.findOneAndUpdate(
                    { ticketId: ticket._id },
                    { archived: false, archivedAt: null, archivedBy: null },
                    { new: true }
                );
                const io = req.app.get('io');
                if (io) io.emit('conversation_unarchived', { ticketId: ticket._id, conversationId: conv._id, companyId: ticket.companyId });
            }
        } catch (e) { console.warn('[ADMIN RELEASE] Failed to unarchive conversation on ticket release:', e?.message || e); }
        try {
            console.debug('[DEBUG] saved ticket.activityWindows:', JSON.stringify(ticket.activityWindows));
        } catch (e) {}
        
        // Emit socket event for new ticket
        const io = req.app.get('io');
        if (io) {
          const payload = {
            _id: ticket._id,
            ticketId: ticket.ticketId,
            status: ticket.status,
            companyId: ticket.companyId,
            createdAt: ticket.createdAt,
            companyName: ticket.companyName
          };
          io.emit('ticketCreated', payload);
        }
        
        res.status(201).json({ message: 'Ticket created successfully.', ticketId: ticket.ticketId, status: ticket.status });
    } catch (err) {
        res.status(400).json({ message: err.message || 'Ticket creation failed.' });
    }
});

// NEW: GET all Draft tickets for management
router.get('/draft/all', authMiddleware, pagination, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized.' });
        }

        let query = { 
            $or: [
                { status: 'Draft' },
                { visibility: 'Draft' }
            ]
        };

        if (req.user.role === 'Company Admin') {
            query.companyId = req.user.companyId;
        }

        const { skip, limit } = req.pagination || { skip: 0, limit: 20 };

        const tickets = await Ticket.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate({ path: 'assignedPersonnel.userId', select: 'fullName' })
            .populate({ path: 'serviceProviders', select: 'fullName phoneNumber' })
            .populate({ path: 'spocs', select: 'fullName phoneNumber' })
            .lean();

        const total = await Ticket.countDocuments(query);

        if (req.sendPaginated) {
            return req.sendPaginated(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)), total);
        } else {
            const pages = Math.ceil(total / limit);
            return res.json({
                data: tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)),
                pagination: {
                    page: Math.floor(skip / limit) + 1,
                    limit,
                    total,
                    pages,
                    hasNext: Math.floor(skip / limit) + 1 < pages,
                    hasPrev: Math.floor(skip / limit) > 0
                }
            });
        }
    } catch (err) {
        console.error('Error fetching draft tickets:', err);
        return res.status(500).json({ message: 'Could not fetch draft tickets.' });
    }
});

// NEW: Publish/Move Draft ticket to Open
router.put('/:ticketId/publish', authMiddleware, validate('ticketVisibility'), async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized to publish tickets.' });
        }

        const { ticketId } = req.params;
    const { visibility } = req.body;

        if (!visibility || !['Direct Engineer', 'Service Provider', 'Visible to All'].includes(visibility)) {
            return res.status(400).json({ message: 'Valid visibility must be provided: Direct Engineer, Service Provider, or Visible to All' });
        }

        const ticket = await Ticket.findById(ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You can only manage your company\'s tickets.' });
        }

        ticket.visibility = visibility;

        if (!Array.isArray(ticket.hideAmountFrom)) {
            ticket.hideAmountFrom = [];
        }

        if (!isTicketPublishReady(ticket)) {
            return res.status(400).json({ message: 'Ticket is missing required visibility or contact settings to publish.' });
        }

        ticket.status = 'Open';
        ticket.interactions.push({
            event: `Ticket published with visibility: ${visibility}`,
            actor: req.user.fullName
        });

        await ticket.save();
        res.json({ message: 'Ticket published successfully.', ticket });
    } catch (err) {
        console.error('Error publishing ticket:', err);
        res.status(500).json({ message: 'Failed to publish ticket.' });
    }
});

// NEW: Simulation endpoint for email-to-ticket (calls the refactored logic)

router.post('/simulate-email-ticket', async (req, res) => {
    try {
        // Extract data directly from req.body
        const { senderEmail, subject, body } = req.body;
        if (!senderEmail || !subject || !body) {
            return res.status(400).json({ message: 'Missing senderEmail, subject, or body for simulation.' });
        }
        // Call the shared processing function directly, passing res
        await processEmailTicketCreation(senderEmail, subject, body, res);

    } catch (error) {
        console.error('Error in simulate-email-ticket endpoint:', error);
        // Ensure to send a response if the catch block for simulate-email-ticket is hit
        // AND processEmailTicketCreation hasn't already sent one (redundant check but safe).
        if (!res.headersSent) {
            res.status(500).json({ message: 'Server error during email simulation.' });
        }
    }
});

// ADMIN/NETCOVET MANAGER/COMPANY ADMIN: Update ticket visibility and contact person
router.put('/:ticketId/settings', authMiddleware, validate('ticketSettings'), async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized to update ticket settings.' });
        }

        const { visibleTo, hideAmountFrom, contactPerson } = req.body;
        const ticket = await Ticket.findById(req.params.ticketId);

        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Company Admin can only update their own company's tickets
        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You can only update settings for your company\'s tickets.' });
        }

        // Update visibility if provided (hide entire ticket from roles)
        if (Array.isArray(visibleTo)) {
            ticket.visibleTo = visibleTo;
        }

        // Update hide amount if provided (hide only amount from roles)
        if (Array.isArray(hideAmountFrom)) {
            ticket.hideAmountFrom = hideAmountFrom;
        }

        // Update contact person if provided
        if (contactPerson) {
            const normalizedRole = contactPerson.role ? (CONTACT_ROLE_MAP[contactPerson.role] || contactPerson.role) : undefined;

            if (contactPerson.role === 'Manual') {
                // Manual entry
                if (!contactPerson.name || !contactPerson.phoneNumber) {
                    return res.status(400).json({ message: 'Contact name and phone are required for manual entry.' });
                }
                ticket.contactPerson = {
                    name: contactPerson.name,
                    phoneNumber: contactPerson.phoneNumber,
                    email: contactPerson.email || '',
                    role: 'Manual'
                };
            } else if (['Client', 'Service Provider'].includes(normalizedRole) && contactPerson.userId) {
                // Select from database
                const user = await User.findById(contactPerson.userId);
                if (!user) {
                    return res.status(404).json({ message: 'Selected contact person not found.' });
                }
                ticket.contactPerson = {
                    name: user.fullName,
                    phoneNumber: user.phoneNumber,
                    email: user.email,
                    userId: user._id,
                    role: contactPerson.role || normalizedRole
                };
            }
        }

        // Update activity window if provided
        if (req.body.activityStart) {
            const s = new Date(req.body.activityStart);
            if (!isNaN(s.getTime())) ticket.activityStart = s;
        }
        if (req.body.activityEnd) {
            const e = new Date(req.body.activityEnd);
            if (!isNaN(e.getTime())) ticket.activityEnd = e;
        }

        // Support new activityWindows array: [{ date: 'YYYY-MM-DD' or Date, timeFrom: 'HH:MM', timeTo: 'HH:MM' }]
        if (Array.isArray(req.body.activityWindows)) {
            try {
                ticket.activityWindows = req.body.activityWindows.map(w => {
                    const out = { ...w };
                    if (out.date) {
                        const d = new Date(out.date);
                        if (!isNaN(d.getTime())) {
                            out.date = d;
                        } else if (typeof out.date === 'string') {
                            const parts = out.date.split('-').map(Number);
                            if (parts.length === 3) {
                                out.date = new Date(parts[0], parts[1] - 1, parts[2]);
                            }
                        }
                    }
                    return out;
                });
            } catch (e) {
                // ignore parse errors and leave as-is
            }
        }

        ticket.interactions.push({ 
            event: 'Ticket settings updated (visibility/amount/contact)', 
            actor: req.user.fullName 
        });

        await ticket.save();
        res.json({ message: 'Ticket settings updated successfully.' });
    } catch (err) {
        console.error('Error updating ticket settings:', err);
        res.status(500).json({ message: 'Failed to update ticket settings.' });
    }
});

// ADMIN/NETCOVET/COMPANY ADMIN: Update ticket visibility and move from Draft to Open
router.put('/:ticketId/visibility', authMiddleware, validate('ticketVisibility'), async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized to update ticket visibility.' });
        }

    const { visibility } = req.body;
        const validVisibilities = ['Direct Engineer', 'Service Provider', 'Visible to All'];
        
        if (!visibility || !validVisibilities.includes(visibility)) {
            return res.status(400).json({ 
                message: `Invalid visibility. Must be one of: ${validVisibilities.join(', ')}` 
            });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Company Admin can only update their own company's tickets
        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You can only update visibility for your company\'s tickets.' });
        }

        const previousStatus = ticket.status;
        if (!Array.isArray(ticket.hideAmountFrom)) {
            ticket.hideAmountFrom = [];
        }
        ticket.visibility = visibility;
        const willDowngrade = previousStatus === 'Open' && !isTicketPublishReady(ticket);

        ticket.interactions.push({ 
            event: willDowngrade
                ? `Ticket visibility set to ${visibility}; status will move to Not Published until requirements are met`
                : `Ticket visibility set to ${visibility}`,
            actor: req.user.fullName 
        });

        await ticket.save();
        
        // Emit socket event for visibility update
        const io = req.app.get('io');
        if (io) {
            io.emit('ticketVisibilityUpdated', { 
                ticketId: ticket._id,
                visibility: ticket.visibility,
                status: ticket.status
            });
        }

        res.json({ 
            message: `Ticket visibility set to ${visibility} and status changed to Open.`,
            ticket: { _id: ticket._id, visibility: ticket.visibility, status: ticket.status }
        });
    } catch (err) {
        console.error('Error updating ticket visibility:', err);
        res.status(500).json({ message: 'Failed to update ticket visibility.' });
    }
});

// ADMIN/NETCOVET/COMPANY ADMIN: Add Supervisor to ticket
router.post('/:ticketId/serviceProviders', authMiddleware, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json
            ({ message: 'Not authorized.' });
        }

        const { serviceProviderId, name, phoneNumber, email } = req.body;
        if (!serviceProviderId && !name) {
            return res.status(400).json({ message: 'Supervisor ID or name is required.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Company Admin can only update their own company's tickets
        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You can only add serviceProviders to your company\'s tickets.' });
        }

        // If serviceProviderId is provided and not 'manual'
        if (serviceProviderId && serviceProviderId !== 'manual') {
            // Check if serviceProvider already added
            if (ticket.serviceProviders.includes(serviceProviderId)) {
                return res.status(400).json({ message: 'Service Provider already assigned to this ticket.' });
            }

            // Verify service provider exists and has correct role
            const serviceProvider = await User.findById(serviceProviderId);
            if (!serviceProvider || serviceProvider.role !== 'Service Provider') {
                return res.status(404).json({ message: 'Service Provider not found or invalid.' });
            }

            ticket.serviceProviders.push(serviceProviderId);
            ticket.interactions.push({ 
                event: `Service Provider ${serviceProvider.fullName} added`, 
                actor: req.user.fullName 
            });
        } else if (name && phoneNumber) {
            // Manual entry - create a proper MongoDB ObjectId for future deletion
            ticket.serviceProviders.push({
                _id: new mongoose.Types.ObjectId(),
                name: name,
                fullName: name,
                phoneNumber,
                email: email || ''
            });
            ticket.interactions.push({ 
                event: `Supervisor ${name} added (manual entry)`, 
                actor: req.user.fullName 
            });
        }

        await ticket.save();
        res.json({ message: 'Supervisor added successfully.' });
    } catch (err) {
        console.error('Error adding serviceprovider:', err);
        res.status(500).json({ message: 'Failed to add serviceprovider.' });
    }
});

// ADMIN/NETCOVET/COMPANY ADMIN: Remove serviceProvider from ticket
router.delete('/:ticketId/serviceProviders/:serviceProviderId', authMiddleware, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized.' });
        }

        const { serviceProviderId } = req.params;
        
        // Validate serviceProviderId
        if (!serviceProviderId || serviceProviderId === 'undefined' || serviceProviderId === 'null') {
            return res.status(400).json({ message: 'Invalid service provider ID.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Company Admin can only update their own company's tickets
        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You can only remove serviceProviders from your company\'s tickets.' });
        }
        
        // Find the service provider in the array
        let spName = 'Unknown';
        const spIndex = ticket.serviceProviders.findIndex(sp => {
            const id = sp._id ? sp._id.toString() : sp.toString();
            return id === serviceProviderId;
        });
        
        if (spIndex === -1) {
            return res.status(404).json({ message: 'Service Provider not found in this ticket.' });
        }

        // Get the name before removing
        const sp = ticket.serviceProviders[spIndex];
        if (typeof sp === 'object') {
            spName = sp.fullName || sp.name || 'Manual Contact';
        } else {
            // It's an ObjectId reference, try to fetch from User
            try {
                const serviceProvider = await User.findById(serviceProviderId);
                if (serviceProvider) {
                    spName = serviceProvider.fullName;
                }
            } catch (err) {
                console.log('Error fetching service provider:', err.message);
            }
        }

        // Remove from serviceProviders array
        ticket.serviceProviders.splice(spIndex, 1);
        
        ticket.interactions.push({ 
            event: `Service Provider ${spName} removed`, 
            actor: req.user.fullName 
        });

        await ticket.save();
        res.json({ message: 'Service Provider removed successfully.' });
    } catch (err) {
        console.error('Error removing serviceprovider:', err);
        res.status(500).json({ message: err.message || 'Failed to remove serviceprovider.' });
    }
});

// ADMIN/NETCOVET/COMPANY ADMIN: Add Project SPOC to ticket
router.post('/:ticketId/spocs', authMiddleware, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized.' });
        }

        const { name, phoneNumber, email, role } = req.body;
        if (!name || !phoneNumber) {
            return res.status(400).json({ message: 'SPOC name and phone number are required.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Company Admin can only update their own company's tickets
        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You can only add SPOCs to your company\'s tickets.' });
        }

        // Only manual SPOC entries supported from the admin panel (name + phone, optional email/role)
        // This avoids linking live users by ID when the frontend only collects a contact person.
        ticket.spocs.push({
            _id: new mongoose.Types.ObjectId(),
            name: name,
            fullName: name,
            phoneNumber,
            email: email || '',
            role: role || 'Project (SPOC)'
        });
        ticket.interactions.push({
            event: `SPOC ${name} added (manual entry)`,
            actor: req.user.fullName
        });

        await ticket.save();
        res.json({ message: 'SPOC added successfully.' });
    } catch (err) {
        console.error('Error adding SPOC:', err);
        res.status(500).json({ message: 'Failed to add SPOC.' });
    }
});

// ADMIN/NETCOVET/COMPANY ADMIN: Remove Client from ticket
router.delete('/:ticketId/spocs/:spocId', authMiddleware, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized.' });
        }

        const { spocId } = req.params;
        
        // Validate spocId
        if (!spocId || spocId === 'undefined' || spocId === 'null') {
            return res.status(400).json({ message: 'Invalid SPOC ID.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Company Admin can only update their own company's tickets
        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You can only remove SPOCs from your company\'s tickets.' });
        }
        
        // Find the spoc in the array
        let spocName = 'Unknown';
        const spocIndex = ticket.spocs.findIndex(c => {
            const id = c._id ? c._id.toString() : c.toString();
            return id === spocId;
        });
        
        if (spocIndex === -1) {
            return res.status(404).json({ message: 'SPOC not found in this ticket.' });
        }
        
        // Get the name before removing
        const spoc = ticket.spocs[spocIndex];
        if (typeof spoc === 'object') {
            spocName = spoc.fullName || spoc.name || 'Manual Contact';
        } else {
            // It's an ObjectId reference: do not fetch user by role or fullName - treat as reference
            spocName = 'User';
        }

        // Remove from spocs array
        ticket.spocs.splice(spocIndex, 1);
        
        ticket.interactions.push({ 
            event: `SPOC ${spocName} removed`, 
            actor: req.user.fullName 
        });

        await ticket.save();
        res.json({ message: 'SPOC removed successfully.' });
    } catch (err) {
        console.error('Error removing SPOC:', err);
        res.status(500).json({ message: err.message || 'Failed to remove SPOC.' });
    }
});

// ADMIN: Update ticket status
router.put('/:ticketId/status', authMiddleware, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager' || req.user.role === 'Company Admin') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to change ticket status.' });
    }
}, validate('changeTicketStatus'), async (req, res) => {
    try {
        const { status, reason, remarks } = req.body;
        if (!['Open', 'In Progress', 'Closed', 'On-Hold'].includes(status)) {
            return res.status(400).json({ message: 'Invalid status.' });
        }
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });
        ticket.status = status;
        if (status === 'On-Hold' && reason) {
            ticket.holdReason = reason;
        }
        if (status === 'Closed' && remarks) {
            ticket.remarks = remarks;
        }
        ticket.interactions.push({ event: `Status changed to ${status}`, actor: req.user.fullName });
        await ticket.save();
                const io = req.app.get('io');
                console.log('[DEBUG] ticket status update -> current status:', ticket.status, 'acceptedEngineersCount:', ticket.acceptedEngineersCount, 'hasAssignmentOfCurrentUser:', !!ticket.assignedPersonnel?.some(ap => ap.userId && ap.userId.toString() === req.user._id.toString()));
                if (io) {
                    io.emit('ticket_updated', {
                        _id: ticket._id,
                        status: ticket.status,
                        updatedAt: ticket.updatedAt || new Date(),
                        companyId: ticket.companyId
                    });
                }
        res.json({ message: 'Ticket status updated successfully.' });
    } catch (err) {
        res.status(500).json({ message: 'Failed to update ticket status.' });
    }
});

router.put('/:ticketId/payment-status', authMiddleware, async (req, res) => {
    console.log(`Attempting to update payment status for ticket: ${req.params.ticketId}`);
    try {
        const { paymentIntentId, paymentStatus } = req.body;
        console.log(`Received payment status: ${paymentStatus} with Intent ID: ${paymentIntentId}`);

        if (!['Pending', 'Paid', 'Failed'].includes(paymentStatus)) {
            console.log('Update failed: Invalid payment status provided.');
            return res.status(400).json({ message: 'Invalid payment status.' });
        }
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            console.log(`Update failed: Ticket with ID ${req.params.ticketId} not found.`);
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        console.log(`Current ticket status: ${ticket.status}, Payment status: ${ticket.paymentStatus}`);

        // Only allow payment status update if the ticket is in Pending Payment or Closed and payment is pending
        if (!['Closed', 'Pending Payment'].includes(ticket.status) || ticket.paymentStatus !== 'Pending') {
            console.log('Update failed: Ticket is not in a state where payment can be updated.');
            return res.status(400).json({ message: 'Payment status can only be updated for tickets in Pending Payment or Closed with pending payment.' });
        }

        ticket.paymentStatus = paymentStatus;
        ticket.interactions.push({ event: `Payment status changed to ${paymentStatus} (Stripe PaymentIntent ID: ${paymentIntentId})`, actor: req.user.fullName });
        
        await ticket.save();
        console.log(`Successfully updated ticket ${req.params.ticketId} to payment status: ${paymentStatus}`);
        
        res.json({ message: 'Ticket payment status updated successfully.' });
    } catch (err) {
        console.error(`Error updating payment status for ticket ${req.params.ticketId}:`, err);
        res.status(500).json({ message: 'Failed to update ticket payment status.' });
    }
});

// Upload invoice for a ticket (Engineer assigned to ticket or Admins)
router.post('/:ticketId/invoice', authMiddleware, upload.single('invoice'), upload.validateUploadedFiles, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Permission: Admins/Company Admins/NetCovet Manager can upload for any ticket
        const privileged = ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
        if (!privileged) {
            // Engineers may upload only for tickets they are assigned to and accepted
            if (req.user.role === 'Engineer') {
                const isAssigned = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => (ap.userId && ap.userId.toString() === req.user._id.toString()) && ap.assignmentStatus === 'accepted');
                if (!isAssigned) return res.status(403).json({ message: 'Not authorized to upload invoice for this ticket.' });
            } else {
                return res.status(403).json({ message: 'Not authorized to upload invoice.' });
            }
        }

        if (!req.file) return res.status(400).json({ message: 'No invoice file uploaded.' });

        // Read the temp file, upload to S3, and cleanup
        const filePath = req.file.path;
        const stats = fs.statSync(filePath);
        const buffer = fs.readFileSync(filePath);
        const base64 = buffer.toString('base64');

        let uploadResult;
        try {
            uploadResult = await uploadToS3(base64, req.file.mimetype);
        } catch (err) {
            // cleanup temp file on failure
            try { fs.unlinkSync(filePath); } catch (e) {}
            throw err;
        }

        // cleanup temp file after success
        try { fs.unlinkSync(filePath); } catch (e) {}

        // Debug: log upload result from S3 helper
        try { console.log('[INVOICE] uploadResult:', { ticketId: req.params.ticketId, uploadResult }); } catch (e) {}

        // Save invoice metadata to ticket
        ticket.invoice = {
            originalKey: uploadResult.originalKey,
            thumbnailKey: uploadResult.thumbnailKey || null,
            filename: upload.sanitizeFileName ? upload.sanitizeFileName(req.file.originalname) : req.file.originalname,
            mimeType: uploadResult.fileType || req.file.mimetype,
            size: stats.size,
            uploadedBy: req.user._id,
            uploadedAt: new Date()
        };

        // Debug: log intent to save invoice metadata
        try {
            console.log('[INVOICE] Saving invoice metadata', {
                ticketId: ticket._id?.toString(),
                uploadedBy: req.user?._id?.toString(),
                uploaderRole: req.user?.role,
                invoicePreview: { originalKey: ticket.invoice.originalKey, filename: ticket.invoice.filename, size: ticket.invoice.size }
            });
        } catch (e) {}

        ticket.interactions.push({ event: 'Invoice uploaded', actor: req.user.fullName || req.user.email || req.user._id.toString() });
        await ticket.save();

        // Debug: confirm saved invoice
        try { console.log('[INVOICE] Saved invoice on ticket', { ticketId: ticket._id?.toString(), invoice: ticket.invoice }); } catch (e) {}

        res.json({ message: 'Invoice uploaded successfully.', invoice: ticket.invoice });
    } catch (err) {
        console.error('Invoice upload error:', err);
        // Ensure temp file removed if present
        try { if (req.file && req.file.path) fs.unlinkSync(req.file.path); } catch (e) {}
        res.status(500).json({ message: err.message || 'Failed to upload invoice.' });
    }
});

// GET invoice metadata for a ticket (returns metadata and a download path)
router.get('/:ticketId/invoice', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId).lean();
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Authorization: Admins/Managers can view; Company Admin can view same-company; Engineers can view if assigned and accepted
        const privileged = ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
        let authorized = privileged;
        if (!authorized) {
            if (req.user.role === 'Engineer') {
                authorized = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => (ap.userId && ap.userId.toString() === req.user._id.toString()) && ap.assignmentStatus === 'accepted');
            } else if (req.user.role === 'Service Provider') {
                // Allow SP if they accepted this ticket
                authorized = !!(ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted && ticket.acceptedByServiceProvider.serviceProviderId && ticket.acceptedByServiceProvider.serviceProviderId.toString() === req.user._id.toString());
            }
        }

        if (!authorized) return res.status(403).json({ message: 'Not authorized to view invoice for this ticket.' });

        try { console.log('[INVOICE] invoice metadata request', { ticketId: ticket._id?.toString(), requester: req.user?._id?.toString(), requesterRole: req.user?.role, hasInvoice: !!(ticket.invoice && ticket.invoice.originalKey) }); } catch (e) {}
        if (!ticket.invoice || !ticket.invoice.originalKey) {
            try { console.log('[INVOICE] No invoice attached for ticket', { ticketId: ticket._id?.toString() }); } catch (e) {}
            return res.status(404).json({ message: 'No invoice attached to this ticket.' });
        }

        // Provide metadata and a server-side download path
        const metadata = {
            filename: ticket.invoice.filename,
            mimeType: ticket.invoice.mimeType,
            size: ticket.invoice.size,
            uploadedBy: ticket.invoice.uploadedBy,
            uploadedAt: ticket.invoice.uploadedAt,
            downloadUrl: `/api/tickets/${ticket._id}/invoice/view`
        };

        res.json({ invoice: metadata });
    } catch (err) {
        console.error('Error fetching invoice metadata:', err);
        res.status(500).json({ message: 'Failed to fetch invoice metadata.' });
    }
});

// Stream invoice file from S3 for a ticket (server proxies S3 with auth checks)
router.get('/:ticketId/invoice/view', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId).lean();
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Authorization same as metadata route
        const privileged = ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
        let authorized = privileged;
        if (!authorized) {
            if (req.user.role === 'Engineer') {
                authorized = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => (ap.userId && ap.userId.toString() === req.user._id.toString()) && ap.assignmentStatus === 'accepted');
            } else if (req.user.role === 'Service Provider') {
                authorized = !!(ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted && ticket.acceptedByServiceProvider.serviceProviderId && ticket.acceptedByServiceProvider.serviceProviderId.toString() === req.user._id.toString());
            }
        }

        if (!authorized) return res.status(403).json({ message: 'Not authorized to download invoice for this ticket.' });

        if (!ticket.invoice || !ticket.invoice.originalKey) return res.status(404).json({ message: 'No invoice attached to this ticket.' });

        const key = ticket.invoice.originalKey;
        const { stream, contentType } = await getFileStreamFromS3(key);
        res.setHeader('Content-Type', contentType || ticket.invoice.mimeType || 'application/octet-stream');
        // Suggest filename for browser downloads
        res.setHeader('Content-Disposition', `attachment; filename="${ticket.invoice.filename || 'invoice'}"`);
        stream.pipe(res);
    } catch (err) {
        console.error('Error streaming invoice file:', err);
        if (!res.headersSent) res.status(500).json({ message: 'Failed to stream invoice file.' });
    }
});

router.put('/:ticketId/payment-details', authMiddleware, authorizeRoles('Admin', 'NetCovet Manager'), async (req, res) => {
    try {
        const { paymentOverrideUpi } = req.body;
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }
        ticket.paymentOverrideUpi = paymentOverrideUpi;
        await ticket.save();
        res.json({ message: 'Payment details updated successfully.' });
    } catch (err) {
        res.status(500).json({ message: 'Failed to update payment details.' });
    }
});

router.post('/bulk-create', authMiddleware, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager' || req.user.role === 'Company Admin') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to bulk create tickets.' });
    }
}, validate('bulkCreateTickets'), async (req, res) => {
    const { tickets } = req.body;

    if (!tickets || !Array.isArray(tickets) || tickets.length === 0) {
        return res.status(400).json({ message: 'No tickets data provided.' });
    }

    const createdTickets = [];
    const failedTickets = [];

    for (const ticketInfo of tickets) {
        try {
            if (!ticketInfo.companyName || !ticketInfo.workDescription || !ticketInfo.amount) {
                failedTickets.push({ ...ticketInfo, reason: 'Missing required fields (Company Name, Work Description, Amount).' });
                continue;
            }

            // ✅ VALIDATE COMPANY EXISTS IN DATABASE
            let company = null;
            
            // First try to find by exact name (case-insensitive)
            try {
                company = await Company.findOne({ 
                    name: { $regex: new RegExp(`^${ticketInfo.companyName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
                });
            } catch (err) {
                console.error('Company search error:', err.message);
            }
            
            // If not found and looks like MongoDB ObjectId, try by ID
            if (!company && mongoose.Types.ObjectId.isValid(ticketInfo.companyName)) {
                try {
                    company = await Company.findById(ticketInfo.companyName);
                } catch (err) {
                    console.error('Company ID search error:', err.message);
                }
            }

            if (!company) {
                failedTickets.push({ 
                    ...ticketInfo, 
                    reason: `Company "${ticketInfo.companyName}" not found in database. Please create the company first or check the spelling.` 
                });
                continue;
            }

            // ✅ AUTO-FETCH SITE ADDRESS FROM COMPANY
            // If Site Address is not provided in Excel, use company's address
            let siteAddress = ticketInfo.siteAddress?.trim();
            if (!siteAddress || siteAddress === '') {
                siteAddress = company.address;
                if (!siteAddress) {
                    failedTickets.push({ 
                        ...ticketInfo, 
                        reason: `Company "${company.name}" has no address. Please provide Site Address in Excel or update company.` 
                    });
                    continue;
                }
            }

            const geocodeResponse = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
                params: {
                    address: siteAddress,
                    key: process.env.GOOGLE_MAPS_API_KEY,
                    componentRestrictions: 'country:IN',
                }
            });
            if (geocodeResponse.data.status !== 'OK' || !geocodeResponse.data.results[0]) {
                // Try fallback address if the first attempt returned establishment/company
                const stripped = stripLeadingCompanyNameForGeocode(siteAddress);
                if (stripped && stripped !== siteAddress) {
                    const fallback = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
                        params: { address: stripped, key: process.env.GOOGLE_MAPS_API_KEY, componentRestrictions: 'country:IN' }
                    });
                    if (fallback && fallback.data && fallback.data.status === 'OK' && fallback.data.results[0]) {
                        // use fallback
                        const { lat, lng } = fallback.data.results[0].geometry.location;
                        siteAddress = fallback.data.results[0].formatted_address || stripped;
                        geocodeResponse.data.results[0] = fallback.data.results[0];
                    }
                }
            }

            if (geocodeResponse.data.status !== 'OK' || !geocodeResponse.data.results[0]) {
                failedTickets.push({ ...ticketInfo, reason: `Address "${siteAddress}" could not be geocoded.` });
                continue;
            }

            const { lat, lng } = geocodeResponse.data.results[0].geometry.location;

            const newTicket = new Ticket({
                ...ticketInfo,
                companyId: company._id, // Use validated company ID
                companyName: company.name, // Use exact company name from database
                siteAddress: geocodeResponse.data.results[0].formatted_address,
                coordinates: { latitude: lat, longitude: lng },
                paymentStatus: 'Pending',
                createdBy: req.user._id,
                interactions: [{ event: 'Ticket created via bulk upload', actor: req.user.fullName }],
            });

            // Apply publishAction semantics:
            // - publish => set Open only when all publishing requirements are present; otherwise Draft
            // - notPublish => set Not Published only when ready; otherwise Draft
            // - no publishAction => default to Open if ready, otherwise Draft (do not default to Not Published)
            const action = (req.body.publishAction || '').toString();
            const hasVisibility = newTicket.visibility && newTicket.visibility !== 'Draft';
            const hasContacts = (Array.isArray(newTicket.serviceProviders) && newTicket.serviceProviders.length > 0) || (Array.isArray(newTicket.spocs) && newTicket.spocs.length > 0);
            const hasPriceVisibility = Array.isArray(newTicket.hideAmountFrom);
            const ready = Boolean(hasVisibility && hasContacts && hasPriceVisibility);

            if (action === 'publish') {
                newTicket.status = ready ? 'Open' : 'Draft';
            } else if (action === 'notPublish') {
                // Only mark Not Published when all publish criteria are present - otherwise stay Draft
                newTicket.status = ready ? 'Not Published' : 'Draft';
            } else {
                // Default: make ticket Open if it already meets publish criteria; otherwise keep as Draft
                newTicket.status = ready ? 'Open' : 'Draft';
            }
            
            // Bulk uploads don't provide visibility, contacts, or hideAmountFrom
            // So these will be undefined/empty, triggering Draft status in pre-save hook
            // Explicitly ensure they're set for the draft check
            if (!newTicket.visibility) {
                newTicket.visibility = 'Draft';
            }
            if (!newTicket.serviceProviders) {
                newTicket.serviceProviders = [];
            }
            if (!newTicket.spocs) {
                newTicket.spocs = [];
            }
            if (!newTicket.hideAmountFrom) {
                newTicket.hideAmountFrom = [];
            }

            const savedTicket = await newTicket.save();
            createdTickets.push(savedTicket);

        } catch (error) {
            console.error('Bulk ticket creation error:', error);
            failedTickets.push({ 
                ...ticketInfo, 
                reason: error.message || 'An unknown error occurred during creation.',
                companyName: ticketInfo.companyName,
                workDescription: ticketInfo.workDescription 
            });
        }
    }

    // Emit socket event for bulk created tickets
    const io = req.app.get('io');
    if (io && createdTickets.length > 0) {
        const createdIds = createdTickets.map(t => t._id);
        const statuses = [...new Set(createdTickets.map(t => t.status))];
            io.emit('ticketCreated', { 
                bulkCreated: true,
                createdCount: createdTickets.length,
                createdIds,
                statuses
            });
    }


    res.status(201).json({
        message: `Bulk process completed. ${createdTickets.length} tickets created, ${failedTickets.length} failed.`, 
        createdCount: createdTickets.length,
        failedCount: failedTickets.length,
        failures: failedTickets
    });
});

// --- ENGINEERROUTES ---

// ENGINEER: Get tickets available for engineer to request access
router.get('/engineer/available', authMiddleware, async (req, res) => {
    try {
        const engineer = await User.findById(req.user._id);
        const { city } = req.query;

        console.log('=== ENGINEER AVAILABLE TICKETS DEBUG ===');
        console.log('Engineer:', engineer.fullName);
        console.log('Engineer expertise:', engineer.expertise);
        console.log('Engineer serviceAreas:', engineer.serviceAreas);
        console.log('City filter:', city);

        let query = {
            status: 'Open',
            // Exclude tickets already accepted by a Service Provider - engineers should not see those
            'acceptedByServiceProvider.isAccepted': { $ne: true },
            expertiseRequired: { $in: engineer.expertise },
            $expr: { $lt: ['$acceptedEngineersCount', '$requiredEngineers'] }, // Still needs engineers
            // VISIBILITY FILTERING: Only show tickets where Engineer role is allowed
            $or: [
                // Tickets with visibility = 'Visible to All' (open to everyone)
                { visibility: 'Visible to All' },
                // Tickets with visibility = 'Direct Engineer' (for engineers)
                { visibility: 'Direct Engineer' },
                // Legacy field support: old tickets with visibleTo array not containing 'Engineer'
                { 
                    $and: [
                        { visibility: { $exists: false } },
                        { visibleTo: { $nin: ['Engineer'] } }
                    ]
                }
            ]
            // Explicitly EXCLUDE Service Provider-only tickets
            // (tickets with visibility = 'Service Provider' should not appear here)
        };

        // NOTE: we intentionally allow tickets with admin-sent pending assignment requests
        // to remain visible in the general available list so that other engineers may
        // independently accept them (first accept wins). The 'pending' assignments are
        // advisory and do not block other engineers from taking the ticket. Thus,
        // we do not restrict the query here.

        if (city) {
            query.siteAddress = { $regex: city, $options: 'i' };
            console.log('Applied city filter:', city);
        } else if (engineer.serviceAreas && engineer.serviceAreas.length > 0) {
            query.siteAddress = { $in: engineer.serviceAreas.map(area => new RegExp(area, "i")) };
            console.log('Applied service area filter:', engineer.serviceAreas);
        }

        console.log('Final query:', JSON.stringify(query, null, 2));

        let tickets = await Ticket.find(query).lean();
        console.log('Tickets found (raw query):', tickets.length);
        // Avoid returning 304 by making available lists always fresh
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');

        // Defensive server-side visibility filtering: ensure tickets hidden by shouldHideTicket are not returned
        // (shouldHideTicket already hides SP-accepted tickets, but add this extra guard to be safe)
        tickets = tickets.filter(ticket => {
            try {
                return !shouldHideTicket(ticket, req.user);
            } catch (e) {
                console.error('Visibility filter error for ticket', ticket._id, e);
                return false;
            }
        });

        // DEBUG: Detailed per-ticket analysis for engineer/available — helps diagnose missing tickets
        try {
            const eng = await User.findById(req.user._id).lean();
            tickets.forEach(t => {
                try {
                    const expertiseMatch = Array.isArray(t.expertiseRequired) && Array.isArray(eng?.expertise) && t.expertiseRequired.some(r => eng.expertise.includes(r));
                    console.log(`[DEBUG][engineer/available] ticket:${t._id} ticketId:${t.ticketId || 'N/A'} status:${t.status} visibility:${t.visibility} acceptedBySP:${t.acceptedByServiceProvider?.isAccepted} acceptedEng:${t.acceptedEngineersCount} requiredEng:${t.requiredEngineers} expertiseMatch:${expertiseMatch} assignedPersonnelCount:${(t.assignedPersonnel||[]).length} accessRequests:${(t.accessRequests||[]).length}`);
                    const wasHidden = shouldHideTicket(t, req.user);
                    console.log(`[DEBUG][engineer/available] shouldHideTicket(${t._id}) => ${wasHidden}`);
                } catch (e) { console.warn('[DEBUG] error analyzing ticket', t._id, e); }
            });
        } catch (e) {
            console.warn('[DEBUG] Could not load engineer to analyze tickets', e?.message || e);
        }

        console.log('Tickets after visibility filtering:', tickets.length);

        // Prevent client-side or intermediate proxies from returning 304 Not Modified
        // for the available list — we always want fresh results on navigation.
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');

        // Log Acme tickets specifically
        const acmeTickets = tickets.filter(t => t.companyName?.includes('Acme'));
        console.log('Acme tickets found:', acmeTickets.length);
        acmeTickets.forEach(ticket => {
            console.log('Acme ticket location:', ticket.siteAddress);
        });

        res.json(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)));
    } catch (err) {
        console.error('Error fetching available tickets:', err);
        res.status(500).json({ message: 'Server Error' });
    }
});

// ENGINEER: Get tickets already accepted by the logged-in engineer (Assigned/In Progress)
router.get('/engineer/accepted', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'Engineer') return res.status(403).json({ message: 'Not authorized' });

        // Return tickets where the engineer has accepted assignment and ticket is currently active
        // We limit to 'Assigned' and 'In Progress' so historical/completed tickets (Closed/Completed) are not shown
        // Debug: log the incoming request and filters
        console.log('[DEBUG] engineer/accepted called - user:', req.user._id);
        // Allow a transient match for tickets that have been accepted by the engineer
        // but may not have transitioned to 'Assigned' yet due to transaction ordering.
        // Also check for tickets with assigned personnel entries regardless of status to help debug transient cases
        const assignedEntries = await Ticket.find({ 'assignedPersonnel.userId': req.user._id }).lean();
        console.log('[DEBUG] engineer/accepted: assigned entries for user (any status):', assignedEntries.length);
        // Print a short summary of status counts for assigned entries
        try {
            const statusCounts = assignedEntries.reduce((acc, t) => {
                (t.assignedPersonnel || []).forEach(ap => {
                    if (ap.userId && ap.userId.toString() === req.user._id.toString()) {
                        acc[ap.assignmentStatus] = (acc[ap.assignmentStatus] || 0) + 1;
                    }
                });
                return acc;
            }, {});
            console.log('[DEBUG] engineer/accepted: assignmentStatus counts for user', req.user._id, statusCounts);
        } catch (e) { console.warn('[DEBUG] Could not summarize assigned entries', e?.message || e); }

        // Normal query: only matched when assignedPersonnel entry exists with assignmentStatus 'accepted'
        let tickets = await Ticket.find({
            assignedPersonnel: { $elemMatch: { userId: req.user._id, assignmentStatus: 'accepted' } },
            status: { $in: ['Open','Assigned', 'In Progress'] }
        })
        .populate('assignedPersonnel.userId', 'fullName')
        .populate('serviceProviders', 'fullName')
        .lean();

        console.log('[DEBUG] engineer/accepted: found', (tickets || []).length, 'tickets for user', req.user._id);
        // If no tickets found, attempt a fallback to catch transient state where
        // acceptedEngineersCount is set but assignedPersonnel entry is missing.
        if ((tickets || []).length === 0) {
                            // Second fallback: check interactions for 'accepted' messages that include this engineer's name
                            try {
                                const nameEscaped = req.user.fullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                                const interactionFallback = await Ticket.find({
                                    status: { $in: ['Open', 'Assigned', 'In Progress'] },
                                    interactions: { $elemMatch: { event: { $regex: `Engineer ${nameEscaped} accepted`, $options: 'i' } } }
                                }).lean();
                                if (interactionFallback && interactionFallback.length > 0) {
                                    console.log('[DEBUG] engineer/accepted: interaction fallback matched', interactionFallback.length, 'tickets for user', req.user._id);
                                    tickets = interactionFallback;
                                }
                            } catch (e) { console.warn('[DEBUG] engineer/accepted: interaction fallback error', e?.message || e); }
            try {
                const fallback = await Ticket.find({
                    'assignedPersonnel.userId': req.user._id,
                    status: { $in: ['Open','Assigned','In Progress'] },
                    acceptedEngineersCount: { $gt: 0 }
                }).lean();
                if (fallback && fallback.length > 0) {
                    console.log('[DEBUG] engineer/accepted: fallback matched', fallback.length, 'tickets for user', req.user._id);
                    // Use fallback tickets but ensure we don't return stale private fields
                    tickets = fallback;
                }
            } catch (e) { console.warn('[DEBUG] engineer/accepted fallback error', e?.message || e); }
        }
        if ((tickets || []).length > 0) tickets.forEach(t => console.log('[DEBUG] ticket:', t._id, 'status', t.status, 'assignedPersonnel count', t.assignedPersonnel?.length));
        return res.json(tickets.map(t => hidePriceIfNeeded(t, req.user)));
    } catch (err) {
        console.error('Error fetching engineer accepted tickets:', err);
        res.status(500).json({ message: 'Server Error' });
    }
});

// ENGINEER: Get tickets with pending assignments for the logged-in engineer
router.get('/engineer/pending-assignments', authMiddleware, async (req, res) => {
    try {
        const tickets = await Ticket.find({
            assignedPersonnel: {
                $elemMatch: {
                    userId: req.user._id ||  req.user.id,
                    assignmentStatus: 'pending'
                }
            }
        });
        console.log('[DEBUG] /engineer/pending-assignments: found', (tickets || []).length, 'tickets for user', req.user._id);
        res.json(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)));
    } catch (err) { res.status(500).json({ message: 'Server Error' }); }
});

// SERVICE PROVIDER: Get tickets with pending assignments for the logged-in service provider
router.get('/serviceprovider/pending-assignments', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'Service Provider') return res.status(403).json({ message: 'Not authorized.' });

        const tickets = await Ticket.find({
            assignedPersonnel: {
                $elemMatch: {
                    userId: req.user._id || req.user.id,
                    assignmentStatus: 'pending',
                    role: 'Service Provider'
                }
            }
        });

        res.json(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)));
    } catch (err) {
        console.error('Error fetching SP pending assignments:', err);
        res.status(500).json({ message: 'Server Error' });
    }
});

// ENGINEER: Respond to a pending assignment (accept or reject)
router.put('/engineer/respond-assignment/:ticketId', authMiddleware, async (req, res) => {
    try {
        const { response } = req.body; // 'accepted' or 'rejected'
        
        if (!['accepted', 'rejected'].includes(response)) {
            return res.status(400).json({ message: 'Response must be "accepted" or "rejected".' });
        }

        // Load ticket to get requiredEngineers value and to validate existence
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Check if there is a pending assignment for this engineer
        const hasPending = ticket.assignedPersonnel && ticket.assignedPersonnel.some(p => p.userId && p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'pending');
        if (!hasPending) {
            return res.status(404).json({ message: 'No pending assignment found for this ticket.' });
        }

        if (response === 'accepted') {
            // New rule: Allow engineers to accept multiple tickets only when activity windows do not overlap
            // and have at least 1 hour gap between windows.
            // We'll check this against the engineer's already accepted tickets.
            const getWindows = (t) => {
                const windows = [];
                if (t.activityStart && t.activityEnd) {
                    windows.push([new Date(t.activityStart), new Date(t.activityEnd)]);
                }
                // activityWindows array format: [{ date: Date, timeFrom: 'HH:MM', timeTo: 'HH:MM' }]
                if (Array.isArray(t.activityWindows) && t.activityWindows.length) {
                    t.activityWindows.forEach(w => {
                        try {
                            if (w.date && w.timeFrom && w.timeTo) {
                                const base = new Date(w.date);
                                const [fh, fm] = w.timeFrom.split(':').map(Number);
                                const [th, tm] = w.timeTo.split(':').map(Number);
                                const start = new Date(base);
                                start.setHours(fh, fm, 0, 0);
                                const end = new Date(base);
                                end.setHours(th, tm, 0, 0);
                                windows.push([start, end]);
                            }
                        } catch (e) { /* ignore */ }
                    });
                }
                return windows;
            };

            const newTicketWindows = getWindows(ticket);
            if (newTicketWindows.length === 0) {
                // If the new ticket has no activity window, we can't enforce this rule, so allow accept.
            } else {
                const alreadyAccepted = await Ticket.find({
                    'assignedPersonnel': { $elemMatch: { userId: req.user._id, assignmentStatus: 'accepted' } }
                }).lean();

                const minGap = 60 * 60 * 1000; // 1 hour in ms

                for (const existing of alreadyAccepted) {
                    const existingWindows = getWindows(existing);
                    for (const [aStart, aEnd] of existingWindows) {
                        for (const [bStart, bEnd] of newTicketWindows) {
                            // Allowed only if aEnd + minGap <= bStart OR bEnd + minGap <= aStart
                            if (!(aEnd.getTime() + minGap <= bStart.getTime() || bEnd.getTime() + minGap <= aStart.getTime())) {
                                return res.status(400).json({ message: 'Cannot accept this ticket due to overlapping activity window (requires 1 hour gap) with another accepted ticket.', conflictTicketId: existing._id });
                            }
                        }
                    }
                }
            }
            // Attempt atomic accept: only accept if acceptedEngineersCount < requiredEngineers
            const required = ticket.requiredEngineers || 1;

            const updated = await Ticket.findOneAndUpdate(
                {
                    _id: ticket._id,
                    acceptedEngineersCount: { $lt: required },
                    'assignedPersonnel': { $elemMatch: { userId: req.user._id, assignmentStatus: 'pending' } }
                },
                {
                    $set: { 'assignedPersonnel.$.assignmentStatus': 'accepted' },
                    $inc: { acceptedEngineersCount: 1 },
                    $push: { interactions: { event: `Engineer ${req.user.fullName} accepted the assignment.`, actor: req.user.fullName } }
                },
                { new: true }
            );

            if (!updated) {
                return res.status(400).json({ message: 'Unable to accept assignment (maybe quota met or not pending).' });
            }

            // If we've reached requiredEngineers after this accept, cancel remaining pending entries
            if (updated.acceptedEngineersCount >= required) {
                // Set status (if still Open -> Assigned) and mark remaining pending entries as cancelled in one update
                await Ticket.updateOne({ _id: ticket._id }, {
                    $set: { status: (updated.status === 'Open' ? 'Assigned' : updated.status), 'assignedPersonnel.$[elem].assignmentStatus': 'cancelled' },
                    // Clear any outstanding accessRequests because the required engineers have accepted
                    $pull: { accessRequests: { userId: { $ne: req.user._id } } }
                }, {
                    arrayFilters: [{ 'elem.assignmentStatus': 'pending' }]
                });
            } else {
                // Ensure status reflects at least 'Assigned' when first accept happens
                if (updated.status === 'Open' && updated.acceptedEngineersCount > 0) {
                    await Ticket.updateOne({ _id: ticket._id }, { $set: { status: 'Assigned' } });
                }
            }

            // Remove the current user's access request (if any) — it's handled by the assignment now
            try {
                await Ticket.updateOne({ _id: ticket._id }, { $pull: { accessRequests: { userId: req.user._id } } });
            } catch (e) {
                console.warn('[ASSIGN] Failed to remove accessRequest for accepted engineer', req.user._id, e.message || e);
            }

            // Create or ensure ticket conversation room exists
            const Conversation = require('../models/Conversation');
            let conversation = await Conversation.findOne({ ticketId: ticket._id });
            if (!conversation) {
                const adminUsers = await User.find({
                    $or: [
                        { role: 'Admin' },
                        { role: 'NetCovet Manager' },
                        { role: 'Company Admin', companyId: ticket.companyId }
                    ]
                }).select('_id');
                const adminIds = adminUsers.map(user => user._id);
                const allParticipants = [req.user._id, ...adminIds];
                conversation = new Conversation({ ticketId: ticket._id, participants: allParticipants, lastMessageAt: new Date() });
                await conversation.save();
                console.log(`Created ticket conversation room for ticket ${ticket.ticketId} with ${allParticipants.length} participants`);
            } else {
                if (!conversation.participants.includes(req.user._id)) {
                    conversation.participants.push(req.user._id);
                    await conversation.save();
                    console.log(`Added engineer ${req.user.fullName} to existing ticket conversation`);
                }
            }
            
            const io = req.app.get('io');
            if (io) {
                io.emit('ticket_updated', {
                    _id: ticket._id,
                    status: ticket.status,
                    updatedAt: ticket.updatedAt || new Date(),
                    companyId: ticket.companyId
                });
            }

                // Only include conversationId if a conversation was created
                const resp = { message: 'Assignment accepted successfully.', ticket };
                if (typeof conversation !== 'undefined' && conversation && conversation._id) resp.conversationId = conversation._id;
                res.json(resp);
        } else {
            // Reject: remove the pending assignment atomically and clear any outstanding access request for this user.
            await Ticket.updateOne({ _id: ticket._id }, {
                $pull: { assignedPersonnel: { userId: req.user._id, assignmentStatus: 'pending' }, accessRequests: { userId: req.user._id } },
                $push: { interactions: { event: `Engineer ${req.user.fullName} rejected the assignment.`, actor: req.user.fullName } }
            });

            // DEBUG: Log the current assignedPersonnel entries after rejection so we can confirm state
            try {
                const post = await Ticket.findById(ticket._id).lean();
                console.log('[DEBUG] respond-assignment: post-reject assignedPersonnel length:', (post.assignedPersonnel || []).length);
                console.log('[DEBUG] respond-assignment: post-reject accessRequests length:', (post.accessRequests || []).length);
            } catch (err) { console.warn('[DEBUG] could not read ticket after rejection', err?.message || err); }

            const fresh = await Ticket.findById(ticket._id);
            const io = req.app.get('io');
            if (io) {
                io.emit('ticket_updated', {
                    _id: fresh._id,
                    updatedAt: fresh.updatedAt || new Date(),
                    companyId: fresh.companyId
                });
            }

            return res.json({ message: 'Assignment rejected successfully.' });
        }

        // Fetch latest ticket state to return and emit
        const freshTicket = await Ticket.findById(ticket._id);
        const io = req.app.get('io');
                if (io) {
            io.emit('ticket_updated', {
                _id: freshTicket._id,
                status: freshTicket.status,
                updatedAt: freshTicket.updatedAt || new Date(),
                companyId: freshTicket.companyId
            });
                    try {
                        io.to(`user:${req.user._id.toString()}`).emit('ticket_updated', { _id: freshTicket._id, status: freshTicket.status, updatedAt: freshTicket.updatedAt || new Date(), companyId: freshTicket.companyId });
                    } catch (e) { }
        }

        const resp2 = { message: 'Assignment accepted successfully.', ticket: freshTicket };
        if (typeof conversation !== 'undefined' && conversation && conversation._id) resp2.conversationId = conversation._id;
        return res.json(resp2);
    } catch (err) {
        console.error('Error responding to assignment:', err);
        res.status(500).json({ message: 'Server Error responding to assignment.' });
    }
});

// ENGINEER: Accept an available ticket directly
router.put('/:ticketId/accept', authMiddleware, async (req, res) => {
    try {
        // Only users with role 'Engineer' should use this endpoint.
        if (req.user.role !== 'Engineer') {
            return res.status(403).json({ message: 'Only Engineers can accept tickets via this endpoint. Service Providers should use the service-provider acceptance endpoints.' });
        }
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if the ticket is Open and still needs engineers
        if (ticket.status !== 'Open' || ticket.acceptedEngineersCount >= ticket.requiredEngineers) {
            return res.status(400).json({ message: 'This ticket is not available for acceptance.' });
        }

        // Check if the engineer is already assigned to this ticket
        const assignedEntry = ticket.assignedPersonnel && ticket.assignedPersonnel.find(p => p.userId && p.userId.toString() === req.user._id.toString());
        if (assignedEntry) {
            // If assignment was already accepted, disallow duplicate
            if (assignedEntry.assignmentStatus === 'accepted') {
                return res.status(400).json({ message: 'You are already assigned to this ticket.' });
            }
            // If the admin previously sent a pending assignment to this engineer, allow the engineer to accept it
            if (assignedEntry.assignmentStatus === 'pending') {
                const required = ticket.requiredEngineers || 1;
                // Atomically flip pending -> accepted while increasing the accepted count
                const updated = await Ticket.findOneAndUpdate(
                    {
                        _id: ticket._id,
                        acceptedEngineersCount: { $lt: required },
                        'assignedPersonnel': { $elemMatch: { userId: req.user._id, assignmentStatus: 'pending' } }
                    },
                    {
                        $set: { 'assignedPersonnel.$.assignmentStatus': 'accepted' },
                        $inc: { acceptedEngineersCount: 1 },
                        $push: { interactions: { event: `Engineer ${req.user.fullName} accepted the assignment.`, actor: req.user.fullName } }
                    },
                    { new: true }
                );

                if (!updated) {
                    return res.status(400).json({ message: 'Unable to accept the pending assignment. It may have been cancelled or the quota met.' });
                }

                // If we've reached requiredEngineers, cancel remaining pending entries
                if (updated.acceptedEngineersCount >= required) {
                    await Ticket.updateOne({ _id: ticket._id }, {
                        $set: { status: (updated.status === 'Open' ? 'Assigned' : updated.status), 'assignedPersonnel.$[elem].assignmentStatus': 'cancelled' },
                        $pull: { accessRequests: { userId: { $ne: req.user._id } } }
                    }, { arrayFilters: [{ 'elem.assignmentStatus': 'pending' }] });
                } else {
                    if (updated.status === 'Open' && updated.acceptedEngineersCount > 0) {
                        await Ticket.updateOne({ _id: ticket._id }, { $set: { status: 'Assigned' } });
                    }
                }

                // Ensure a conversation exists for this ticket so the engineer can join the chat
                const Conversation = require('../models/Conversation');
                let conversation = await Conversation.findOne({ ticketId: ticket._id });
                if (!conversation) {
                    const adminUsers = await User.find({
                        $or: [
                            { role: 'Admin' },
                            { role: 'NetCovet Manager' },
                            { role: 'Company Admin', companyId: ticket.companyId }
                        ]
                    }).select('_id');
                    const adminIds = adminUsers.map(user => user._id);
                    const allParticipants = [req.user._id, ...adminIds];
                    conversation = new Conversation({ ticketId: ticket._id, participants: allParticipants, lastMessageAt: new Date() });
                    await conversation.save();
                } else if (!conversation.participants.includes(req.user._id)) {
                    conversation.participants.push(req.user._id);
                    await conversation.save();
                }

                const fresh = await Ticket.findById(ticket._id).populate('assignedPersonnel.userId', 'fullName').lean();
                const io = req.app.get('io');
                if (io) {
                    io.emit('ticket_updated', { _id: fresh._id, status: fresh.status, updatedAt: fresh.updatedAt || new Date(), companyId: fresh.companyId });
                    try { io.to(`user:${req.user._id.toString()}`).emit('ticket_updated', { _id: fresh._id, status: fresh.status, updatedAt: fresh.updatedAt || new Date(), companyId: fresh.companyId }); } catch (e) {}
                }

                const resp3 = { message: 'Pending assignment accepted successfully.', ticket: hidePriceIfNeeded(fresh, req.user) };
                if (typeof conversation !== 'undefined' && conversation && conversation._id) resp3.conversationId = conversation._id;
                return res.json(resp3);
            }
        }

        // Check if the engineer has the required expertise
        const engineer = await User.findById(req.user._id);
        const hasExpertise = ticket.expertiseRequired.every(exp => engineer.expertise.includes(exp));
        if (!hasExpertise) {
            return res.status(403).json({ message: 'You do not have the required expertise for this ticket.' });
        }

        // NEW RULE: Enforce non-overlapping activity windows + 1 hour gap
        const getWindows = (t) => {
            const windows = [];
            if (t.activityStart && t.activityEnd) {
                windows.push([new Date(t.activityStart), new Date(t.activityEnd)]);
            }
            if (Array.isArray(t.activityWindows) && t.activityWindows.length) {
                t.activityWindows.forEach(w => {
                    try {
                        if (w.date && w.timeFrom && w.timeTo) {
                            const base = new Date(w.date);
                            const [fh, fm] = w.timeFrom.split(':').map(Number);
                            const [th, tm] = w.timeTo.split(':').map(Number);
                            const start = new Date(base);
                            start.setHours(fh, fm, 0, 0);
                            const end = new Date(base);
                            end.setHours(th, tm, 0, 0);
                            windows.push([start, end]);
                        }
                    } catch (e) { /* ignore */ }
                });
            }
            return windows;
        };

        const newTicketWindows = getWindows(ticket);
        if (newTicketWindows.length > 0) {
            const alreadyAccepted = await Ticket.find({
                'assignedPersonnel': { $elemMatch: { userId: req.user._id, assignmentStatus: 'accepted' } }
            }).lean();

            const minGap = 60 * 60 * 1000; // 1 hour in ms
            for (const existing of alreadyAccepted) {
                const existingWindows = getWindows(existing);
                for (const [aStart, aEnd] of existingWindows) {
                    for (const [bStart, bEnd] of newTicketWindows) {
                        if (!(aEnd.getTime() + minGap <= bStart.getTime() || bEnd.getTime() + minGap <= aStart.getTime())) {
                            return res.status(400).json({ message: 'Cannot accept this ticket due to overlapping activity window (requires 1 hour gap) with another accepted ticket.', conflictTicketId: existing._id });
                        }
                    }
                }
            }
        }

        // Use an atomic update to add this engineer only if required quota isn't met
        const required = ticket.requiredEngineers || 1;
        const updated = await Ticket.findOneAndUpdate(
            {
                _id: ticket._id,
                acceptedEngineersCount: { $lt: required },
                'assignedPersonnel.userId': { $ne: req.user._id }
            },
            {
                $push: { assignedPersonnel: { userId: req.user._id, name: req.user.fullName, role: req.user.role, assignmentStatus: 'accepted' } },
                $inc: { acceptedEngineersCount: 1 },
                $push: { interactions: { event: `Engineer ${req.user.fullName} accepted the ticket.`, actor: req.user.fullName } }
            },
            { new: true }
        );

        if (!updated) {
            return res.status(400).json({ message: 'This ticket is not available for acceptance (maybe quota met or already assigned).' });
        }

        // If we've reached requiredEngineers, cancel any other pending assigned entries
        if (updated.acceptedEngineersCount >= required) {
            await Ticket.updateOne({ _id: ticket._id }, {
                $set: { status: (updated.status === 'Open' ? 'Assigned' : updated.status), 'assignedPersonnel.$[elem].assignmentStatus': 'cancelled' },
                $pull: { accessRequests: { userId: { $ne: req.user._id } } }
            }, { arrayFilters: [{ 'elem.assignmentStatus': 'pending' }] });
        } else {
            if (updated.status === 'Open' && updated.acceptedEngineersCount > 0) {
                await Ticket.updateOne({ _id: ticket._id }, { $set: { status: 'Assigned' } });
            }
        }
                
                // NOTE: Conversation creation is deferred until the engineer moves the ticket to current
                // to avoid creating chat rooms immediately on accept. The chat will be created
                // when the engineer calls /move-to-current or when background tracking is started.

                // Fetch the latest ticket after updates and return that to callers so
                // client code receives the accurate state immediately (status, assignedPersonnel, counters)
                const fresh = await Ticket.findById(ticket._id)
                    .populate('assignedPersonnel.userId', 'fullName')
                    .lean();

                const io = req.app.get('io');
                if (io) {
                    io.emit('ticket_updated', {
                        _id: fresh._id,
                        status: fresh.status,
                        updatedAt: fresh.updatedAt || new Date(),
                        companyId: fresh.companyId
                    });
                    // Also emit to the specific engineer who just accepted so their mobile client
                    // receives immediate notification even if global propagation is delayed
                    try {
                        io.to(`user:${req.user._id.toString()}`).emit('ticket_updated', {
                            _id: fresh._id,
                            status: fresh.status,
                            updatedAt: fresh.updatedAt || new Date(),
                            companyId: fresh.companyId
                        });
                        console.log('[DEBUG] Emitted ticket_updated to engineer user room:', `user:${req.user._id.toString()}`);
                    } catch (e) {
                        console.warn('[DEBUG] Failed to emit targeted ticket_updated to engineer:', e?.message || e);
                    }
                    // DEBUG: If the assignedPersonnel entry was missing due to a write race,
                    // ensure an accepted assignedPersonnel entry exists so queries for
                    // /engineer/accepted will find it.
                    try {
                        const hasEntry = (fresh.assignedPersonnel || []).some(ap => ap.userId && ap.userId.toString() === req.user._id.toString() && ap.assignmentStatus === 'accepted');
                        if (!hasEntry) {
                            console.log('[DEBUG] Missing assignedPersonnel accepted entry for user', req.user._id, '— adding fallback entry');
                            await Ticket.updateOne({ _id: fresh._id }, { $push: { assignedPersonnel: { userId: req.user._id, name: req.user.fullName, role: req.user.role || 'Engineer', assignmentStatus: 'accepted' } } });
                        }
                    } catch (e) { console.warn('[DEBUG] Could not ensure assignedPersonnel accepted entry', e?.message || e); }
                }

                console.log('[DEBUG] Engineer accepted ticket - ticket id:', fresh._id);
                console.log('[DEBUG] -> assignedPersonnel entries:', (fresh.assignedPersonnel || []).map(p => ({ userId: p.userId?.toString?.() || p.userId, status: p.assignmentStatus, role: p.role })).slice(0,10));
                console.log('[DEBUG] -> does assignedPersonnel include current user:', !!(fresh.assignedPersonnel || []).some(p => p.userId && p.userId.toString() === req.user._id.toString()));
                // targeted update for the engineer who accepted
                try { io.to(`user:${req.user._id.toString()}`).emit('ticket_updated', { _id: fresh._id, status: fresh.status, updatedAt: fresh.updatedAt || new Date(), companyId: fresh.companyId }); } catch (e) {}

                const resp4 = { message: 'Ticket accepted successfully.', ticket: hidePriceIfNeeded(fresh, req.user) };
                if (typeof conversation !== 'undefined' && conversation && conversation._id) resp4.conversationId = conversation._id;
                res.json(resp4);

    } catch (err) {
        console.error('Error accepting ticket directly:', err);
        res.status(500).json({ message: 'Server Error accepting ticket.' });
    }
});

// ENGINEER: Get the engineer's currently active ticket
router.get('/engineer/active-ticket', authMiddleware, async (req, res) => {
    try {
        console.log(`[DEBUG] active-ticket request for user: ${req.user._id}, role: ${req.user.role}`);
        
        const ticket = await Ticket.findOne({
            // Only return Assigned as active if this user is the currentEngineer.
            // Otherwise prefer 'In Progress', 'On-Hold', 'Completed'.
            $or: [
                { status: { $in: ['In Progress', 'Completed', 'On-Hold'] } },
                { status: 'Assigned', currentEngineerId: req.user._id }
            ],
            assignedPersonnel: {
                $elemMatch: {
                    userId: req.user._id,
                    assignmentStatus: 'accepted'
                }
            }
        });
        
        console.log(`[DEBUG] Found ticket: ${ticket ? ticket._id : 'null'}`);
        
        // Always return a response, even if ticket is null
        const response = ticket ? hidePriceIfNeeded(ticket, req.user) : null;
        console.log(`[DEBUG] Sending response: ${response ? 'ticket data' : 'null'}`);
        
        res.json(response);
    } catch (err) { 
        console.error('Error in /engineer/active-ticket:', err);
        console.error('Stack trace:', err.stack);
        res.status(500).json({ message: 'Server Error' }); 
    }
});

// SERVICE PROVIDER: Get the service provider's currently active ticket (self-work)
router.get('/serviceprovider/active-ticket', authMiddleware, async (req, res) => {
    try {
        // Ensure caller is a Service Provider (optional - allow role flexibility if desired)
        if (req.user.role !== 'Service Provider' && req.user.role !== 'Admin') {
            // Allow Admins as well for debugging/inspection; other roles get 403
            if (req.user.role !== 'Admin') return res.status(403).json({ message: 'Not authorized to view this endpoint.' });
        }

        console.log(`[DEBUG] serviceprovider active-ticket request for user: ${req.user._id}, role: ${req.user.role}`);

        const ticket = await Ticket.findOne({
            status: { $in: ['Assigned', 'In Progress', 'Completed', 'On-Hold'] },
            assignedPersonnel: {
                $elemMatch: {
                    userId: req.user._id,
                    assignmentStatus: 'accepted'
                }
            }
        });

        console.log(`[DEBUG] SP Found ticket: ${ticket ? ticket._id : 'null'}`);

        const response = ticket ? hidePriceIfNeeded(ticket, req.user) : null;
        res.json(response);
    } catch (err) {
        console.error('Error in /serviceprovider/active-ticket:', err);
        res.status(500).json({ message: 'Server Error' });
    }
});



// ENGINEER: Put a ticket on hold
router.put('/:ticketId/hold', authMiddleware, async (req, res) => {
    try {
        const { reason } = req.body;
        if (!reason) {
            return res.status(400).json({ message: 'A reason for putting the ticket on hold is required.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if the engineer is assigned to this ticket
        const isAssigned = ticket.assignedPersonnel.some(p => p.userId.toString() === req.user.id && p.assignmentStatus === 'accepted');
        if (!isAssigned) {
            return res.status(403).json({ message: 'You are not authorized to modify this ticket.' });
        }

        ticket.status = 'On-Hold';
        ticket.holdReason = reason;
        ticket.interactions.push({ event: `Ticket put on hold by ${req.user.fullName}`, actor: req.user.fullName });
                await ticket.save();

                const io = req.app.get('io');
                if (io) {
                    io.emit('ticket_updated', {
                        _id: ticket._id,
                        status: ticket.status,
                        updatedAt: ticket.updatedAt || new Date(),
                        companyId: ticket.companyId
                    });
                    try { io.to(`user:${req.user._id.toString()}`).emit('ticket_updated', { _id: ticket._id, status: ticket.status, updatedAt: ticket.updatedAt || new Date(), companyId: ticket.companyId }); } catch(e) {}
                }

                res.json({ message: 'Ticket has been put on hold.', ticket });
    } catch (error) {
        res.status(500).json({ message: 'Server error while putting ticket on hold.' });
    }
});

// ENGINEER: Unhold a ticket
router.put('/:ticketId/unhold', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if the engineer is assigned to this ticket
        const isAssigned = ticket.assignedPersonnel.some(p => p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'accepted');
        if (!isAssigned) {
            return res.status(403).json({ message: 'You are not authorized to modify this ticket.' });
        }

        if (ticket.status !== 'On-Hold') {
            return res.status(400).json({ message: 'Ticket is not on hold.' });
        }

        ticket.status = 'In Progress';
        ticket.holdReason = undefined;
        ticket.interactions.push({ event: `Ticket un-held by ${req.user.fullName}`, actor: req.user.fullName });
                await ticket.save();

                const io = req.app.get('io');
                if (io) {
                    io.emit('ticket_updated', {
                        _id: ticket._id,
                        status: ticket.status,
                        updatedAt: ticket.updatedAt || new Date(),
                        companyId: ticket.companyId
                    });
                }

                res.json({ message: 'Ticket has been un-held.', ticket });
    } catch (error) {
        res.status(500).json({ message: 'Server error while un-holding ticket.' });
    }
});

// ENGINEER: Close a ticket
router.put('/:ticketId/close', authMiddleware, async (req, res) => {
    try {
        const { remarks } = req.body;
        if (!remarks) {
            return res.status(400).json({ message: 'Closing remarks are required.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if the engineer is assigned to this ticket
        const isAssigned = ticket.assignedPersonnel.some(p => p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'accepted');
        if (!isAssigned) {
            return res.status(403).json({ message: 'You are not authorized to close this ticket.' });
        }

        ticket.status = 'Closed';
        ticket.remarks = remarks;
        ticket.interactions.push({ event: `Ticket closed by ${req.user.fullName}`, actor: req.user.fullName });
                await ticket.save();

                const io = req.app.get('io');
                if (io) {
                    io.emit('ticket_updated', {
                        _id: ticket._id,
                        status: ticket.status,
                        updatedAt: ticket.updatedAt || new Date(),
                        companyId: ticket.companyId
                    });
                }

                res.json({ message: 'Ticket has been closed.', ticket });
    } catch (error) {
        res.status(500).json({ message: 'Server error while closing ticket.' });
    }
});

// ENGINEER: Release a ticket
router.put('/:ticketId/release', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if the engineer is assigned to this ticket
        const assignmentIndex = ticket.assignedPersonnel.findIndex(p => p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'accepted');
        if (assignmentIndex === -1) {
            return res.status(403).json({ message: 'You are not authorized to release this ticket.' });
        }

        // Decrement acceptedEngineersCount
        ticket.acceptedEngineersCount--;

        // If the ticket now has no accepted engineers or needs more engineers, set it back to Open
        if ((ticket.status === 'Assigned' || ticket.status === 'In Progress') && 
            (ticket.acceptedEngineersCount === 0 || ticket.acceptedEngineersCount < ticket.requiredEngineers)) {
            ticket.status = 'Open';
        }

        ticket.assignedPersonnel.splice(assignmentIndex, 1);
        // If this engineer was the current engineer, clear it
        if (ticket.currentEngineerId && ticket.currentEngineerId.toString() === req.user._id.toString()) {
            ticket.currentEngineerId = null;
        }
        ticket.interactions.push({ event: `Ticket released by ${req.user.fullName}`, actor: req.user.fullName });
                await ticket.save();
        
                const io = req.app.get('io');
                if (io) {
                    io.emit('ticket_updated', {
                        _id: ticket._id,
                        status: ticket.status,
                        updatedAt: ticket.updatedAt || new Date(),
                        companyId: ticket.companyId
                    });
                }

                res.json({ message: 'Ticket has been released.', ticket });
    } catch (error) {
        res.status(500).json({ message: 'Server error while releasing ticket.' });
    }
});

// ENGINEER: Get ticket history (Closed tickets)
router.get('/engineer/history', authMiddleware, async (req, res) => {
    try {
        // Include tickets where the engineer was a participant in the conversation (covers Pending Payment / Completed flows)
        const convs = await require('../models/Conversation').find({ participants: req.user._id }).select('ticketId').lean();
        const ticketIdsFromConvs = convs.map(c => c.ticketId).filter(Boolean);

        const tickets = await Ticket.find({
            $or: [
                {
                    status: 'Closed',
                    assignedPersonnel: {
                        $elemMatch: {
                            userId: req.user._id || req.user.id,
                        }
                    }
                },
                {
                    _id: { $in: ticketIdsFromConvs },
                    status: { $in: ['Completed', 'Pending Payment', 'Closed'] }
                }
            ]
        }).sort({ closedAt: -1 });

        res.json(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)));
    } catch (err) {
        res.status(500).json({ message: 'Server Error fetching ticket history.' });
    }
});

// DEPRECATED: Old PM route - Use /tickets/:ticketId/spocs instead
// Add a Client to a ticket (deprecated, kept for backward compatibility)
router.post('/:ticketId/client', [authMiddleware, authorizeRoles('Admin', 'Company Admin', 'NetCovet Manager')], async (req, res) => {
    const { clientId } = req.body;
    const { ticketId } = req.params;

    try {
        const ticket = await Ticket.findById(ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found' });
        }

        const client = await User.findById(clientId);
        if (!client) {
            return res.status(404).json({ message: 'User not found' });
        }

        // Removed role check - any user can be a client now

        if (ticket.spocs.includes(clientId)) {
            return res.status(400).json({ message: 'Client already added to this ticket' });
        }

        if (ticket.spocs.length >= 10) {
            return res.status(400).json({ message: 'A ticket can have a maximum of 10 SPOCs' });
        }

        ticket.spocs.push(clientId);
        ticket.interactions.push({ event: `SPOC ${client.fullName} added by ${req.user.fullName}`, actor: req.user.fullName });

        await ticket.save();

        res.json({ message: 'SPOC added successfully.' });

    } catch (error) {
        console.error(error.message);
        res.status(500).send('Server error');
    }
});

// SEARCH tickets across all pages (must be before /:ticketId route)
router.get('/search/tickets', authMiddleware, pagination, authorizeRoles('Admin', 'NetCovet Manager', 'Company Admin'), async (req, res) => {
    try {
        const { q, status } = req.query;
        
        if (!q || q.trim().length === 0) {
            return res.status(400).json({ message: 'Search query is required.' });
        }

        // Escape regex special characters in user-provided search query to avoid
        // invalid regular expression errors when building MongoDB $regex queries.
        const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const safeQ = escapeRegex(q.trim());

        let query = {
            $or: [
                { ticketId: { $regex: safeQ, $options: 'i' } },
                { companyName: { $regex: safeQ, $options: 'i' } },
                { siteAddress: { $regex: safeQ, $options: 'i' } },
                { workDescription: { $regex: safeQ, $options: 'i' } }
            ]
        };

        if (status) {
            const normalizedStatus = decodeURIComponent(status).replace(/-/g, ' ').trim();
            // Special-case: SP Queue is not a ticket.status value in DB. When admin searches
            // while viewing the SP Bucket, treat this as the SP-queue query (acceptedByServiceProvider)
            if (normalizedStatus.toLowerCase() === 'sp queue' || normalizedStatus.toLowerCase() === 'sp-queue') {
                // Build SP-queue base query (same logic as /sp-queue endpoint)
                const spBase = {
                    status: 'Open',
                    'acceptedByServiceProvider.isAccepted': true,
                    $or: [
                        { assignedPersonnel: { $exists: false } },
                        { assignedPersonnel: { $size: 0 } },
                        { assignedPersonnel: { $not: { $elemMatch: { assignmentStatus: 'accepted', role: 'Engineer' } } } }
                    ]
                };

                // If search q provided, combine with the SP base query
                if (q && q.trim()) {
                    query = { $and: [ spBase, {
                        $or: [
                            { ticketId: { $regex: safeQ, $options: 'i' } },
                            { companyName: { $regex: safeQ, $options: 'i' } },
                            { siteAddress: { $regex: safeQ, $options: 'i' } },
                            { workDescription: { $regex: safeQ, $options: 'i' } }
                        ]
                    } ] };
                } else {
                    query = spBase;
                }
            } else if (normalizedStatus.toLowerCase() === 'in progress') {
                query.status = 'In Progress';
                query.assignedPersonnel = { $elemMatch: { assignmentStatus: 'accepted' } };
            } else {
                query.status = normalizedStatus;
            }
        }

        if (req.user.role === 'Company Admin') {
            query.companyId = req.user.companyId;
        }

        const { skip, limit } = req.pagination || { skip: 0, limit: 20 };

        const tickets = await Ticket.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate({ path: 'assignedPersonnel.userId', select: 'fullName' })
            .populate({ path: 'serviceProviders', select: 'fullName phoneNumber' })
            .populate({ path: 'spocs', select: 'fullName phoneNumber' })
            .lean();

        const total = await Ticket.countDocuments(query);

        if (req.sendPaginated) {
            return req.sendPaginated(tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)), total);
        } else {
            const pages = Math.ceil(total / limit);
            return res.json({
                data: tickets.map(ticket => hidePriceIfNeeded(ticket, req.user)),
                pagination: { 
                    page: Math.floor(skip / limit) + 1, 
                    limit, 
                    total, 
                    pages, 
                    hasNext: Math.floor(skip / limit) + 1 < pages, 
                    hasPrev: Math.floor(skip / limit) > 0 
                }
            });
        }
    } catch (err) {
        console.error('Ticket search error:', err);
        return res.status(500).json({ message: 'Could not search tickets.' });
    }
});

// Get a single ticket by ID
router.get('/ticket/:ticketId', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId)
            .populate({
                path: 'assignedPersonnel.userId',
                select: 'fullName'
            });

        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Optional: Add role-based access control
        if (req.user.role === 'Company Admin' && ticket.companyId.toString() !== req.user.companyId.toString()) {
            return res.status(403).json({ message: 'You are not authorized to view this ticket.' });
        }

        // Enforce visibility for non-privileged users. Some endpoints (mobile clients)
        // may call this route to fetch a single ticket by ID; ensure SP-accepted tickets
        // are not disclosed to unrelated engineers or SPs.
        const isPrivileged = ['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role);
        if (!isPrivileged) {
            try {
                if (shouldHideTicket(ticket, req.user)) {
                    // Return 404 to avoid leaking existence of tickets that are hidden
                    return res.status(404).json({ message: 'Ticket not found.' });
                }
            } catch (e) {
                console.error('Visibility check error for ticket fetch:', e);
                return res.status(500).json({ message: 'Server error' });
            }
        }

        res.json(hidePriceIfNeeded(ticket, req.user));
    } catch (err) {
        console.error('Error fetching single ticket:', err);
        res.status(500).json({ message: 'Could not fetch the ticket.' });
    }
});

// DEBUG: Why would a ticket be hidden from a user? Useful for reproducing UI visibility issues
router.get('/:ticketId/visibility-debug', authMiddleware, async (req, res) => {
    try {
        // Try ObjectId first, then fall back to ticket.ticketId for human-readable IDs
        let ticket = null;
        try { ticket = await Ticket.findById(req.params.ticketId).lean(); } catch (e) { /* ignore */ }
        if (!ticket) ticket = await Ticket.findOne({ ticketId: req.params.ticketId }).lean();
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });
        const user = await User.findById(req.user._id).lean();
        const hide = shouldHideTicket(ticket, req.user);
        // Augment the response with siteAddress / service area matching info
        const engineer = await User.findById(req.user._id).lean();
        const serviceMatch = engineer?.serviceAreas && engineer.serviceAreas.some(a => new RegExp(a, 'i').test(ticket.siteAddress || ''));
        return res.json({ hide, ticketId: ticket._id, ticketIdReadable: ticket.ticketId, visibility: ticket.visibility, acceptedByServiceProvider: ticket.acceptedByServiceProvider || null, assignedPersonnel: ticket.assignedPersonnel || [], user, assignedToUser: (ticket.assignedPersonnel || []).some(ap => ap.userId && ap.userId.toString() === req.user._id.toString()), siteAddress: ticket.siteAddress, engineerServiceAreas: engineer?.serviceAreas || [], serviceAreaMatch: !!serviceMatch });
    } catch (err) {
        console.error('Visibility debug error:', err);
        res.status(500).json({ message: 'Server error during visibility check.' });
    }
});

// POST: Service Provider accepts a ticket
// Route: POST /api/tickets/:ticketId/accept-by-service-provider
// Query params: workType = 'self' (SP works on it) or 'delegate' (SP assigns to engineer)
router.post('/:ticketId/accept-by-service-provider', authMiddleware, async (req, res) => {
    try {
        // Only Service Provider role can accept tickets
        if (req.user.role !== 'Service Provider') {
            return res.status(403).json({ message: 'Only Regional Service Providers can accept tickets.' });
        }

        // Get workType from query - default to 'delegate' for backward compatibility
        const workType = req.query.workType || req.body.workType || 'delegate';
        if (!['self', 'delegate'].includes(workType)) {
            return res.status(400).json({ message: 'Invalid workType. Must be "self" or "delegate".' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if ticket is Open status
        if (ticket.status !== 'Open') {
            return res.status(400).json({ message: 'Only Open tickets can be accepted.' });
        }

        // Check if ticket visibility allows Service Provider acceptance
        if (ticket.visibility !== 'Service Provider' && ticket.visibility !== 'Visible to All') {
            return res.status(400).json({ message: 'This ticket is not available for service provider acceptance.' });
        }

        // Check if ticket is already accepted
        if (ticket.acceptedByServiceProvider?.isAccepted) {
            return res.status(400).json({ 
                message: `This ticket was already accepted by ${ticket.acceptedByServiceProvider.serviceProviderName} on ${new Date(ticket.acceptedByServiceProvider.acceptedAt).toLocaleString()}.` 
            });
        }

        // Check if Admin previously sent a pending request for this SP
        const spPending = ticket.assignedPersonnel && ticket.assignedPersonnel.find(p => p.userId && p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'pending' && p.role === 'Service Provider');
        const spAccessRequest = ticket.accessRequests && ticket.accessRequests.find(r => r.userId && r.userId.toString() === req.user._id.toString());

        if (spPending || spAccessRequest) {
            // Accept the request from the SP, respect workType
            const acceptedObj = {
                serviceProviderId: req.user._id,
                serviceProviderName: req.user.fullName,
                acceptedAt: new Date(),
                isAccepted: true
            };

            // Atomically set acceptedByServiceProvider so only the first SP to accept succeeds
            const updatedTicket = await Ticket.findOneAndUpdate({ _id: ticket._id, 'acceptedByServiceProvider.isAccepted': { $ne: true } }, { $set: { acceptedByServiceProvider: acceptedObj }, $pull: { accessRequests: { userId: req.user._id } } }, { new: true });
            if (!updatedTicket) {
                return res.status(409).json({ message: 'Another Service Provider already accepted this ticket.' });
            }

            // If there was a pending assignedPersonnel entry for SP, mark it accepted
            if (spPending) {
                await Ticket.updateOne({ _id: ticket._id, 'assignedPersonnel.userId': req.user._id }, { $set: { 'assignedPersonnel.$.assignmentStatus': 'accepted' } });
            }

            if (workType === 'self') {
                // ensure SP added as accepted personnel (if not already)
                const alreadyAssigned = updatedTicket.assignedPersonnel && updatedTicket.assignedPersonnel.some(ap => ap.userId && ap.userId.toString() === req.user._id.toString() && ap.assignmentStatus === 'accepted');
                if (!alreadyAssigned) {
                    await Ticket.updateOne({ _id: ticket._id }, { $push: { assignedPersonnel: { userId: req.user._id, name: req.user.fullName, role: 'Service Provider', assignmentStatus: 'accepted', assignedBy: req.user._id } } });
                }
                await Ticket.updateOne({ _id: ticket._id }, { $set: { status: 'Assigned' } });
            }

            // Clear all accessRequests — this admin request is honored by the first SP
            await Ticket.updateOne({ _id: ticket._id }, { $set: { accessRequests: [] } });

            // Cancel other pending assignment entries (engineers or service providers pending)
            await Ticket.updateOne({ _id: ticket._id }, {
                $set: { 'assignedPersonnel.$[elem].assignmentStatus': 'cancelled' }
            }, { arrayFilters: [{ 'elem.assignmentStatus': 'pending' }] });

            const io = req.app.get('io');
            if (io) {
                io.emit('ticket_updated', { _id: ticket._id, status: ticket.status, updatedAt: ticket.updatedAt || new Date(), companyId: ticket.companyId });
            }

            return res.json({ message: 'Service Provider accepted the admin request.', ticket: await Ticket.findById(ticket._id) });
        }

        // Update ticket with service provider acceptance (atomic so only first SP can accept)
        const acceptedObj = {
            serviceProviderId: req.user._id,
            serviceProviderName: req.user.fullName,
            acceptedAt: new Date(), // Full date with time
            isAccepted: true
        };

        const updated = await Ticket.findOneAndUpdate({ _id: ticket._id, 'acceptedByServiceProvider.isAccepted': { $ne: true } }, { $set: { acceptedByServiceProvider: acceptedObj }, $pull: { accessRequests: { userId: req.user._id } } }, { new: true });
        if (!updated) return res.status(409).json({ message: 'Another Service Provider already accepted this ticket.' });

        // BRANCH 1: Service Provider will work on ticket themselves
        if (workType === 'self') {
            // Add SP as assigned personnel with 'accepted' status
            // Use atomic update if possible (avoid double push)
            const alreadyAssigned = updated.assignedPersonnel && updated.assignedPersonnel.some(ap => ap.userId && ap.userId.toString() === req.user._id.toString() && ap.assignmentStatus === 'accepted');
            if (!alreadyAssigned) {
                await Ticket.updateOne({ _id: ticket._id }, {
                    $push: { assignedPersonnel: { userId: req.user._id, name: req.user.fullName, role: 'Service Provider', assignmentStatus: 'accepted', assignedBy: req.user._id } }
                });
            }

            // Move ticket directly to Assigned status
            await Ticket.updateOne({ _id: ticket._id }, { $set: { status: 'Assigned' } });

            ticket.interactions.push({
                event: `Ticket accepted by Regional Service Provider ${req.user.fullName} - SP will work on it themselves`,
                actor: req.user.fullName,
                timestamp: new Date()
            });

            // Save is handled by update operations above

                // NOTE: Conversation creation intentionally deferred until the engineer
                // moves the ticket to "current". This avoids creating an immediate
                // chat room when the SP simply accepts the ticket — chats are created
                // when tracking starts or the ticket becomes current.

            return res.json({
                message: 'Ticket accepted. Service Provider will work on it.',
                workType: 'self',
                ticket: ticket.toObject()
            });
        }

        // BRANCH 2: Service Provider will delegate to engineer (SP Queue flow)
        else if (workType === 'delegate') {
            // Ticket stays in Open status until engineer is assigned and accepts
            // Ticket appears in SP Queue for admin to assign engineer

            ticket.interactions.push({
                event: `Ticket accepted by Regional Service Provider ${req.user.fullName} - Awaiting engineer assignment`,
                actor: req.user.fullName,
                timestamp: new Date()
            });

            // Clear admin access requests and cancel other pending assignments; SP acceptance should cancel admin-initiated pending offers
            await Ticket.updateOne({ _id: ticket._id }, { $set: { accessRequests: [] } });
            await Ticket.updateOne({ _id: ticket._id }, { $set: { 'assignedPersonnel.$[elem].assignmentStatus': 'cancelled' } }, { arrayFilters: [{ 'elem.assignmentStatus': 'pending' }] });

            // Save the interaction
            await Ticket.updateOne({ _id: ticket._id }, { $push: { interactions: { event: `Ticket accepted by Regional Service Provider ${req.user.fullName} - Awaiting engineer assignment`, actor: req.user.fullName, timestamp: new Date() } } });

            return res.json({
                message: 'Ticket accepted. Now assign an engineer to this ticket.',
                workType: 'delegate',
                ticket: ticket.toObject()
            });
        }

        // FALLBACK: If admin previously sent a pending request to this SP, accept via that
        // Specific admin-assigned pending acceptance will be handled earlier.

    } catch (err) {
        console.error('Error accepting ticket:', err);
        res.status(500).json({ message: 'Failed to accept ticket.' });
    }
});

// POST: Service Provider rejects a ticket
// Route: POST /api/tickets/:ticketId/reject-by-service-provider
router.post('/:ticketId/reject-by-service-provider', authMiddleware, async (req, res) => {
    try {
        // Only Service Provider role can reject tickets
        if (req.user.role !== 'Service Provider') {
            return res.status(403).json({ message: 'Only Regional Service Providers can reject tickets.' });
        }

        const { reason } = req.body;
        
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if ticket visibility is set to 'Service Provider'
        if (ticket.visibility !== 'Service Provider') {
            return res.status(400).json({ message: 'This ticket is not available for service provider action.' });
        }

        // Check if ticket was already accepted by someone else
        if (ticket.acceptedByServiceProvider?.isAccepted && ticket.acceptedByServiceProvider.serviceProviderId.toString() !== req.user._id.toString()) {
            return res.status(400).json({ 
                message: `This ticket was already accepted by ${ticket.acceptedByServiceProvider.serviceProviderName}.` 
            });
        }

        // Reset acceptance (rejection means it's available again for other SPs)
        ticket.acceptedByServiceProvider = {
            serviceProviderId: null,
            serviceProviderName: null,
            acceptedAt: null,
            isAccepted: false
        };

        // Add interaction log
        const reasonText = reason ? ` Reason: ${reason}` : '';
        ticket.interactions.push({
            event: `Ticket rejected by Regional Service Provider ${req.user.fullName}.${reasonText}`,
            actor: req.user.fullName,
            timestamp: new Date()
        });

        await ticket.save();

        res.json({
            message: 'Ticket rejected successfully.',
            ticket: ticket.toObject()
        });
    } catch (err) {
        console.error('Error rejecting ticket:', err);
        res.status(500).json({ message: 'Failed to reject ticket.' });
    }
});

// GET: Return conversation details for a ticket (conversationId + participants)
// Accessible to Admins, NetCovet Manager, Company Admin, the accepted Service Provider, or assigned Engineers
router.get('/:ticketId/conversation', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId).lean();
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Authorization: Admins and managers may always view
        if (['Admin', 'NetCovet Manager'].includes(req.user.role)) {
            // allowed
        } else if (req.user.role === 'Company Admin') {
            if (!ticket.companyId || ticket.companyId.toString() !== req.user.companyId.toString()) {
                return res.status(403).json({ message: 'Not authorized.' });
            }
        } else if (req.user.role === 'Service Provider') {
            const spId = ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.serviceProviderId ? ticket.acceptedByServiceProvider.serviceProviderId.toString() : null;
            if (!spId || spId !== req.user._id.toString()) {
                return res.status(403).json({ message: 'Not authorized.' });
            }
        } else if (req.user.role === 'Engineer') {
            const isAssigned = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => ap.userId && ap.userId.toString() === req.user._id.toString() && ap.assignmentStatus === 'accepted');
            if (!isAssigned) return res.status(403).json({ message: 'Not authorized.' });
        } else {
            return res.status(403).json({ message: 'Not authorized.' });
        }

        const conversation = await Conversation.findOne({ ticketId: ticket._id }).populate('participants', '_id fullName role email').lean();
        if (!conversation) return res.status(404).json({ message: 'Conversation not found for this ticket.' });

        return res.json({ 
            conversationId: conversation._id, 
            participants: conversation.participants,
            archived: conversation.archived || false,
            archivedAt: conversation.archivedAt || null,
            archivedBy: conversation.archivedBy || null
        });
    } catch (err) {
        console.error('Error fetching conversation for ticket:', err);
        return res.status(500).json({ message: 'Server error.' });
    }
});

// POST: Ensure the accepted Service Provider is a participant on the ticket conversation
// This helps mobile clients join the chat if the conversation was created before the SP acceptance handling was added.
// Allowed for Admins/NetCovet Manager or the Service Provider who accepted the ticket.
router.post('/:ticketId/ensure-sp-participant', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Determine SP who accepted
        const spId = ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.serviceProviderId ? ticket.acceptedByServiceProvider.serviceProviderId.toString() : null;
        if (!spId) return res.status(400).json({ message: 'Ticket is not accepted by any Service Provider.' });

        // Authorization: admin/manager OR the SP themselves may call this
        if (!['Admin', 'NetCovet Manager'].includes(req.user.role)) {
            if (req.user.role === 'Company Admin') {
                if (!ticket.companyId || ticket.companyId.toString() !== req.user.companyId.toString()) {
                    return res.status(403).json({ message: 'Not authorized.' });
                }
            } else if (!(req.user.role === 'Service Provider' && req.user._id.toString() === spId)) {
                return res.status(403).json({ message: 'Not authorized.' });
            }
        }

        // Load or create conversation
        let conversation = await Conversation.findOne({ ticketId: ticket._id });
        if (!conversation) {
            // Include admin users as participants so the ticket has a monitoring set
            const adminUsers = await User.find({ $or: [ { role: 'Admin' }, { role: 'NetCovet Manager' }, { role: 'Company Admin', companyId: ticket.companyId } ] }).select('_id');
            const adminIds = adminUsers.map(u => u._id);
            conversation = new Conversation({ ticketId: ticket._id, participants: [ mongoose.Types.ObjectId(spId), ...adminIds ], lastMessageAt: new Date() });
            await conversation.save();
            console.log(`[CONV-BACKFILL] Created conversation for ticket ${ticket.ticketId || ticket._id} and added SP ${spId} + ${adminIds.length} admins.`);
            return res.json({ message: 'Conversation created and SP added.', conversationId: conversation._id });
        }

        // Add SP to participants if missing
        const hasSp = conversation.participants.some(p => p.toString() === spId);
        if (!hasSp) {
            conversation.participants.push(mongoose.Types.ObjectId(spId));
            await conversation.save();
            console.log(`[CONV-BACKFILL] Added SP ${spId} to conversation for ticket ${ticket.ticketId || ticket._id}`);
            return res.json({ message: 'SP added to conversation.', conversationId: conversation._id });
        }

        return res.json({ message: 'SP already present in conversation.', conversationId: conversation._id });
    } catch (err) {
        console.error('Error ensuring SP is participant:', err);
        return res.status(500).json({ message: 'Server error.' });
    }
});

// POST: Service Provider releases a previously accepted ticket
// Route: POST /api/tickets/:ticketId/release-by-service-provider
router.post('/:ticketId/release-by-service-provider', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'Service Provider') {
            return res.status(403).json({ message: 'Only Regional Service Providers can release tickets.' });
        }

        const { reason } = req.body;
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Determine whether the calling SP actually accepted the ticket.
        // Accept either the canonical `acceptedByServiceProvider` flag OR a self-assigned
        // entry in `assignedPersonnel` (some frontends historically wrote the latter).
        const spAcceptedByFlag = !!(ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted && ticket.acceptedByServiceProvider.serviceProviderId && ticket.acceptedByServiceProvider.serviceProviderId.toString() === req.user._id.toString());
        const spSelfAssigned = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => {
            try {
                return ap.userId && ap.userId.toString() === req.user._id.toString() && ap.assignmentStatus === 'accepted' && String(ap.role || '').toLowerCase().includes('service');
            } catch (e) { return false; }
        });

        if (!spAcceptedByFlag && !spSelfAssigned) {
            return res.status(400).json({ message: 'You can only release tickets that you have accepted.' });
        }

        // Clear acceptedByServiceProvider flag if it was set
        if (ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted && ticket.acceptedByServiceProvider.serviceProviderId && ticket.acceptedByServiceProvider.serviceProviderId.toString() === req.user._id.toString()) {
            ticket.acceptedByServiceProvider = {
                serviceProviderId: null,
                serviceProviderName: null,
                acceptedAt: null,
                isAccepted: false
            };
        }

        // If SP had self-assigned (worked on it themselves), remove those assignedPersonnel entries
        if (spSelfAssigned) {
            ticket.assignedPersonnel = ticket.assignedPersonnel.filter(ap => {
                try {
                    const isSpEntry = ap.userId && ap.userId.toString() === req.user._id.toString() && String(ap.role || '').toLowerCase().includes('service');
                    return !isSpEntry;
                } catch (e) { return true; }
            });
        }

        // If it was in SP Queue or there are no accepted assignments left, revert to Open
        const hasAcceptedEngineer = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => ap.assignmentStatus === 'accepted' && String(ap.role || '').toLowerCase().includes('engineer'));
        if (ticket.status === 'SP Queue' || !hasAcceptedEngineer) {
            ticket.status = 'Open';
        }

        // Also ensure visibility is updated so engineers can see it.
        try {
            if (ticket.visibility === 'Service Provider') {
                ticket.visibility = 'Visible to All';
                ticket.interactions.push({ event: `Visibility changed to Visible to All after SP release by ${req.user.fullName}`, actor: req.user.fullName, timestamp: new Date() });
            }
        } catch (e) {
            console.error('Error updating visibility on SP release', e);
        }

        const reasonText = reason ? ` Reason: ${reason}` : '';
        ticket.interactions.push({
            event: `Ticket released by Regional Service Provider ${req.user.fullName}.${reasonText}`,
            actor: req.user.fullName,
            timestamp: new Date()
        });

        await ticket.save();
        res.json({ message: 'Ticket released successfully.', ticket: ticket.toObject() });
    } catch (err) {
        console.error('Error releasing ticket:', err);
        res.status(500).json({ message: 'Failed to release ticket.' });
    }
});

// ADMIN: Release a ticket from a Service Provider so it becomes visible to all again
// Route: POST /api/tickets/:ticketId/release-by-admin
router.post('/:ticketId/release-by-admin', authMiddleware, authorizeRoles('Admin', 'NetCovet Manager'), async (req, res) => {
    try {
        const { reason } = req.body || {};
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        if (!ticket.acceptedByServiceProvider || !ticket.acceptedByServiceProvider.isAccepted) {
            return res.status(400).json({ message: 'Ticket is not currently accepted by a service provider.' });
        }

        // Identify service provider id (may be populated object or id)
        let spId = null;
        try {
            spId = ticket.acceptedByServiceProvider.serviceProviderId && (ticket.acceptedByServiceProvider.serviceProviderId._id ? ticket.acceptedByServiceProvider.serviceProviderId._id.toString() : ticket.acceptedByServiceProvider.serviceProviderId.toString());
        } catch (e) { spId = null; }

        const spName = ticket.acceptedByServiceProvider.serviceProviderName || (ticket.acceptedByServiceProvider.serviceProviderId && ticket.acceptedByServiceProvider.serviceProviderId.fullName) || 'Service Provider';

        // Clear acceptedByServiceProvider
        ticket.acceptedByServiceProvider = {
            serviceProviderId: null,
            serviceProviderName: null,
            acceptedAt: null,
            isAccepted: false
        };

        // Remove any assignedPersonnel entries that correspond to the service provider (self-assignment)
        if (Array.isArray(ticket.assignedPersonnel) && spId) {
            ticket.assignedPersonnel = ticket.assignedPersonnel.filter(ap => {
                const apUserId = ap.userId && (ap.userId._id ? ap.userId._id.toString() : (ap.userId && ap.userId.toString ? ap.userId.toString() : null));
                const role = (ap.role || '').toString().toLowerCase();
                // remove only entries that belong to the SP and are service-provider role
                if (apUserId === spId && (role === 'service provider' || role === 'serviceprovider' || role === 'service_provider')) {
                    return false;
                }
                return true;
            });
        }

        // Revert status to Open if no engineers have accepted it
        const hasAcceptedEngineer = Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.some(ap => ap.assignmentStatus === 'accepted' && (ap.role === 'Engineer' || ap.role === 'engineer'));
        if (!hasAcceptedEngineer) {
            ticket.status = 'Open';
        }

        // Ensure the ticket becomes visible to engineers again.
        // Admin release from an SP implies we want this available again — make visibility broad
        // so engineer queries will include it (engineers are filtered by visibility in shouldHideTicket).
        try {
            if (ticket.visibility === 'Service Provider') {
                ticket.visibility = 'Visible to All';
                ticket.interactions.push({ event: `Visibility changed to Visible to All after Admin release by ${req.user.fullName}`, actor: req.user.fullName, timestamp: new Date() });
            }
        } catch (e) {
            console.error('Error updating visibility on release-by-admin', e);
        }

        const reasonText = reason ? ` Reason: ${reason}` : '';
        ticket.interactions = ticket.interactions || [];
        ticket.interactions.push({
            event: `Ticket released from ${spName} by Admin ${req.user.fullName}.${reasonText}`,
            actor: req.user.fullName,
            timestamp: new Date()
        });

        await ticket.save();

        // Emit socket update so UI refreshes
        const io = req.app.get('io');
        if (io) {
            io.emit('ticket_updated', {
                _id: ticket._id,
                status: ticket.status,
                updatedAt: ticket.updatedAt || new Date(),
                companyId: ticket.companyId
            });
        }

        return res.json({ message: 'Ticket released from service provider and made Open.', ticket: ticket.toObject() });
    } catch (err) {
        console.error('Error releasing ticket by admin:', err);
        return res.status(500).json({ message: 'Failed to release ticket.' });
    }
});

// ========== ENHANCED WORKFLOW ENDPOINTS ==========

// ENGINEER: Start work on an assigned ticket (location-based)
router.post('/:ticketId/start-work', authMiddleware, validate('startWork'), async (req, res) => {
    try {
        const { latitude, longitude } = req.body;
        
        if (!latitude || !longitude) {
            return res.status(400).json({ message: 'Location coordinates are required to start work.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if user is assigned to this ticket
        const isAssigned = ticket.assignedPersonnel.some(p => 
            p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'accepted'
        );
        
        if (!isAssigned) {
            return res.status(403).json({ message: 'You are not assigned to this ticket.' });
        }

        // Check if ticket is in 'Assigned' status
        if (ticket.status !== 'Assigned') {
            return res.status(400).json({ message: 'Work can only be started on assigned tickets.' });
        }

        // TODO: Add location verification logic here
        // For now, we'll accept any location but log it
        console.log(`Engineer ${req.user.fullName} starting work at location: ${latitude}, ${longitude}`);

        // Update ticket status to 'In Progress'
        ticket.status = 'In Progress';
        
        // Add interaction log
        ticket.interactions.push({
            event: `Engineer ${req.user.fullName} started work on-site.`,
            actor: req.user.fullName,
            timestamp: new Date()
        });

        await ticket.save();

        // Emit socket event for real-time updates
        const io = req.app.get('io');
        if (io) {
            io.emit('ticket_updated', {
                _id: ticket._id,
                status: ticket.status,
                updatedAt: ticket.updatedAt || new Date(),
                companyId: ticket.companyId
            });
        }

        res.json({ 
            message: 'Work started successfully.', 
            ticket,
            location: { latitude, longitude }
        });

    } catch (err) {
        console.error('Error starting work:', err);
        res.status(500).json({ message: 'Server error starting work.' });
    }
});

// ENGINEER: Move an accepted ticket to current (mark as Assigned and make it the active ticket for engineer)
router.post('/:ticketId/move-to-current', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Check that user is assigned
        const assignment = ticket.assignedPersonnel && ticket.assignedPersonnel.find(p => p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'accepted');
        if (!assignment) return res.status(403).json({ message: 'You are not assigned to this ticket.' });

        // Set status to Assigned if not yet assigned
        if (ticket.status === 'Open') ticket.status = 'Assigned';

        // Mark as current engineer and add interaction
        ticket.currentEngineerId = req.user._id;
        ticket.interactions.push({ event: `Engineer ${req.user.fullName} moved ticket to current.`, actor: req.user.fullName });
        await ticket.save();

        // Create or ensure conversation exists for this ticket when it is moved to current
        try {
            const Conversation = require('../models/Conversation');
            let conversation = await Conversation.findOne({ ticketId: ticket._id });
            if (!conversation) {
                const adminUsers = await User.find({
                    $or: [
                        { role: 'Admin' },
                        { role: 'NetCovet Manager' },
                        { role: 'Company Admin', companyId: ticket.companyId }
                    ]
                }).select('_id');
                const adminIds = adminUsers.map(user => user._id);
                const allParticipants = [req.user._id, ...adminIds];
                conversation = new Conversation({ ticketId: ticket._id, participants: allParticipants, lastMessageAt: new Date() });
                await conversation.save();
                console.log(`Created ticket conversation room for ticket ${ticket.ticketId} with ${allParticipants.length} participants (move-to-current)`);
            } else {
                if (!conversation.participants.includes(req.user._id)) {
                    conversation.participants.push(req.user._id);
                    await conversation.save();
                    console.log(`Added engineer ${req.user.fullName} to existing ticket conversation (move-to-current)`);
                }
            }
            // Append conversationId to response
            ticket.conversationId = conversation._id;
            // If conversation exists but is archived, unarchive it so the engineer can resume chat
            try {
                if (conversation && conversation.archived) {
                    await Conversation.findOneAndUpdate(
                        { ticketId: ticket._id },
                        { archived: false, archivedAt: null, archivedBy: null },
                        { new: true }
                    );
                    if (io) io.emit('conversation_unarchived', { ticketId: ticket._id, conversationId: conversation._id, companyId: ticket.companyId });
                }
            } catch (e) { console.warn('[MOVE_TO_CURRENT] Failed to unarchive conversation:', e?.message || e); }
        } catch (e) {
            console.warn('[MOVE_TO_CURRENT] Could not create or add conversation', e?.message || e);
        }

        const io = req.app.get('io');
        if (io) io.emit('ticket_updated', { _id: ticket._id, status: ticket.status });

        const ticketObj = ticket.toObject ? ticket.toObject() : ticket;
        // Add conversationId to response if we created it
        try {
            if (typeof ticket.conversationId !== 'undefined') ticketObj.conversationId = ticket.conversationId;
        } catch (e) {}
        res.json({ message: 'Ticket moved to current.', ticket: ticketObj });
    } catch (err) {
        console.error('Error moving ticket to current:', err);
        res.status(500).json({ message: 'Server Error' });
    }
});

// ENGINEER: Ensure a conversation exists for a ticket (client: call when starting location tracking)
router.post('/:ticketId/ensure-conversation', authMiddleware, async (req, res) => {
    try {
        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        // Only assigned engineers or admins can force-create the conversation
        const isAssigned = (ticket.assignedPersonnel || []).some(p => p.userId && p.userId.toString() === req.user._id.toString());
        if (!isAssigned && !['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) return res.status(403).json({ message: 'Not authorized to ensure conversation' });

        const Conversation = require('../models/Conversation');
        let conversation = await Conversation.findOne({ ticketId: ticket._id });
        if (!conversation) {
            const adminUsers = await User.find({ $or: [ { role: 'Admin' }, { role: 'NetCovet Manager' }, { role: 'Company Admin', companyId: ticket.companyId } ] }).select('_id');
            const adminIds = adminUsers.map(u => u._id);
            const allParticipants = [req.user._id, ...adminIds];
            conversation = new Conversation({ ticketId: ticket._id, participants: allParticipants, lastMessageAt: new Date() });
            await conversation.save();
            console.log(`[ENSURE_CONV] Created ticket conversation for ticket ${ticket.ticketId} by ${req.user._id}`);
        } else {
            if (!conversation.participants.some(p => p.toString() === req.user._id.toString())) {
                conversation.participants.push(req.user._id);
                await conversation.save();
                console.log(`[ENSURE_CONV] Added user ${req.user._id} to conversation for ticket ${ticket.ticketId}`);
            }
        }

        res.json({ message: 'Conversation ensured', conversationId: conversation._id });
    } catch (err) {
        console.error('Error ensuring conversation:', err);
        res.status(500).json({ message: 'Server Error' });
    }
});

// ENGINEER: Submit work completion for admin approval
router.post('/:ticketId/request-completion', authMiddleware, validate('requestCompletion'), async (req, res) => {
    try {
        const { completionNotes, completionImages } = req.body;

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if user is assigned to this ticket
        const isAssigned = ticket.assignedPersonnel.some(p => 
            p.userId.toString() === req.user._id.toString() && p.assignmentStatus === 'accepted'
        );
        
        if (!isAssigned) {
            return res.status(403).json({ message: 'You are not assigned to this ticket.' });
        }

        // Check if ticket is in 'In Progress' status
        if (ticket.status !== 'In Progress') {
            return res.status(400).json({ message: 'Completion can only be requested for tickets in progress.' });
        }

        // Update ticket status to 'Completed' (awaiting admin approval)
        ticket.status = 'Completed';
        
        // Store completion details
        if (!ticket.completionDetails) {
            ticket.completionDetails = {};
        }
        ticket.completionDetails.notes = completionNotes || '';
        ticket.completionDetails.images = completionImages || [];
        ticket.completionDetails.submittedBy = req.user._id;
        ticket.completionDetails.submittedAt = new Date();

        // Add interaction log
        ticket.interactions.push({
            event: `Engineer ${req.user.fullName} submitted work completion for approval.`,
            actor: req.user.fullName,
            timestamp: new Date()
        });

        await ticket.save();

        // Emit socket event for real-time updates
        const io = req.app.get('io');
        if (io) {
            io.emit('ticket_updated', {
                _id: ticket._id,
                status: ticket.status,
                updatedAt: ticket.updatedAt || new Date(),
                companyId: ticket.companyId
            });
            
            // Notify admins about completion request
            io.emit('completion_request', {
                ticketId: ticket._id,
                ticketNumber: ticket.ticketId,
                engineerName: req.user.fullName,
                companyId: ticket.companyId
            });
        }

        res.json({ 
            message: 'Work completion submitted for approval.', 
            ticket
        });

    } catch (err) {
        console.error('Error submitting completion:', err);
        res.status(500).json({ message: 'Server error submitting completion.' });
    }
});

// ADMIN: Approve or reject work completion
router.post('/:ticketId/review-completion', authMiddleware, validate('reviewCompletion'), async (req, res) => {
    try {
        const { action, reviewNotes } = req.body; // action: 'approve' or 'reject'
        
        if (!['approve', 'reject'].includes(action)) {
            return res.status(400).json({ message: 'Action must be "approve" or "reject".' });
        }

        // Check if user has admin privileges
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Only admins can review work completion.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if ticket is in 'Completed' status
        if (ticket.status !== 'Completed') {
            return res.status(400).json({ message: 'Only completed tickets can be reviewed.' });
        }

        if (action === 'approve') {
            // Move to 'Pending Payment' status
            ticket.status = 'Pending Payment';

            // RELEASE assigned engineers: remove accepted assignments so engineers are free to accept new tickets
            try {
                const releasedEngineers = [];
                if (Array.isArray(ticket.assignedPersonnel) && ticket.assignedPersonnel.length > 0) {
                    // Collect accepted engineer ids
                    ticket.assignedPersonnel = ticket.assignedPersonnel.filter(p => {
                        if (p.assignmentStatus === 'accepted') {
                            releasedEngineers.push(p.userId);
                            return false; // remove this accepted assignment
                        }
                        return true; // keep other (e.g., pending) assignments
                    });
                    // Recompute acceptedEngineersCount
                    ticket.acceptedEngineersCount = (ticket.assignedPersonnel || []).filter(p => p.assignmentStatus === 'accepted').length;
                }

                if (releasedEngineers.length > 0) {
                    ticket.interactions.push({
                        event: `Engineers released after admin approval (pending payment): ${releasedEngineers.map(id => id.toString()).join(', ')}`,
                        actor: req.user.fullName,
                        timestamp: new Date()
                    });
                }
            } catch (releaseErr) {
                console.error('Error releasing engineers on approval:', releaseErr);
            }
            
            // Store approval details
            if (!ticket.approvalDetails) {
                ticket.approvalDetails = {};
            }
            ticket.approvalDetails.approvedBy = req.user._id;
            ticket.approvalDetails.approvedAt = new Date();
            ticket.approvalDetails.reviewNotes = reviewNotes || '';

            ticket.interactions.push({
                event: `Work completion approved by ${req.user.fullName}. Status updated to Pending Payment.`,
                actor: req.user.fullName,
                timestamp: new Date()
            });

        } else if (action === 'reject') {
            // Send back to 'In Progress'
            ticket.status = 'In Progress';
            
            // Store rejection details
            if (!ticket.rejectionDetails) {
                ticket.rejectionDetails = {};
            }
            ticket.rejectionDetails.rejectedBy = req.user._id;
            ticket.rejectionDetails.rejectedAt = new Date();
            ticket.rejectionDetails.rejectionReason = reviewNotes || 'Work needs revision';

            ticket.interactions.push({
                event: `Work completion rejected by ${req.user.fullName}. Status reverted to In Progress.`,
                actor: req.user.fullName,
                timestamp: new Date()
            });
        }

        await ticket.save();

        // Emit socket event for real-time updates
        const io = req.app.get('io');
        if (io) {
            io.emit('ticket_updated', {
                _id: ticket._id,
                status: ticket.status,
                updatedAt: ticket.updatedAt || new Date(),
                companyId: ticket.companyId
            });

            // Notify engineer about review result
            io.emit('completion_reviewed', {
                ticketId: ticket._id,
                ticketNumber: ticket.ticketId,
                action: action,
                reviewerName: req.user.fullName,
                notes: reviewNotes
            });
        }

        const message = action === 'approve' ? 
            'Work completion approved. Ticket moved to Pending Payment.' : 
            'Work completion rejected. Ticket reverted to In Progress.';

        res.json({ 
            message,
            ticket
        });

    } catch (err) {
        console.error('Error reviewing completion:', err);
        res.status(500).json({ message: 'Server error reviewing completion.' });
    }
});

// ADMIN: Process payment and close ticket
router.post('/:ticketId/process-payment', authMiddleware, validate('processPayment'), async (req, res) => {
    try {
        const { paymentMethod, paymentReference, paymentAmount } = req.body;

        // Check if user has admin privileges
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Only admins can process payments.' });
        }

        const ticket = await Ticket.findById(req.params.ticketId);
        if (!ticket) {
            return res.status(404).json({ message: 'Ticket not found.' });
        }

        // Check if ticket is in 'Pending Payment' status
        if (ticket.status !== 'Pending Payment') {
            return res.status(400).json({ message: 'Payment can only be processed for tickets pending payment.' });
        }

        // Update ticket to 'Closed' status
        ticket.status = 'Closed';
        ticket.paymentStatus = 'Paid';
        ticket.paidAt = new Date();

        // Store payment details
        if (!ticket.paymentDetails) {
            ticket.paymentDetails = {};
        }
        ticket.paymentDetails.processedBy = req.user._id;
        ticket.paymentDetails.processedAt = new Date();
        ticket.paymentDetails.method = paymentMethod || 'Manual';
        ticket.paymentDetails.reference = paymentReference || '';
        ticket.paymentDetails.amount = paymentAmount || ticket.amount;

        ticket.interactions.push({
            event: `Payment processed by ${req.user.fullName}. Ticket closed successfully.`,
            actor: req.user.fullName,
            timestamp: new Date()
        });

        await ticket.save();

        // Emit socket event for real-time updates
        const io = req.app.get('io');
        if (io) {
            io.emit('ticket_updated', {
                _id: ticket._id,
                status: ticket.status,
                updatedAt: ticket.updatedAt || new Date(),
                companyId: ticket.companyId
            });

            // Archive the conversation for this ticket (soft-archive)
            try {
                const Conversation = require('../models/Conversation');
                await Conversation.findOneAndUpdate(
                    { ticketId: ticket._id },
                    { archived: true, archivedAt: new Date(), archivedBy: req.user._id },
                    { new: true }
                );
            } catch (archErr) {
                console.error('Failed to archive conversation on ticket close:', archErr);
            }

            // Notify relevant parties about payment and closure
            io.emit('ticket_closed', {
                ticketId: ticket._id,
                ticketNumber: ticket.ticketId,
                paymentAmount: ticket.paymentDetails.amount,
                companyId: ticket.companyId
            });
        }

        res.json({ 
            message: 'Payment processed successfully. Ticket closed.',
            ticket
        });

    } catch (err) {
        console.error('Error processing payment:', err);
        res.status(500).json({ message: 'Server error processing payment.' });
    }
});

module.exports = router;

// ADMIN DEBUG: Return raw ticket document (auth-protected)
router.get('/debug/ticket-raw/:ticketId', authMiddleware, async (req, res) => {
    try {
        if (!['Admin', 'NetCovet Manager', 'Company Admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Not authorized' });
        }

        const ticket = await Ticket.findById(req.params.ticketId).lean();
        if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });

        console.log('[DEBUG] ticket-raw requested', { ticketId: ticket._id?.toString(), requester: req.user?._id?.toString() });
        return res.json({ ticket });
    } catch (err) {
        console.error('Error in debug ticket-raw:', err);
        return res.status(500).json({ message: 'Server error' });
    }
});


