const express = require('express');
const router = express.Router();
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { authMiddleware } = require('../middleware/authMiddleware');
const Ticket = require('../models/Ticket');
const User = require('../models/User');

router.post('/create-payment-intent', authMiddleware, async (req, res) => {
    const { ticketId } = req.body;

    try {
        const ticket = await Ticket.findById(ticketId).populate('assignedPersonnel.userId');
        if (!ticket) {
            return res.status(404).json({ error: 'Ticket not found' });
        }

        const engineer = ticket.assignedPersonnel.find(p => p.role === 'Engineer' && p.assignmentStatus === 'accepted');
        if (!engineer || !engineer.userId || !engineer.userId.stripeAccountId) {
            return res.status(400).json({ error: 'Accepted engineer with a Stripe account not found for this ticket.' });
        }

        const paymentIntent = await stripe.paymentIntents.create({
            amount: ticket.amount * 100,
            currency: 'inr',
            automatic_payment_methods: { enabled: true },
            transfer_data: {
                destination: engineer.userId.stripeAccountId,
            },
        });

        ticket.paymentIntentId = paymentIntent.id;
        await ticket.save();

        res.status(200).json({ clientSecret: paymentIntent.client_secret });
    } catch (error) {
        console.error('Error creating payment intent:', error);
        res.status(500).json({ error: error.message });
    }
});

// Stripe webhook handler
router.post('/webhook', express.raw({type: 'application/json'}), async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    let event;

    try {
        event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch (err) {
        console.error(`Webhook signature verification failed.`, err.message);
        return res.sendStatus(400);
    }

    // Handle the event
    switch (event.type) {
        case 'payment_intent.succeeded':
            const paymentIntentSucceeded = event.data.object;
            console.log(`PaymentIntent for ${paymentIntentSucceeded.amount} was successful!`);
            const ticketSucceeded = await Ticket.findOne({ paymentIntentId: paymentIntentSucceeded.id });
            if (ticketSucceeded) {
                console.log(`Found ticket ${ticketSucceeded.ticketId} to update payment status.`);
                ticketSucceeded.paymentStatus = 'Paid';
                ticketSucceeded.paidAt = new Date();
                await ticketSucceeded.save();
                console.log(`Ticket ${ticketSucceeded.ticketId} payment status updated to Paid.`);
            }
            break;
        case 'payment_intent.payment_failed':
            const paymentIntentFailed = event.data.object;
            const ticketFailed = await Ticket.findOne({ paymentIntentId: paymentIntentFailed.id });
            if (ticketFailed) {
                ticketFailed.paymentStatus = 'Failed';
                await ticketFailed.save();
            }
            break;
        default:
            console.log(`Unhandled event type ${event.type}`);
    }

    res.sendStatus(200);
});



module.exports = router;