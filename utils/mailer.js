// backend/utils/mailer.js

const nodemailer = require('nodemailer');

const createTransporter = () => {
  // If explicit SMTP settings are provided, prefer them. This allows using
  // Mailtrap, SendGrid (SMTP), SES SMTP, or other providers without changing code.
  const smtpHost = process.env.SMTP_HOST;
  const smtpPort = process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : undefined;
  const smtpSecure = typeof process.env.SMTP_SECURE !== 'undefined' ? String(process.env.SMTP_SECURE).toLowerCase() === 'true' : undefined;
  const smtpUser = process.env.SMTP_USER || process.env.EMAIL_USER;
  const smtpPass = process.env.SMTP_PASS || process.env.EMAIL_PASS;

  if (smtpHost) {
    const transportConfig = {
      host: smtpHost,
      port: smtpPort || 587,
      secure: typeof smtpSecure === 'boolean' ? smtpSecure : false,
      auth: smtpUser && smtpPass ? { user: smtpUser, pass: smtpPass } : undefined,
    };
    console.log('[MAILER] Using SMTP transport:', { host: transportConfig.host, port: transportConfig.port, secure: transportConfig.secure });
    return nodemailer.createTransport(transportConfig);
  }

  // Fallback: use Gmail service with EMAIL_USER / EMAIL_PASS (App Password required)
  console.log('[MAILER] No SMTP_HOST configured, falling back to Gmail service. Ensure EMAIL_USER and EMAIL_PASS (App Password) are set.');
  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS, // This MUST be a Google App Password if using Gmail
    },
  });
};
const sendRegistrationEmail = async (to, name) => {
  try {
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
      },
    });

    const mailOptions = {
      from: `"Field Engineer System" <${process.env.EMAIL_USER}>`,
      to: to,
      subject: 'Registration Successful - Welcome!',
      html: `
        <h2>Hi ${name},</h2>
        <p>Thank you for registering. Your application has been received and is awaiting admin approval.</p>
        <p>For support, contact us at <b>sharif3534@gmail.com</b> or call <b>8104607493</b>.</p>
        <p>Best Regards,<br>The Admin Team</p>
      `,
    };

    await transporter.sendMail(mailOptions);
    console.log('Registration email sent successfully to:', to);
  } catch (error) {
    console.error('Error sending registration email:', error);
  }
};

// ✅ ADD THIS NEW FUNCTION
const sendApprovalEmail = async (to, name, employeeId, temporaryPassword) => {
  const transporter = createTransporter();
  // This is a simple, static link. Replace YOUR_COMPUTER_IP with your actual IP.
  const setupUrl = `http://192.168.1.241:8021/setup-password`;

  const mailOptions = {
    from: `"Field Engineer System" <${process.env.EMAIL_USER}>`,
    to,
    subject: 'Welcome! Your Account is Approved & Ready for Setup',
    html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: auto; border: 1px solid #ddd; padding: 20px;">
          <h2 style="color: #4F46E5;">Welcome to the Team, ${name}!</h2>
          <p>Your application to join the Field Engineer network has been <b>approved</b>.</p>
          <hr>
          <h3>1. Log In to the App</h3>
          <p>You can log into the mobile app immediately using your email and the temporary password below:</p>
          <p style="font-size: 20px; text-align: center; background-color: #f1f1f1; padding: 10px; border-radius: 5px; letter-spacing: 2px;"><b>${temporaryPassword}</b></p>
          
          <h3>2. Set Your Permanent Password</h3>
          <p>For your account security, please click the link below to open a web page where you can create your own permanent password.</p>
          <p style="text-align: center; margin: 20px 0;">
            <a href="${setupUrl}" style="background-color: #28a745; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-size: 16px;">Set Your Permanent Password</a>
          </p>
        </div>`
  };
  await transporter.sendMail(mailOptions);
  console.log('Approval email sent for:', to);
};


const sendPasswordResetEmail = async (to, token) => {
  console.log(`Attempting to send password reset email to: ${to}`);

  // Build reset URL outside try so we can log it on fallback
  const resetUrl = `http://192.168.1.241:8021/api/auth/reset-password-page/${token}` || `https://app.netcovet.com/api/auth/reset-password-page/${token}`;
  console.log(`Reset URL generated: ${resetUrl}`);

  try {
    const transporter = createTransporter();
    console.log('Nodemailer transporter created.');

    const mailOptions = {
      from: `"Field Engineer System" <${process.env.EMAIL_USER}>`,
      to: to,
      subject: 'Password Reset Request',
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
          <h3>Password Reset Request</h3>
          <p>You are receiving this email because you (or someone else) have requested to reset the password for your account.</p>
          <p>Please click on the link below, or paste it into your browser to complete the process. This link is valid for 15 minutes.</p>
          <p style="margin: 20px 0;">
            <a href="${resetUrl}" style="background-color: #4F46E5; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Reset Your Password</a>
          </p>
          <p>If you did not request this, please ignore this email and your password will remain unchanged.</p>
          <br>
          <p>The Admin Team</p>
        </div>
      `,
    };

    console.log('Mail options prepared. Sending email...');
    await transporter.sendMail(mailOptions);
    console.log('Password reset email sent successfully to:', to);
  } catch (error) {
    console.error('Error sending password reset email:', error);

    // Development-friendly fallback: when SMTP auth fails locally (EAUTH),
    // don't block the password-reset flow. Log the reset URL so a developer
    // or admin can copy it for testing. In production, re-throw so caller
    // receives the error.
    if (error && error.code === 'EAUTH' && process.env.NODE_ENV !== 'production') {
      console.warn('SMTP auth failed (EAUTH). Falling back to developer logging of reset URL.');
      console.warn(`DEV RESET URL for ${to}: ${resetUrl}`);
      // Do not throw — allow flow to continue in non-production for testing.
      return;
    }

    // Re-throw the error to be handled by route-level code in production.
    throw error;
  }
};

const sendTicketNotificationEmail = async (to, subject, bodyHtml) => {
  try {
    const transporter = createTransporter();
    const mailOptions = {
      from: `"Field Engineer System" <${process.env.EMAIL_USER}>`,
      to,
      subject,
      html: bodyHtml,
    };
    await transporter.sendMail(mailOptions);
    console.log(`Ticket notification email sent to ${to} with subject: ${subject}`);
  } catch (error) {
    console.error(`Error sending ticket notification email to ${to}:`, error);
  }
};

// ✅ EXPORT ALL FUNCTIONS
module.exports = {
  sendRegistrationEmail,
  sendApprovalEmail,
  sendPasswordResetEmail,
  sendTicketNotificationEmail,
};