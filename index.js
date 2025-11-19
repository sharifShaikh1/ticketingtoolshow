require('dotenv').config();

// Validate environment variables before starting
const { validateEnv } = require('./utils/envConfig');
validateEnv();

const express = require('express');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const cors = require('cors');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const adminPasswordRoutes = require('./routes/admin-passwords');
const usersRoutes = require('./routes/users');
const tickets = require('./routes/tickets');
const conversations = require('./routes/conversations');
const paymentRoutes = require('./routes/payment');
const stripeRoutes = require('./routes/stripe');
const razorpayRoutes = require('./routes/razorpay');
const companyRoutes = require('./routes/companies');
const filesRoutes = require('./routes/files');
const serviceproviderRoutes = require('./routes/serviceproviders');
const dashboardRoutes = require('./routes/dashboard'); 
const noticeRoutes = require('./routes/notices');
const debugRoutes = require('./routes/debug');
const wrapRouter = require('./utils/wrapRouter');
const os = require('os');
const morgan = require('morgan');
const path = require('path');
const { startEmailListener } = require('./utils/mailslurpService');
const { graphqlHTTP } = require('express-graphql');
const graphqlSchema = require('./graphql/schema');
const graphqlResolvers = require('./graphql/resolvers');
const jwt = require('jsonwebtoken');
const { authMiddleware } = require('./middleware/authMiddleware');
const { errorHandler, notFoundHandler } = require('./middleware/errorMiddleware');
const appKeyMiddleware = require('./middleware/appKeyMiddleware');
const ratelimit = require('express-rate-limit');
const hmacMiddleware = require('./middleware/hmac');
const proxyRoutes = require('./routes/proxy');
const { Server } = require('socket.io');
const http = require('http');
const logger = require('./utils/logger');
const { connectDB } = require('./utils/database');
const { requestTimer, performanceMonitor } = require('./middleware/requestTimer');

// Enhanced security imports
const {
  enhancedHelmet,
  mongoSanitization,
  xssProtection,
  createSlowDown,
  requestSizeLimit,
  suspiciousRequestDetection,
  headerValidation
} = require('./middleware/enhancedSecurity');
const { rateLimiters } = require('./middleware/enhancedRateLimit');
const { validate, validationSchemas } = require('./middleware/sanitization');
const { securityMonitoring } = require('./middleware/securityMonitoring');

const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1); 
// Define allowed origins
// Add support for `ADMIN_PANEL_URL` (used in local dev) and keep `FRONTEND_URL` for backward compatibility
const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:8021', 
  'http://192.168.1.241:8021',
  'http://192.168.0.101:8021',
  'https://main.d1dgj9d79u1r1i.amplifyapp.com',
  'https://app.netcovet.com',
  process.env.FRONTEND_URL,
  process.env.ADMIN_PANEL_URL,
].filter(Boolean);

