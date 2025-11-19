const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const User = require('../models/User');
const { authMiddleware, adminMiddleware } = require('../middleware/authMiddleware');
const { sendPasswordResetEmail } = require('../utils/mailer');

/**
 * Admin-only endpoint to send password-reset email to a user.
 * POST /api/admin/passwords/users/:userId/send-reset
 */
router.post('/users/:userId/send-reset', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    // Generate a reset token and save hashed token + expiry
    const resetToken = crypto.randomBytes(20).toString('hex');
    user.passwordResetToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.passwordResetExpires = Date.now() + 15 * 60 * 1000; // 15 minutes

    await user.save();

    // Send reset email
    await sendPasswordResetEmail(user.email, resetToken);

    return res.json({ message: 'Password reset email sent.' });
  } catch (err) {
    console.error('Admin send-reset error:', err);
    return res.status(500).json({ message: 'Failed to send password reset email.' });
  }
});

module.exports = router;
