const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const Ticket = require('../models/Ticket');
const User = require('../models/User');

// @desc    Get dashboard stats
// @route   GET /api/dashboard/stats
// @access  Private
router.get('/stats', authMiddleware, async (req, res) => {
    try {
        // Ticket stats by status
        const openTickets = await Ticket.countDocuments({ status: 'Open' });
        const inProgressTickets = await Ticket.countDocuments({ status: 'In Progress' });
        const onHoldTickets = await Ticket.countDocuments({ status: 'On-Hold' });
        const closedTickets = await Ticket.countDocuments({ status: 'Closed' });

        // Engineer stats
        const pendingEngineers = await User.countDocuments({ role: 'Engineer', status: 'pending' });
        const approvedEngineers = await User.countDocuments({ role: 'Engineer', status: 'approved' });

        // Average resolution time calculation
        const closedTicketsWithTime = await Ticket.find({ status: 'Closed', closedAt: { $ne: null } });

        let totalResolutionTime = 0;
        closedTicketsWithTime.forEach(ticket => {
            totalResolutionTime += ticket.closedAt.getTime() - ticket.createdAt.getTime();
        });

        const avgResolutionTime = closedTicketsWithTime.length > 0 ? totalResolutionTime / closedTicketsWithTime.length : 0;
        const avgResolutionTimeInHours = avgResolutionTime / (1000 * 60 * 60);

        // Financial stats
        const completedTickets = await Ticket.find({ status: 'Closed', amount: { $exists: true } });
        
        let totalRevenue = 0;
        let pendingPayments = 0;

        completedTickets.forEach(ticket => {
            if (ticket.paymentStatus === 'Paid' || ticket.paymentStatus === 'Completed') {
                totalRevenue += ticket.amount || 0;
            } else if (ticket.paymentStatus === 'Pending') {
                pendingPayments += ticket.amount || 0;
            }
        });

        res.json({
            openTickets,
            inProgressTickets,
            onHoldTickets,
            closedTickets: closedTicketsWithTime.length,
            pendingEngineers,
            approvedEngineers,
            avgResolutionTime: avgResolutionTimeInHours.toFixed(1),
            totalRevenue: Math.round(totalRevenue),
            pendingPayments: Math.round(pendingPayments),
        });
    } catch (error) {
        console.error('Error fetching dashboard stats:', error);
        res.status(500).json({ message: 'Server error fetching dashboard stats.' });
    }
});

module.exports = router;
