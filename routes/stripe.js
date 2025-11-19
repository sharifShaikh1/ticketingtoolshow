const express = require('express');
const router = express.Router();
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { authMiddleware,adminMiddleware } = require('../middleware/authMiddleware');
const User = require('../models/User');

// Route to create or update a Stripe Connected Account for an engineer
router.post('/onboard-user', authMiddleware, async (req, res) => {
    // source helps determine the return URL (e.g., 'admin' or 'mobile')
    const { userId, source } = req.body;

    try {
        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        let accountId = user.stripeAccountId;

        // If the user doesn't have a Stripe Account ID, create one.
        if (!accountId) {
            const account = await stripe.accounts.create({
                type: 'express',
                email: user.email,
                capabilities: {
                    card_payments: { requested: true },
                    transfers: { requested: true },
                },
                business_type: 'individual',
                company: {
                    name: user.fullName,
                },
            });
            accountId = account.id;
            user.stripeAccountId = accountId;
            await user.save();
        }

        // Determine the return and refresh URLs based on the source
        const baseUrl = process.env.BASE_URL || 'https://app.netcovet.com'||'http://localhost:8021';
        const returnUrl = source === 'mobile'
            ? `${baseUrl}/api/stripe/onboarding-success`
            : `${process.env.ADMIN_PANEL_URL}/admin/engineers/approved`;

        // Create an account link for the existing or new account.
        const accountLink = await stripe.accountLinks.create({
            account: accountId,
            refresh_url: returnUrl, // Use the same URL for refresh
            return_url: returnUrl,
            type: 'account_onboarding',
        });

        res.status(200).json({ url: accountLink.url });
    } catch (error) {
        console.error('Error creating Stripe account link:', error);
        res.status(500).json({ error: error.message });
    }
});

// NEW: Add a success page for mobile onboarding
router.get('/onboarding-success', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Setup Complete</title>
            <style>
                body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #f0f2f5; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; text-align: center; padding: 20px; }
                .container { background: white; padding: 40px; border-radius: 12px; box-shadow: 0 6px 20px rgba(0,0,0,0.1); }
                h1 { color: #28a745; font-size: 28px; margin-bottom: 16px; }
                p { color: #495057; font-size: 18px; }
            </style>
        </head>
        <body>
            <div class="container">
                <h1>Onboarding Complete!</h1>
                <p>Your payout account has been set up successfully. You can now close this window and return to the app.</p>
            </div>
        </body>
        </html>
    `);
});

// Route to create a login link for an existing connected account
router.post('/create-login-link', authMiddleware, async (req, res) => {
    const { userId } = req.body;

    try {
        const user = await User.findById(userId);
        if (!user || !user.stripeAccountId) {
            return res.status(404).json({ error: 'Stripe account not found for this user.' });
        }

        const loginLink = await stripe.accounts.createLoginLink(user.stripeAccountId);

        res.status(200).json({ url: loginLink.url });
    } catch (error) {
        console.error('Error creating Stripe login link:', error);
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;

// ADMIN: Route to delete a Stripe Connected Account
router.delete('/delete-account', authMiddleware, adminMiddleware, async (req, res) => {
    const { userId } = req.body; // Expect userId to find the account

    try {
        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ error: 'User not found.' });
        }

        const accountId = user.stripeAccountId;
        if (!accountId) {
            return res.status(400).json({ message: 'User does not have a Stripe account linked.' });
        }

        // Delete the account from Stripe
        await stripe.accounts.del(accountId);

        // Clear the stripeAccountId from your database
        user.stripeAccountId = undefined;
        await user.save();

        res.status(200).json({ message: 'Stripe Connected Account deleted successfully.' });
    } catch (error) {
        console.error('Error deleting Stripe account:', error);
        res.status(500).json({ error: error.message });
    }
});
