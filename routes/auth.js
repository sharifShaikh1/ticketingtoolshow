const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cloudinary = require('cloudinary').v2;
const crypto = require('crypto');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const router = express.Router();
const { authMiddleware, enhancedLogout } = require('../middleware/authMiddleware');
const { validate, validationSchemas } = require('../middleware/sanitization');
const upload = require('../middleware/multer-config');
const { logSecurityEvent } = require('../middleware/securityMonitoring');
const { sendPasswordResetEmail, sendRegistrationEmail } = require('../utils/mailer');
const { validatePassword } = require('../utils/passwordValidator');

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Register Field Engineer
router.post('/register', async (req, res) => {
  try {
    const {
      fullName,
      phoneNumber,
      email,
      expertise,
      serviceAreas,
      aadhaarFile,
      governmentIdFile,
      addressProofFile,
      profilePicture
    } = req.body;

    // Basic validation
    if (!aadhaarFile || !governmentIdFile || !addressProofFile || !profilePicture) {
      return res.status(400).json({ message: 'All four documents are required.' });
    }

    // Upload files to Cloudinary
    const aadhaarUpload = await cloudinary.uploader.upload(aadhaarFile, { resource_type: 'auto', timeout: 60000 });
    const governmentIdUpload = await cloudinary.uploader.upload(governmentIdFile, { resource_type: 'auto', timeout: 60000 });
    const addressProofUpload = await cloudinary.uploader.upload(addressProofFile, { resource_type: 'auto', timeout: 60000 });
    const profilePictureUpload = await cloudinary.uploader.upload(profilePicture, { resource_type: 'auto', timeout: 60000 });

    const expertiseArray = expertise.split(',').map(item => item.trim()).filter(Boolean);
    const serviceAreasArray = serviceAreas.split(',').map(item => item.trim()).filter(Boolean);
    const generatedPassword = Math.random().toString(36).slice(-8);

    const user = new User({
      fullName,
      phoneNumber,
      email,
      documents: {
        aadhaar: aadhaarUpload.secure_url,
        governmentId: governmentIdUpload.secure_url,
        addressProof: addressProofUpload.secure_url,
        profilePicture: profilePictureUpload.secure_url,
      },
      expertise: expertiseArray,
      serviceAreas: serviceAreasArray,
      consent: true,
      password: generatedPassword,
    });

    await user.save();
    
    // sendRegistrationEmail(user.email, user.fullName); 

    res.status(201).json({
      message: 'Registration submitted, await admin approval.',
      employeeId: user.employeeId,
    });
  } catch (err) {
    console.error('Registration error:', err);
    if (err.code === 11000) {
      return res.status(400).json({ message: 'A user with this email already exists.' });
    }
    res.status(500).json({ message: err.message || 'Registration failed due to a server error.' });
  }
});

// Login route



router.get('/verify', authMiddleware, (req, res) => {
  res.json({ user: req.user });
});

// Logout route
router.post('/logout', (req, res) => {
  res.json({ message: 'Logged out successfully' });
});