// CORS configuration with debugging
app.use(cors({
  origin: function (origin, callback) {
    if (allowedOrigins.indexOf(origin) !== -1 || !origin) {
      callback(null, true)
    } else {
      callback(new Error('Not allowed by CORS'))
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-app-key', 'x-signature', 'x-timestamp', 'x-client-key'],
}));

// Enhanced security middleware
app.use(enhancedHelmet);
app.use(headerValidation);
app.use(suspiciousRequestDetection);
app.use(securityMonitoring);
app.use(mongoSanitization);
app.use(xssProtection);
app.use(requestSizeLimit);
// Socket.IO configuration with debugging
const io = new Server(server, {
  maxHttpBufferSize: 50 * 1024 * 1024, // 50 MB
  cors: {
    origin: function (origin, callback) {
      if (allowedOrigins.indexOf(origin) !== -1 || !origin) {
        callback(null, true)
      } else {
        callback(new Error('Not allowed by CORS'))
      }
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
  transports: ['websocket', 'polling'],
});

// Socket.IO authentication middleware
io.use((socket, next) => {
  if (socket.handshake.auth && socket.handshake.auth.token) {
    jwt.verify(socket.handshake.auth.token, process.env.JWT_SECRET, (err, decoded) => {
      if (err) return next(new Error('Authentication error'));
      socket.user = decoded; // Attach user info to socket
      next();
    });
  } else {
    next(new Error('Authentication error: Token not provided'));
  }
});

// Health check endpoints for Docker and monitoring
app.get('/healthcheck', (req, res) => res.send('OK'));
app.get('/health', (req, res) => res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() }));

// Attach Socket.IO to app for routes to access
const engineerLocations = require('./engineerLocations');
app.set('io', io);
require('./socket/chat')(io, engineerLocations);

// Request timing middleware - must be early to capture full request time
app.use(requestTimer);
app.use(performanceMonitor);

// Morgan removed - requestTimer handles logging better

// Development-only: Response time header already added by performanceMonitor
if (process.env.NODE_ENV !== 'production') {
  logger.info('Development mode: X-Response-Time header enabled in responses');
}

app.use(cookieParser());

// Stripe webhook must receive the raw body before JSON parsing so signature verification succeeds.
app.use('/api/payment/webhook', express.raw({ type: 'application/json' }));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// MongoDB connection with improved configuration
connectDB().then(() => {
  startEmailListener();
}).catch(err => {
  logger.error('Failed to connect to MongoDB:', err);
  process.exit(1);
});

// Routes with enhanced rate limiting and validation
app.use(rateLimiters.general);
app.use(createSlowDown()); // Progressive delay
app.use(appKeyMiddleware);
// Proxy route must be mounted before HMAC middleware. The proxy will add
// server-side HMAC signatures for browser requests and forward them to
// internal endpoints which are still protected by HMAC.
app.use('/api/proxy', wrapRouter(proxyRoutes));
app.use(hmacMiddleware);

// Specific rate limiting for sensitive endpoints
app.use('/api/auth/login', rateLimiters.auth);
app.use('/api/auth/register', rateLimiters.auth);
app.use('/api/auth/forgot-password', rateLimiters.passwordReset);
app.use('/api/auth/request-password-reset', rateLimiters.passwordReset);
app.use('/api/auth/update-password-from-web', rateLimiters.passwordReset);

// Apply input validation to auth routes
app.use('/api/auth', wrapRouter(authRoutes));
app.use('/api/admin', authMiddleware, wrapRouter(adminRoutes));
app.use('/api/admin/passwords', authMiddleware, wrapRouter(adminPasswordRoutes));
app.use('/api/users', authMiddleware, wrapRouter(usersRoutes));
app.use('/api/tickets', authMiddleware, wrapRouter(tickets));
app.use('/api/conversations', authMiddleware, wrapRouter(conversations));
app.use('/api/payment', authMiddleware, wrapRouter(paymentRoutes));
app.use('/api/stripe', authMiddleware, wrapRouter(stripeRoutes));
app.use('/api/razorpay', authMiddleware, wrapRouter(razorpayRoutes));
app.use('/api/companies', authMiddleware, wrapRouter(companyRoutes));
app.use('/api/files', authMiddleware, rateLimiters.api, wrapRouter(filesRoutes));
app.use('/api/serviceproviders', authMiddleware, wrapRouter(serviceproviderRoutes));
app.use('/api/dashboard', authMiddleware, wrapRouter(dashboardRoutes));
app.use('/api/notices', authMiddleware, wrapRouter(noticeRoutes));
// DEBUG route for dev-only token logging (requires DEBUG_ALLOW_TOKEN_LOGGING=true and valid HMAC signature)
app.use('/api/debug', authMiddleware, wrapRouter(debugRoutes));

app.use('/graphql', authMiddleware, graphqlHTTP({
  schema: graphqlSchema,
  rootValue: graphqlResolvers,
  graphiql: process.env.NODE_ENV !== 'production', // Disable GraphiQL in production
}));

app.get('/', (req, res) => res.send('Working'));
app.get('/setup-password', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Set Your Account Password</title>
        <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background-color: #f0f2f5; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; }
            .container { background: white; padding: 30px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.15); width: 100%; max-width: 420px; }
            h2 { text-align: center; color: #1c1e21; }
            .form-group { margin-bottom: 20px; }
            label { display: block; margin-bottom: 8px; font-weight: 600; color: #606770; }
            input { width: 100%; padding: 12px; border: 1px solid #dddfe2; border-radius: 6px; font-size: 16px; box-sizing: border-box; }
            button { width: 100%; padding: 12px; border: none; background-color: #28a745; color: white; border-radius: 6px; font-size: 18px; font-weight: bold; cursor: pointer; transition: background-color 0.3s; }
            button:disabled { background-color: #94d3a2; cursor: not-allowed; }
            .message { margin-top: 20px; text-align: center; font-weight: bold; padding: 10px; border-radius: 6px; }
        </style>
    </head>
    <body>
        <div class="container">
            <h2>Set Your Permanent Password</h2>
            <form id="passwordForm">
                <div class="form-group">
                    <label for="email">Your Email Address</label>
                    <input type="email" id="email" required>
                </div>
                <div class="form-group">
                    <label for="temporaryPassword">Temporary Password (from your email)</label>
                    <input type="password" id="temporaryPassword" required>
                </div>
                <div class="form-group">
                    <label for="newPassword">New Permanent Password (min. 6 characters)</label>
                    <input type="password" id="newPassword" required minlength="6">
                </div>
                <button type="submit" id="submitButton">Update Password</button>
            </form>
            <div id="message" class="message"></div>
        </div>
        <script>
            document.getElementById('passwordForm').addEventListener('submit', async function(e) {
                e.preventDefault();
                const messageDiv = document.getElementById('message');
                const submitButton = document.getElementById('submitButton');
                messageDiv.textContent = '';
                submitButton.disabled = true;
                submitButton.textContent = 'Processing...';

                const data = {
                    email: document.getElementById('email').value,
                    temporaryPassword: document.getElementById('temporaryPassword').value,
                    newPassword: document.getElementById('newPassword').value
                };

                try {
                    const response = await fetch('/api/auth/update-password-from-web', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(data)
                    });
                    const result = await response.json();
                    if (!response.ok) throw new Error(result.message); 
                    
                    messageDiv.style.color = 'green';
                    messageDiv.textContent = result.message;
                    document.getElementById('passwordForm').style.display = 'none';

                } catch (err) {
                    messageDiv.style.color = 'red';
                    messageDiv.textContent = 'Error: ' + (err.message || 'An unknown error occurred.');
                    submitButton.disabled = false;
                    submitButton.textContent = 'Update Password';
                }
            });
        </script>
      </body>
    </html>
   `);
});

// 404 handler - must be before error handler
app.use(notFoundHandler);

// Error handling middleware - must be last
app.use(errorHandler);

const PORT = process.env.PORT || 8021;

server.listen(PORT, '0.0.0.0', () => {
  logger.info(`Server listening on port ${PORT}`);
  logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);

  if (process.env.NODE_ENV !== 'production') {
    // Only show internal IPs in development
    const interfaces = os.networkInterfaces();
    const addresses = [];
    for (const name in interfaces) {
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          addresses.push(iface.address);
        }
      }
    }
    if (addresses.length) {
      logger.info('Accessible on LAN at:');
      addresses.forEach(addr => logger.info(`  http://${addr}:${PORT}`));
    }
  }
});
