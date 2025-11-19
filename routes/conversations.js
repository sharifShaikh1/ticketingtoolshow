const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const Conversation = require('../models/Conversation');
const Ticket = require('../models/Ticket');
const User = require('../models/User');
const Message = require('../models/Message');
const pagination = require('../middleware/pagination');

// @desc    Get conversation by ticket ID
// @route   GET /api/conversations/ticket/:ticketId
// @access  Private
router.get('/ticket/:ticketId', authMiddleware, async (req, res) => {
    try {
        const { ticketId } = req.params;
        const conversation = await Conversation.findOne({ ticketId });

        if (!conversation) {
            return res.status(404).json({ message: 'Conversation not found for this ticket.' });
        }

        res.json(conversation);
    } catch (error) {
        console.error('Error fetching conversation by ticket ID:', error);
        res.status(500).json({ message: 'Server error fetching conversation.' });
    }
});

// @desc    Get direct conversation with NetCovet Manager
// @route   GET /api/conversations/direct
// @access  Private
router.get('/direct', authMiddleware, async (req, res) => {
    try {
        const serviceProviderId = req.user.id;
        const netCovetManager = await User.findOne({ role: 'NetCovet Manager' });

        if (!netCovetManager) {
            return res.status(404).json({ message: 'NetCovet Manager not found.' });
        }

        let conversation = await Conversation.findOne({
            participants: { $all: [serviceProviderId, netCovetManager._id] },
            ticketId: null
        }).populate('participants', 'fullName role');

        if (!conversation) {
            conversation = new Conversation({
                participants: [serviceProviderId, netCovetManager._id]
            });
            await conversation.save();
            conversation = await Conversation.findById(conversation._id).populate('participants', 'fullName role');
        }

        res.json(conversation);
    } catch (error) {
        console.error('Error fetching direct conversation:', error);
        res.status(500).json({ message: 'Server error fetching direct conversation.' });
    }
});

// @desc    Get participants for a given ticket conversation
// @route   GET /api/conversations/participants/:ticketId
// @access  Private
router.get('/participants/:ticketId', authMiddleware, async (req, res) => {
  try {
    const { ticketId } = req.params;
    const userId = req.user.id; // Authenticated user's ID

    // Find the conversation associated with the ticketId
    const conversation = await Conversation.findOne({ ticketId })
      .populate({
        path: 'participants',
        select: 'fullName role' // Select only name and role
      });

    if (!conversation) {
      return res.status(404).json({ message: 'Conversation not found for this ticket.' });
    }

    // Optional: Add authorization check to ensure the requesting user is part of the conversation
    const isParticipant = conversation.participants.some(p => p._id.toString() === userId);
    if (!isParticipant) {
      // Further check if user is authorized via ticket (e.g., assigned engineer, admin)
      const ticket = await Ticket.findById(ticketId);
      let isAuthorized = false;
      if (ticket) {
        const ticketCompanyId = ticket.companyId ? ticket.companyId.toString() : null;
        const userCompanyId = req.user.companyId ? req.user.companyId.toString() : null;

        if (['Admin', 'NetCovet Manager'].includes(req.user.role)) {
          isAuthorized = true;
        } else if (req.user.role === 'Service Provider') {
            const engineers = await User.find({ onboardedBy: userId }).select('_id');
            const engineerIds = engineers.map(e => e._id);
            if (ticket.assignedPersonnel.some(p => engineerIds.includes(p.userId))) {
                isAuthorized = true;
            }
        } else if (req.user.role === 'Engineer' && ticket.assignedPersonnel.some(p => p.userId.toString() === userId && p.assignmentStatus === 'accepted')) {
          isAuthorized = true;
        } else if (req.user.role === 'Company Admin' && ticketCompanyId && userCompanyId === ticketCompanyId) {
          isAuthorized = true;
        }
      }

      if (!isAuthorized) {
        return res.status(403).json({ message: 'Not authorized to view participants for this conversation.' });
      }
    }

    res.json({ participants: conversation.participants });

  } catch (error) {
    console.error('Error fetching conversation participants:', error);
    res.status(500).json({ message: 'Server error fetching participants.' });
  }
});

module.exports = router;

// NEW: Get all conversations for the current user (include ticket status)
router.get('/', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const conversations = await Conversation.find({ participants: userId })
      .sort({ lastMessageAt: -1 })
      .populate('participants', 'fullName role')
      .populate({ path: 'ticketId', select: 'ticketId status' })
      .lean();

    // Return conversations with ticket info if available
    const out = conversations.map(c => ({
      _id: c._id,
      ticket: c.ticketId ? { _id: c.ticketId._id, ticketId: c.ticketId.ticketId, status: c.ticketId.status } : null,
      participants: c.participants,
      lastMessageAt: c.lastMessageAt
    }));

    res.json(out);
  } catch (err) {
    console.error('Error fetching user conversations:', err);
    res.status(500).json({ message: 'Could not fetch conversations.' });
  }
});

// @desc    Get messages for a ticket conversation (admin can view archived)
// @route   GET /api/conversations/ticket/:ticketId/messages
// @access  Private
router.get('/ticket/:ticketId/messages', authMiddleware, async (req, res) => {
  try {
    const { ticketId } = req.params;
    const conversation = await Conversation.findOne({ ticketId });

    if (!conversation) return res.status(404).json({ message: 'Conversation not found for this ticket.' });

    // If archived, only allow Admin or NetCovet Manager to fetch messages
    if (conversation.archived && !['Admin', 'NetCovet Manager'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Conversation archived. Contact an admin to view history.' });
    }

    // If not archived, ensure requester is participant or otherwise authorized via ticket
    const userId = req.user.id;
    const isParticipant = conversation.participants.some(p => p.toString() === userId);
    if (!isParticipant) {
      const ticket = await Ticket.findById(ticketId);
      let isAuthorized = false;
      if (ticket) {
        const ticketCompanyId = ticket.companyId ? ticket.companyId.toString() : null;
        const userCompanyId = req.user.companyId ? req.user.companyId.toString() : null;

        if (['Admin', 'NetCovet Manager'].includes(req.user.role)) {
          isAuthorized = true;
        } else if (req.user.role === 'Service Provider') {
          const engineers = await User.find({ onboardedBy: userId }).select('_id');
          const engineerIds = engineers.map(e => e._id.toString());
          if (ticket.assignedPersonnel.some(p => engineerIds.includes(p.userId.toString()))) {
            isAuthorized = true;
          }
        } else if (req.user.role === 'Engineer' && ticket.assignedPersonnel.some(p => p.userId.toString() === userId && p.assignmentStatus === 'accepted')) {
          isAuthorized = true;
        } else if (req.user.role === 'Company Admin' && ticketCompanyId && userCompanyId === ticketCompanyId) {
          isAuthorized = true;
        }
      }

      if (!isAuthorized) {
        return res.status(403).json({ message: 'Not authorized to view this conversation.' });
      }
    }

    const messages = await Message.find({ conversationId: conversation._id })
      .sort({ timestamp: 1 })
      .populate('senderId', '_id fullName role')
      .populate({ path: 'replyTo._id', model: 'Message', populate: { path: 'senderId', select: '_id fullName role' } });

    res.json({ conversationId: conversation._id, messages });
  } catch (error) {
    console.error('Error fetching conversation messages:', error);
    res.status(500).json({ message: 'Server error fetching messages.' });
  }
});