// Forgot Password
router.post('/forgot-password', async (req, res) => {
  console.log('Forgot password request received for email:', req.body.email);
  try {
    const { email } = req.body;
    const user = await User.findOne({ email });

    if (!user) {
      console.log('Forgot password: User not found, but sending 200 for security.');
      return res.status(200).json({ message: 'If a user with that email exists, a password reset link has been sent.' });
    }
    console.log('User found. Generating reset token...');

    const resetToken = crypto.randomBytes(20).toString('hex');
    user.passwordResetToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.passwordResetExpires = Date.now() + 15 * 60 * 1000;

    await user.save();
    console.log('User saved with reset token. Proceeding to send email.');

    await sendPasswordResetEmail(user.email, resetToken);
    console.log('Password reset email function executed. Sending success response.');

    res.status(200).json({ message: 'If a user with that email exists, a password reset link has been sent.' });
  } catch (error) {
    console.error('Forgot Password Error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Reset Password with password validation
router.post('/reset-password/:token', async (req, res) => {
  try {
    console.log(`[AUTH] Reset-password POST received from IP: ${req.ip} for token: ${req.params.token}`);
    const { password } = req.body;
    console.log(`[AUTH] Reset-password payload password length: ${password ? password.length : 0}`);
    
    // Validate password strength
    const passwordValidation = validatePassword(password);
    if (!passwordValidation.isValid) {
      return res.status(400).json({ 
        message: 'Password does not meet security requirements',
        errors: passwordValidation.errors
      });
    }

    const hashedToken = crypto.createHash('sha256').update(req.params.token).digest('hex');
    console.log(`[AUTH] Computed hashed token: ${hashedToken}`);

    const user = await User.findOne({
      passwordResetToken: hashedToken,
      passwordResetExpires: { $gt: Date.now() },
    });

    console.log(`[AUTH] User lookup for reset token returned: ${user ? user.email : 'no user'}`);

    if (!user) {
      return res.status(400).json({ message: 'Password reset token is invalid or has expired.' });
    }

    user.password = password;
    user.isPasswordTemporary = false;
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;

    await user.save();

    res.status(200).json({ message: 'Password has been successfully updated.' });
  } catch (error) {
    console.error('Reset Password Error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Refresh Token with token rotation
router.post('/refresh-token', async (req, res) => {
  const refreshToken = req.cookies.refresh_token || req.body.refreshToken;
  // deviceId may be provided by mobile clients to bind refresh tokens to a device
  const deviceId = req.headers['x-device-id'] || req.body.deviceId;
  const { logSecurityEvent } = require('../middleware/securityMonitoring');

  if (!refreshToken) {
    return res.status(400).json({ message: 'Refresh Token is required.' });
  }

  try {
    const user = await User.findOne({
      refreshToken: refreshToken,
      refreshTokenExpires: { $gt: Date.now() },
    });

    if (!user) {
      // Log potential token reuse attack
      await logSecurityEvent({
        type: 'INVALID_REFRESH_TOKEN_USED',
        ip: req.ip,
        tokenPreview: refreshToken.substring(0, 20) + '...'
      });
      
      return res.status(401).json({ message: 'Invalid or expired refresh token.' });
    }

    // If the user's refresh token was bound to a device, require matching deviceId
    if (user.refreshTokenDeviceId) {
      if (!deviceId || String(deviceId) !== String(user.refreshTokenDeviceId)) {
        await logSecurityEvent({
          type: 'REFRESH_TOKEN_DEVICE_MISMATCH',
          ip: req.ip,
          user: user.email,
          expectedDeviceId: user.refreshTokenDeviceId,
          providedDeviceId: deviceId || null
        }).catch(() => {});
        return res.status(401).json({ message: 'Refresh token not valid for this device.' });
      }
    }

    // Generate new access token
    const newAccessToken = jwt.sign(
      { id: user._id, role: user.role, companyId: user.companyId },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    // Generate new refresh token (token rotation)
    const newRefreshToken = crypto.randomBytes(64).toString('hex');
    const newRefreshTokenExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  // Invalidate old refresh token and store new one; preserve device binding if provided
  const oldRefreshToken = user.refreshToken;
  user.refreshToken = newRefreshToken;
  user.refreshTokenExpires = newRefreshTokenExpires;
  if (deviceId) user.refreshTokenDeviceId = deviceId;
    
    // Track token rotation for security monitoring
    if (!user.refreshTokenHistory) {
      user.refreshTokenHistory = [];
    }
    
    // Keep last 5 tokens for audit purposes
    user.refreshTokenHistory.push({
      token: oldRefreshToken,
      invalidatedAt: new Date(),
      ip: req.ip,
      deviceId: deviceId || undefined
    });
    
    if (user.refreshTokenHistory.length > 5) {
      user.refreshTokenHistory.shift();
    }
    
    await user.save();

    console.log(`[AUTH] Token refreshed for user: ${user.email} from IP: ${req.ip}`);

    res.json({
      token: newAccessToken,
      refreshToken: newRefreshToken,
      message: 'Token refreshed successfully',
    });
  } catch (error) {
    console.error('Refresh Token Error:', error);
    res.status(500).json({ message: 'Server error during token refresh.' });
  }
});

// Reset Password Page
router.get('/reset-password-page/:token', (req, res) => {
  const { token } = req.params;
  // Generate a per-request nonce to allow this inline script under strict CSP
  const nonce = crypto.randomBytes(16).toString('base64');
  // Set a tight Content-Security-Policy that permits the inline script via nonce
  // and permits forms to be submitted back to the same origin only.
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; form-action 'self'`);
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Reset Your Password</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #f0f2f5; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
        .container { background: white; padding: 40px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.15); width: 100%; max-width: 400px; text-align: center; }
        h2 { color: #1c1e21; margin-bottom: 24px; }
        input { width: 100%; padding: 14px; margin-bottom: 16px; border-radius: 6px; border: 1px solid #dddfe2; box-sizing: border-box; font-size: 16px; }
        button { width: 100%; padding: 14px; border: none; border-radius: 6px; background-color: #1877f2; color: white; font-size: 18px; font-weight: bold; cursor: pointer; }
        button:hover { background-color: #166fe5; }
        .message { margin-top: 20px; font-size: 16px; font-weight: bold; }
      </style>
    </head>
    <body>
      <div class="container">
        <h2>Create Your New Password</h2>
        <form id="passwordForm">
          <input type="password" id="password" placeholder="Enter new password" required minlength="6">
          <input type="password" id="confirmPassword" placeholder="Confirm new password" required>
          <button type="submit" id="submitButton">Reset Password</button>
        </form>
        <div id="message" class="message"></div>
      </div>
  <script nonce="${nonce}">
        (function(){
          // Robust client-side handler with extra logging and DOMContentLoaded safety.
          function init() {
            try {
              console.log('[RESET PAGE] Initializing reset-password page script');
              const form = document.getElementById('passwordForm');
              const messageDiv = document.getElementById('message');
              const submitButton = document.getElementById('submitButton');

              if (!form) {
                console.error('[RESET PAGE] passwordForm element not found');
                return;
              }

              form.addEventListener('submit', async (e) => {
                e.preventDefault();
                submitButton.disabled = true;
                submitButton.textContent = 'Saving...';
                messageDiv.textContent = '';

                const password = document.getElementById('password').value;
                const confirmPassword = document.getElementById('confirmPassword').value;

                // Client-side validation
                if (!password || password.length < 6) {
                  messageDiv.textContent = 'Password must be at least 6 characters.';
                  messageDiv.style.color = 'red';
                  submitButton.disabled = false;
                  submitButton.textContent = 'Reset Password';
                  return;
                }

                if (password !== confirmPassword) {
                  messageDiv.textContent = 'Passwords do not match.';
                  messageDiv.style.color = 'red';
                  submitButton.disabled = false;
                  submitButton.textContent = 'Reset Password';
                  return;
                }

                try {
                  console.log('[RESET PAGE] Sending reset POST for token: ${token}');
                  // Use a relative same-origin endpoint so CSP form-action 'self' will allow it
                  const response = await fetch('/api/auth/reset-password/${token}', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password })
                  });

                  let data;
                  try { data = await response.json(); } catch (e) { data = {}; }

                  if (!response.ok) {
                    const errMsg = data.message || ('Server returned ' + response.status);
                    console.error('[RESET PAGE] Server error response:', response.status, data);
                    messageDiv.textContent = 'Error: ' + errMsg;
                    messageDiv.style.color = 'red';
                    submitButton.disabled = false;
                    submitButton.textContent = 'Reset Password';
                    return;
                  }

                  messageDiv.textContent = 'Success! Your password has been reset. You can now close this page and log in to the app with your new password.';
                  messageDiv.style.color = 'green';
                  form.style.display = 'none';
                } catch (err) {
                  console.error('[RESET PAGE] Fetch error:', err);
                  messageDiv.textContent = 'Error: ' + (err.message || 'Network error');
                  messageDiv.style.color = 'red';
                  submitButton.disabled = false;
                  submitButton.textContent = 'Reset Password';
                }
              });
            } catch (ex) {
              console.error('[RESET PAGE] Initialization error:', ex);
            }
          }

          if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', init);
          } else {
            init();
          }
        })();
      </script>
    </body>
    </html>
  `);
});

// Set Password Page
router.get('/set-password-page/:token', (req, res) => {
  const { token } = req.params;
  // Per-request nonce for CSP-safe inline script execution
  const nonce = crypto.randomBytes(16).toString('base64');
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; form-action 'self'`);
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Set Your Password</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #f0f2f5; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
        .container { background: white; padding: 40px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.15); width: 100%; max-width: 400px; text-align: center; }
        h2 { color: #1c1e21; margin-bottom: 24px; }
        input { width: 100%; padding: 14px; margin-bottom: 16px; border-radius: 6px; border: 1px solid #dddfe2; box-sizing: border-box; font-size: 16px; }
        button { width: 100%; padding: 14px; border: none; border-radius: 6px; background-color: #1877f2; color: white; font-size: 18px; font-weight: bold; cursor: pointer; }
        button:hover { background-color: #166fe5; }
        .message { margin-top: 20px; font-size: 16px; font-weight: bold; }
      </style>
    </head>
    <body>
      <div class="container">
        <h2>Create Your New Password</h2>
        <form id="passwordForm">
          <input type="password" id="password" placeholder="Enter new password" required minlength="6">
          <input type="password" id="confirmPassword" placeholder="Confirm new password" required>
          <button type="submit" id="submitButton">Set Password</button>
        </form>
        <div id="message" class="message"></div>
      </div>
  <script nonce="${nonce}">
        (function(){
          function init() {
            try {
              console.log('[SET PASSWORD PAGE] Initializing set-password page script');
              const form = document.getElementById('passwordForm');
              const messageDiv = document.getElementById('message');
              const submitButton = document.getElementById('submitButton');

              if (!form) return console.error('[SET PASSWORD PAGE] passwordForm not found');

              form.addEventListener('submit', async (e) => {
                e.preventDefault();
                submitButton.disabled = true;
                submitButton.textContent = 'Saving...';
                messageDiv.textContent = '';

                const password = document.getElementById('password').value;
                const confirmPassword = document.getElementById('confirmPassword').value;

                if (!password || password.length < 6) {
                  messageDiv.textContent = 'Password must be at least 6 characters.';
                  messageDiv.style.color = 'red';
                  submitButton.disabled = false;
                  submitButton.textContent = 'Set Password';
                  return;
                }

                if (password !== confirmPassword) {
                  messageDiv.textContent = 'Passwords do not match.';
                  messageDiv.style.color = 'red';
                  submitButton.disabled = false;
                  submitButton.textContent = 'Set Password';
                  return;
                }

                try {
                  console.log('[SET PASSWORD PAGE] Sending reset POST for token: ${token}');
                  // Use relative same-origin endpoint to avoid cross-origin form-action issues
                  const response = await fetch('/api/auth/reset-password/${token}', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password })
                  });

                  let data;
                  try { data = await response.json(); } catch (e) { data = {}; }

                  if (!response.ok) {
                    const errMsg = data.message || ('Server returned ' + response.status);
                    messageDiv.textContent = 'Error: ' + errMsg;
                    messageDiv.style.color = 'red';
                    submitButton.disabled = false;
                    submitButton.textContent = 'Set Password';
                    return;
                  }

                  messageDiv.textContent = 'Success! Your password has been set. You can now close this page.';
                  messageDiv.style.color = 'green';
                  form.style.display = 'none';
                } catch (err) {
                  console.error('[SET PASSWORD PAGE] Fetch error:', err);
                  messageDiv.textContent = 'Error: ' + (err.message || 'Network error');
                  messageDiv.style.color = 'red';
                  submitButton.disabled = false;
                  submitButton.textContent = 'Set Password';
                }
              });
            } catch (ex) { console.error('[SET PASSWORD PAGE] Init error', ex); }
          }
          if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', init);
          } else {
            init();
          }
        })();
      </script>
    </body>
    </html>
  `);
});

// Update Password from Web with password validation
router.post('/update-password-from-web', async (req, res) => {
  try {
    const { email, temporaryPassword, newPassword } = req.body;

    if (!email || !temporaryPassword || !newPassword) {
      return res.status(400).json({ message: 'Email, temporary password, and new password are all required.' });
    }
    
    // Validate password strength
    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({ 
        message: 'Password does not meet security requirements',
        errors: passwordValidation.errors
      });
    }

    const user = await User.findOne({ email });
    if (!user) {
      return res.status(401).json({ message: 'User not found. Please check the email address.' });
    }

    if (user.isPasswordTemporary !== true) {
      return res.status(403).json({ message: 'This account password has already been set up. Please use the "Forgot Password" feature if you need to reset it again.' });
    }

    const isMatch = await bcrypt.compare(temporaryPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: 'The temporary password you entered is incorrect.' });
    }

    user.password = newPassword;
    user.isPasswordTemporary = false;
    await user.save();

    res.status(200).json({ message: 'Success! Your password has been updated. You can now close this web page and log in to the app with your new password.' });
  } catch (error) {
    console.error('Error in /update-password-from-web:', error);
    res.status(500).json({ message: 'An internal server error occurred. Please try again later.' });
  }
});

// Add Certificate
router.post('/certificates', authMiddleware, async (req, res) => {
  console.log('Received certificate upload request (Base64).');
  console.log('req.body:', req.body);
  try {
    const { name, issuedAt, certificate: base64Certificate, fileName, fileType } = req.body;
    if (!base64Certificate) {
      return res.status(400).json({ message: 'Certificate file (Base64) is required.' });
    }
    if (!name) {
      return res.status(400).json({ message: 'Certificate name is required.' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }
    // Validate base64 content before uploading
    // Accept data URLs or raw base64 strings
    const base64Data = base64Certificate.includes('base64,') ? base64Certificate.split('base64,')[1] : base64Certificate;
    const buffer = Buffer.from(base64Data, 'base64');
    const maxBytes = parseInt(process.env.MAX_UPLOAD_BYTES || String(5 * 1024 * 1024), 10);
    if (buffer.length > maxBytes) {
      await logSecurityEvent({
        type: 'FILE_UPLOAD_REJECTED',
        reason: 'FILE_TOO_LARGE',
        user: req.user?.email || 'anonymous',
        userId: req.user?.id,
        originalFilename: fileName,
        route: req.originalUrl,
      }).catch(() => {});
      return res.status(400).json({ message: 'File too large' });
    }
    const detected = upload.detectMimeFromBuffer(buffer.slice(0, 512));
    if (!detected) {
      await logSecurityEvent({
        type: 'FILE_UPLOAD_REJECTED',
        reason: 'UNDETECTABLE_MIME',
        user: req.user?.email || 'anonymous',
        userId: req.user?.id,
        originalFilename: fileName,
        route: req.originalUrl,
      }).catch(() => {});
      return res.status(400).json({ message: 'Could not validate uploaded certificate' });
    }
    if (!(detected.startsWith('image/') || detected === 'application/pdf')) {
      await logSecurityEvent({
        type: 'FILE_UPLOAD_REJECTED',
        reason: 'DISALLOWED_FILE_TYPE',
        detectedMime: detected,
        user: req.user?.email || 'anonymous',
        userId: req.user?.id,
        originalFilename: fileName,
        route: req.originalUrl,
      }).catch(() => {});
      return res.status(400).json({ message: 'Invalid certificate type' });
    }

    // Recreate a data URI to send to Cloudinary (cloudinary accepts data URIs)
    const dataUri = `data:${detected};base64,${base64Data}`;

    const result = await cloudinary.uploader.upload(dataUri, {
      folder: `certificates/${user._id}`,
      resource_type: 'auto'
    });

    const newCertificate = {
      name,
      url: result.secure_url,
      issuedAt: issuedAt ? new Date(issuedAt) : undefined,
    };

    user.certificates.push(newCertificate);
    await user.save();

    res.status(201).json({ message: 'Certificate added successfully.', certificates: user.certificates });
  } catch (error) {
    console.error('Error adding certificate:', error);
    res.status(500).json({ message: 'Server error while adding certificate.' });
  }
});

// Delete Certificate
router.delete('/certificates/:certId', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    const certIndex = user.certificates.findIndex(cert => cert._id.toString() === req.params.certId);
    if (certIndex === -1) {
      return res.status(404).json({ message: 'Certificate not found.' });
    }

    user.certificates.splice(certIndex, 1);
    await user.save();

    res.status(200).json({ message: 'Certificate deleted successfully.', certificates: user.certificates });
  } catch (error) {
    console.error('Error deleting certificate:', error);
    res.status(500).json({ message: 'Server error while deleting certificate.' });
  }
});

// Get User Profile
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }
    
    // Ensure consistent user ID field naming
    const userResponse = user.toObject();
    userResponse.id = userResponse._id;
    delete userResponse._id;
    
    res.json(userResponse);
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ message: 'Server error fetching profile.' });
  }
});

