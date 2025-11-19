const express = require('express');
const router = express.Router();
const { getFileStreamFromS3 } = require('../s3');
const { authMiddleware: protect } = require('../middleware/authMiddleware');
const Ticket = require('../models/Ticket');
const Message = require('../models/Message');
const Conversation = require('../models/Conversation');
const mongoose = require('mongoose');

// Middleware to check authorization for a file
const checkFileAuth = async (req, res, next) => {
    try {
        const { key } = req.params;
        const { conversationId } = req.query;
        const userId = req.user.id;

        if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
            return res.status(400).json({ message: 'A valid conversationId is required.' });
        }

        const conversation = await Conversation.findById(conversationId);
        if (!conversation) {
            return res.status(404).json({ message: 'Conversation not found.' });
        }

        let isAuthorized = conversation.participants.some(p => p.toString() === userId);

        if (!isAuthorized && conversation.ticketId) {
            const ticket = await Ticket.findById(conversation.ticketId);
            if (ticket) {
                const ticketCompanyId = ticket.companyId ? ticket.companyId.toString() : null;
                const userCompanyId = req.user.companyId ? req.user.companyId.toString() : null;

                if (['Admin', 'NetCovet Manager'].includes(req.user.role)) {
                    isAuthorized = true;
                } else if (req.user.role === 'Engineer' && ticket.assignedPersonnel.some(p => p.userId.toString() === userId && p.assignmentStatus === 'accepted')) {
                    isAuthorized = true;
                } else if (req.user.role === 'Company Admin' && ticketCompanyId && userCompanyId === ticketCompanyId) {
                    isAuthorized = true;
                }
            }
        }

        if (!isAuthorized) {
            return res.status(403).json({ message: 'Not authorized to access this file.' });
        }

        const message = await Message.findOne({
            $or: [{ fileKey: key }, { thumbnailKey: key }],
            conversationId: conversationId
        });

        if (!message) {
            return res.status(404).json({ message: 'File not found in this conversation.' });
        }

        req.message = message; // Attach message to request
        next(); // User is authorized
    } catch (error) {
        console.error('[files.js Auth Middleware] Error:', error);
        res.status(500).json({ message: 'Server error during file authorization.' });
    }
};

// @desc    Get a file from S3 by streaming through the server
// @route   GET /api/files/view/:key
// @access  Private
router.get('/view/:key', protect, checkFileAuth, async (req, res) => {
    try {
        const { key } = req.params;
        const { stream, contentType } = await getFileStreamFromS3(key);
        res.setHeader('Content-Type', contentType);
        stream.pipe(res);
    } catch (error) {
        console.error('[files.js] Error streaming file:', error);
        if (!res.headersSent) {
            res.status(500).json({ message: 'Server error while streaming file.' });
        }
    }
});

module.exports = router;
