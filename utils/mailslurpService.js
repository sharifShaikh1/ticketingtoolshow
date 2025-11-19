const { MailSlurp } = require('mailslurp-client');
const User = require('../models/User');
const axios = require('axios');

const apiKey = process.env.MAILSLURP_API_KEY;
const inboxId = process.env.MAILSLURP_INBOX_ID;
// Prefer an explicit BACKEND_URL in env. In development fall back to localhost so
// emails forwarded to the ticket simulation endpoint hit the local server instead
// of an external production host which can return HTML and confuse JSON handling.
const backendUrl = process.env.BACKEND_URL || (process.env.NODE_ENV !== 'production' ? 'http://localhost:8021' : 'https://app.netcovet.com');

const mailslurp = new MailSlurp({ apiKey });

const processEmail = async (email) => {
  try {
    const from = (email.from || '').toLowerCase().trim();
    const subject = (email.subject || '').trim();
    const body = email.body || '';

    // ✅ Strict sender check
    const authorizedSender = 'hela3534@gmail.com';

    // ✅ Optional: Only process specific subject
    const expectedSubject = 'Create Ticket';

    if (from === authorizedSender && subject === expectedSubject) {
      console.log(`✅ Authorized email from ${from} with subject '${subject}' received.`);

      // Find user to confirm role (optional, since you're already validating sender)
      const user = await User.findOne({ email: from });
      if (!user || !['Admin', 'Company Admin'].includes(user.role)) {
        console.log(`⚠️ User not authorized by role: ${user?.role || 'not found'}`);
        return;
      }

      // Forward email content to ticket simulation endpoint
      await axios.post(`${backendUrl}/api/tickets/simulate-email-ticket`, {
        senderEmail: from,
        subject: subject,
        body: body
      });

      console.log(`🎫 Ticket forwarded successfully for ${from}.`);
    } else {
      console.log(`❌ Email ignored - not from authorized sender or wrong subject. From: ${from}, Subject: ${subject}`);
    }

  } catch (error) {
    console.error('🚨 Error processing email:', error.message);
  }
};

const startEmailListener = async () => {
  try {
    console.log('⏳ Waiting for next email...');
    const email = await mailslurp.waitForLatestEmail(inboxId, 300000, true); // 5 mins
    await processEmail(email);
    startEmailListener(); // wait again after processing
  } catch (error) {
    console.error('❌ Error in listener:', error && error.message ? error.message : error);
    // If MailSlurp is misconfigured or returns non-JSON (HTML from a redirect or error page)
    // we shouldn't retry after a huge delay. Retry after 60 seconds by default.
    const retryMs = parseInt(process.env.MAILSLURP_RETRY_MS || '60000', 10);
    console.log(`[MAILSLURP] Retry listening in ${retryMs} ms`);
    setTimeout(startEmailListener, isNaN(retryMs) ? 60000 : retryMs);
  }
};

module.exports = { startEmailListener };