// Update UPI ID
router.put('/me/upi', authMiddleware, async (req, res) => {
  try {
    const { upiId } = req.body;
    if (!upiId) {
      return res.status(400).json({ message: 'UPI ID is required.' });
    }

    if (!/^[a-zA-Z0-9.-]+@[a-zA-Z]+$/.test(upiId)) {
      return res.status(400).json({ message: 'Invalid UPI ID format.' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    user.upiId = upiId;
    await user.save();

    res.status(200).json({ message: 'UPI ID updated successfully.', upiId: user.upiId });
  } catch (error) {
    console.error('Error updating UPI ID:', error);
    res.status(500).json({ message: 'Server error while updating UPI ID.' });
  }
});

// Update Service Areas
router.put('/me/service-areas', authMiddleware, async (req, res) => {
  try {
    const { serviceAreas } = req.body;
    if (!serviceAreas || !Array.isArray(serviceAreas)) {
      return res.status(400).json({ message: 'Service areas must be an array of strings.' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    user.serviceAreas = serviceAreas;
    await user.save();

    res.status(200).json({ message: 'Service areas updated successfully.', serviceAreas: user.serviceAreas });
  } catch (error) {
    console.error('Error updating service areas:', error);
    res.status(500).json({ message: 'Server error while updating service areas.' });
  }
});

// Update expertise for current authenticated user
router.put('/me/expertise', authMiddleware, async (req, res) => {
  try {
    let { expertise } = req.body;

    if (!expertise) {
      return res.status(400).json({ message: 'Expertise is required.' });
    }

    if (typeof expertise === 'string') {
      expertise = expertise.split(',').map(s => s.trim()).filter(Boolean);
    }

    if (!Array.isArray(expertise)) {
      return res.status(400).json({ message: 'Expertise must be an array of strings.' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    user.expertise = expertise;
    await user.save();

    res.status(200).json({ message: 'Expertise updated successfully.', expertise: user.expertise });
  } catch (error) {
    console.error('Error updating expertise for /me:', error);
    res.status(500).json({ message: 'Server error while updating expertise.' });
  }
});

// Enhanced Logout Route
router.post('/logout', enhancedLogout);

// Login with enhanced validation and account lockout
router.post('/login', validate(validationSchemas.login), async (req, res) => {
  try {
    const { email, password } = req.body;
    const { logSecurityEvent } = require('../middleware/securityMonitoring');

    console.log(`[AUTH] Login attempt: ${email} from IP: ${req.ip}`);

    const user = await User.findOne({ email });
    
    if (!user) {
      console.warn(`[AUTH] Login failed - user not found: ${email} from IP: ${req.ip}`);
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    // Check if account is locked
    if (user.accountLocked || (user.lockUntil && user.lockUntil > Date.now())) {
      const remainingTime = user.lockUntil ? Math.ceil((user.lockUntil - Date.now()) / 1000 / 60) : 0;
      console.warn(`[AUTH] Login blocked - account locked: ${email} from IP: ${req.ip}`);
      
      await logSecurityEvent({
        type: 'LOCKED_ACCOUNT_ACCESS_ATTEMPT',
        ip: req.ip,
        userEmail: email,
        remainingLockTime: remainingTime
      });
      
      return res.status(423).json({ 
        message: `Account locked due to multiple failed login attempts. Try again in ${remainingTime} minutes.` 
      });
    }

    // Check account status
    if (user.status === 'suspended' || user.status === 'banned') {
      console.warn(`[AUTH] Login blocked - account suspended: ${email} from IP: ${req.ip}`);
      return res.status(403).json({ message: 'Account suspended. Contact support.' });
    }

    // Check if non-Admin users are approved
    if (user.role !== 'Admin' && user.status !== 'approved') {
      return res.status(403).json({ message: 'Account not yet approved by admin.' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      // Increment login attempts
      user.loginAttempts = (user.loginAttempts || 0) + 1;
      
      const MAX_LOGIN_ATTEMPTS = 5;
      const LOCK_TIME = 15 * 60 * 1000; // 15 minutes
      
      if (user.loginAttempts >= MAX_LOGIN_ATTEMPTS) {
        user.lockUntil = new Date(Date.now() + LOCK_TIME);
        user.accountLocked = true;
        await user.save();
        
        console.warn(`[AUTH] Account locked after ${MAX_LOGIN_ATTEMPTS} failed attempts: ${email} from IP: ${req.ip}`);
        
        await logSecurityEvent({
          type: 'ACCOUNT_LOCKED',
          ip: req.ip,
          userEmail: email,
          attempts: user.loginAttempts
        });
        
        return res.status(423).json({ 
          message: `Account locked due to multiple failed login attempts. Try again in 15 minutes.` 
        });
      }
      
      await user.save();
      
      console.warn(`[AUTH] Login failed - invalid password (attempt ${user.loginAttempts}/${MAX_LOGIN_ATTEMPTS}): ${email} from IP: ${req.ip}`);
      
      return res.status(401).json({ 
        message: 'Invalid email or password',
        attemptsRemaining: MAX_LOGIN_ATTEMPTS - user.loginAttempts
      });
    }

    // Successful login - reset login attempts and unlock account
    user.loginAttempts = 0;
    user.lockUntil = undefined;
    user.accountLocked = false;

    // Generate tokens with additional claims
    const tokenPayload = {
      id: user._id,
      role: user.role,
      companyId: user.companyId,
      ip: req.ip,
      userAgent: req.get('User-Agent')?.substring(0, 100)
    };

    const token = jwt.sign(tokenPayload, process.env.JWT_SECRET, { expiresIn: '7d' });
    const refreshToken = crypto.randomBytes(64).toString('hex');
    const refreshTokenExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  // Store refresh token in database
  const deviceId = req.headers['x-device-id'] || req.body.deviceId;
  user.refreshToken = refreshToken;
  user.refreshTokenExpires = refreshTokenExpires;
  if (deviceId) user.refreshTokenDeviceId = deviceId;
    user.lastLogin = new Date();
    user.lastLoginIP = req.ip;
    await user.save();

    console.log(`[AUTH] Login successful: ${email} from IP: ${req.ip}`);

    const { password: _, refreshToken: __, ...userResponse } = user.toObject();
    // Ensure consistent user ID field naming
    userResponse.id = userResponse._id;
    delete userResponse._id;
    
    res.json({
      token,
      refreshToken,
      user: userResponse,
    });
  } catch (error) {
    console.error('Login Error:', error);
    res.status(500).json({ message: 'Server error during login' });
  }
});



module.exports = router;