const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { authMiddleware } = require('../middleware/authMiddleware');

// GET all users with all roles
router.get('/all-roles', authMiddleware, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to view users.' });
    }
}, async (req, res) => {
    try {
        const users = await User.find({})
            .select('-password')
            .populate('companyId', 'name companyId')
            .lean();
        res.json(users);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({ message: 'Server error fetching users' });
    }
});

// PUT update user role
router.put('/:userId/role', authMiddleware, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to update user role.' });
    }
}, async (req, res) => {
    try {
        const { userId } = req.params;
        const { role } = req.body;

        if (!role) {
            return res.status(400).json({ message: 'Role is required.' });
        }

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ message: 'User not found.' });
        }

        user.role = role;
        await user.save();

        res.json({ message: 'User role updated successfully.', user: { _id: user._id, role: user.role } });
    } catch (error) {
        console.error('Error updating user role:', error);
        res.status(500).json({ message: 'Server error while updating user role.' });
    }
});

// PUT update user status
router.put('/:userId/status', authMiddleware, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to update user status.' });
    }
}, async (req, res) => {
    try {
        const { userId } = req.params;
        const { status } = req.body;

        if (!status) {
            return res.status(400).json({ message: 'Status is required.' });
        }

        const validStatuses = ['approved', 'pending', 'suspended', 'banned', 'rejected'];
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ message: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
        }

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ message: 'User not found.' });
        }

        user.status = status;
        await user.save();

        res.json({ message: 'User status updated successfully.', user: { _id: user._id, status: user.status } });
    } catch (error) {
        console.error('Error updating user status:', error);
        res.status(500).json({ message: 'Server error while updating user status.' });
    }
});

// PUT update user expertise (admin only)
router.put('/:userId/expertise', authMiddleware, async (req, res, next) => {
    if (req.user.role === 'Admin' || req.user.role === 'NetCovet Manager') {
        next();
    } else {
        res.status(403).json({ message: 'Not authorized to update user expertise.' });
    }
}, async (req, res) => {
    try {
        const { userId } = req.params;
        let { expertise } = req.body;

        if (!expertise) {
            return res.status(400).json({ message: 'Expertise is required.' });
        }

        // Accept array or comma-separated string
        if (typeof expertise === 'string') {
            expertise = expertise.split(',').map(s => s.trim()).filter(Boolean);
        }

        if (!Array.isArray(expertise)) {
            return res.status(400).json({ message: 'Expertise must be an array of strings.' });
        }

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ message: 'User not found.' });
        }

        user.expertise = expertise;
        await user.save();

        res.json({ message: 'User expertise updated successfully.', expertise: user.expertise });
    } catch (error) {
        console.error('Error updating user expertise:', error);
        res.status(500).json({ message: 'Server error while updating user expertise.' });
    }
});

module.exports = router;
