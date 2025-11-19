
const express = require('express');
const router = express.Router();
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { authMiddleware } = require('../middleware/authMiddleware');
const Ticket = require('../models/Ticket');
const User = require('../models/User'); // Import the User model

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_ID,
  key_secret: process.env.RAZORPAY_SECRET,
});

router.post('/create-order', authMiddleware, async (req, res) => {
  const { ticketId } = req.body;

  try {
    const ticket = await Ticket.findById(ticketId);
    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    const options = {
      amount: ticket.amount * 100, // amount in the smallest currency unit
      currency: 'INR',
      receipt: `receipt_ticket_${ticket.ticketId}`,
    };

    const order = await razorpay.orders.create(options);
    res.status(200).json(order);
  } catch (error) {
    console.error('Error creating Razorpay order:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/verify-payment', authMiddleware, async (req, res) => {
  const { order_id, razorpay_payment_id, razorpay_signature, ticketId } = req.body;

  const shasum = crypto.createHmac('sha256', process.env.RAZORPAY_SECRET);
  shasum.update(`${order_id}|${razorpay_payment_id}`);
  const digest = shasum.digest('hex');

  if (digest === razorpay_signature) {
    try {
      const ticket = await Ticket.findById(ticketId).populate('assignedPersonnel.userId');
      if (!ticket) {
        return res.status(404).json({ error: 'Ticket not found' });
      }

      const engineer = ticket.assignedPersonnel.find(p => p.role === 'Engineer')?.userId;
      if (!engineer) {
        return res.status(400).json({ error: 'No engineer assigned to this ticket' });
      }

      const upiId = ticket.paymentOverrideUpi || engineer.upiId;

      if (!engineer.razorpayContactId) {
        const contact = await razorpay.contacts.create({
          name: engineer.fullName,
          email: engineer.email,
          contact: engineer.phoneNumber,
        });
        engineer.razorpayContactId = contact.id;
      }

      if (!engineer.razorpayFundAccountId) {
        const fundAccount = await razorpay.fundAccounts.create({
          contact_id: engineer.razorpayContactId,
          account_type: 'vpa',
          vpa: {
            address: upiId,
          },
        });
        engineer.razorpayFundAccountId = fundAccount.id;
      }

      await razorpay.payments.transfer(razorpay_payment_id, {
        transfers: [
          {
            account: engineer.razorpayFundAccountId,
            amount: ticket.amount * 100, // amount in the smallest currency unit
            currency: 'INR',
          },
        ],
      });

      ticket.paymentStatus = 'Paid';
      ticket.paidAt = new Date();
      await ticket.save();
      await engineer.save();

      res.status(200).json({ message: 'Payment verified and transfer initiated successfully' });
    } catch (error) {
      console.error('Error verifying payment or transferring funds:', error);
      res.status(500).json({ error: error.message });
    }
  } else {
    res.status(400).json({ error: 'Invalid signature' });
  }
});

module.exports = router;
