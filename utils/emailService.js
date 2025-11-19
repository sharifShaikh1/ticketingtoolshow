const nodemailer = require('nodemailer');

// Create a transporter using Ethereal Email for testing
// In production, you would use your actual SMTP settings (e.g., Amazon SES)
const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST,
  port: process.env.EMAIL_PORT,
  secure: process.env.EMAIL_SECURE === 'true', // true for 465, false for other ports
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

const sendEmail = async (to, subject, htmlContent) => {
  try {
    const mailOptions = {
      from: process.env.EMAIL_FROM, // Sender address
      to: to, // List of recipients
      subject: subject, // Subject line
      html: htmlContent, // HTML body
    };

    let info = await transporter.sendMail(mailOptions);
    console.log('Email sent: %s', info.messageId);
    // Preview only if using an Ethereal account
    if (process.env.NODE_ENV === 'development' && process.env.EMAIL_HOST === 'smtp.ethereal.email') {
      console.log('Preview URL: %s', nodemailer.getTestMessageUrl(info));
    }
    return info;
  } catch (error) {
    console.error('Error sending email:', error);
    throw error;
  }
};

module.exports = { sendEmail };