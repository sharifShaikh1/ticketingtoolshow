const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Ticket = require('../models/Ticket');
const Message = require('../models/Message');
const Conversation = require('../models/Conversation');
const { uploadToS3 } = require('../s3');
const { logSecurityEvent } = require('../middleware/securityMonitoring');

const getDirectChatRoomId = (userId1, userId2) => {
  return [userId1.toString(), userId2.toString()].sort().join('--');
};

const isUserAuthorizedForTicket = (user, ticket) => {
  if (!user || !ticket) return false;
  const userId = user._id.toString();
  const ticketCompanyId = ticket.companyId ? ticket.companyId.toString() : null;
  const userCompanyId = user.companyId ? user.companyId.toString() : null;

  if (['Admin', 'NetCovet Manager'].includes(user.role)) return true;
  // Allow the Service Provider who accepted the ticket to join the chat
  if (user.role === 'Service Provider' && ticket.acceptedByServiceProvider && ticket.acceptedByServiceProvider.isAccepted) {
    try {
      const spId = ticket.acceptedByServiceProvider.serviceProviderId ? ticket.acceptedByServiceProvider.serviceProviderId.toString() : null;
      if (spId && spId === userId) return true;
    } catch (e) {
      // ignore and continue
    }
  }
  if (user.role === 'Engineer' && ticket.assignedPersonnel.some(p => p.userId.toString() === userId && p.assignmentStatus === 'accepted')) {
    return true;
  }
  if (user.role === 'Company Admin' && ticketCompanyId && userCompanyId === ticketCompanyId) return true;
  return false;
};

module.exports = (io, engineerLocations) => {
  // Track active socket ids per user so we only mark a user offline when
  // their last socket disconnects. This avoids race conditions when a user
  // opens multiple tabs/devices.
  const userSockets = {};
  io.use(async (socket, next) => {
    try {
      let token;
      if (socket.handshake.headers.cookie) {
        const cookies = require("cookie").parse(socket.handshake.headers.cookie || "");
        token = cookies["access_token"];
      }
      if (!token && socket.handshake.auth?.token) {
        token = socket.handshake.auth.token;
      }
      // Also accept deviceId from socket handshake auth for per-device session tracking
      const deviceId = socket.handshake.auth?.deviceId || socket.handshake.headers['x-device-id'];
      if (!token) {
        return next(new Error("Authentication error: No token provided."));
      }
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const user = await User.findById(decoded.id).select("_id fullName role companyId");
      if (!user) return next(new Error("Authentication error: User not found."));
      socket.user = user;
      // attach deviceId for later per-socket checks/logging
      socket.deviceId = deviceId;
      next();
    } catch (error) {
      console.error("[SOCKET.IO] Auth error:", error.message);
      next(new Error("Authentication error: Invalid token."));
    }
  });

  io.on('connection', (socket) => {
    console.log(`[SOCKET.IO] New client connected: ${socket.id}, User: ${socket.user.fullName}`);
    const { user } = socket;

    // Register this socket id for the connected user
    try {
      const uid = user._id.toString();
      if (!userSockets[uid]) userSockets[uid] = new Set();
      userSockets[uid].add(socket.id);
      // Join a user-specific room so server can emit user-targeted events
      try {
        socket.join(`user:${uid}`);
        console.log(`[SOCKET.IO] Socket ${socket.id} joined user room user:${uid}`);
      } catch (e) {
        console.warn('[SOCKET.IO] Could not join user room for socket', socket.id, e?.message || e);
      }
      // Notify others that this user is online (broadcast)
      io.emit('userOnline', { userId: user._id });
    } catch (e) {
      console.error('[SOCKET.IO] Error registering user socket:', e);
    }

    socket.on('joinTicketRoom', async (ticketId, callback) => {
      try {
        const ticket = await Ticket.findById(ticketId);
        if (!ticket) return callback?.({ success: false, message: 'Ticket not found.' });
        // Deny access if the conversation has been archived (only Admin/NetCovet Manager may access)
        const convForTicket = await Conversation.findOne({ ticketId });
        if (convForTicket && convForTicket.archived && !['Admin', 'NetCovet Manager'].includes(user.role)) {
          return callback?.({ success: false, message: 'Chat archived after ticket closure; contact an admin to view history.' });
        }
        // Allow users who are authorized for the ticket OR who are already participants of the conversation
        const existingConversation = await Conversation.findOne({ ticketId, participants: user._id });
        if (isUserAuthorizedForTicket(user, ticket) || existingConversation) {
          socket.join(ticketId);
          console.log(`User ${user.fullName} joined TICKET room: ${ticketId}`);
          await Conversation.findOneAndUpdate(
            { ticketId },
            { $addToSet: { participants: user._id } },
            { upsert: true, new: true }
          );
          callback?.({ success: true, message: `Joined ticket room ${ticketId}` });
        } else {
          callback?.({ success: false, message: 'Not authorized for this ticket chat.' });
        }
      } catch (error) {
        console.error('Error in joinTicketRoom:', error.message);
        callback?.({ success: false, message: 'Server error.' });
      }
    });

    socket.on('joinDirectChatRoom', (receiverId, callback) => {
      if (!receiverId) return callback?.({ success: false, message: 'Receiver ID is required.' });
      const roomId = getDirectChatRoomId(user._id, receiverId);
      socket.join(roomId);
      console.log(`User ${user.fullName} joined DIRECT room: ${roomId}`);
      callback?.({ success: true, message: `Joined direct chat room ${roomId}` });
    });

    socket.on('sendMessage', async (data, callback) => {
      console.log(`[SOCKET.IO] Received sendMessage from ${socket.user.fullName} for room ${data.ticketId || data.receiverId}`);
      try {
        // Verify HMAC signature if present
        try {
          const { verifySignature } = require('../utils/hmac');
          const sig = data._signature;
          const ts = data._timestamp;
          // Recreate a payload copy without signature/timestamp
          const payloadCopy = { ...data };
          delete payloadCopy._signature;
          delete payloadCopy._timestamp;
          if (sig && ts) {
            const valid = verifySignature({ method: 'POST', path: '/api/socket/sendMessage', body: payloadCopy, signature: sig, timestamp: ts });
            if (!valid) {
              console.warn('[SOCKET.IO] Invalid signature for sendMessage, rejecting. Socket:', socket.id);
              return callback?.({ success: false, message: 'Invalid signature.' });
            }
          } else {
            // No signature provided. If this socket is a device-bound socket (mobile), require signature.
            if (socket.deviceId) {
              console.warn('[SOCKET.IO] Missing signature from device-bound socket, rejecting. Socket:', socket.id);
              return callback?.({ success: false, message: 'Missing signature.' });
            }
            // Otherwise assume web/admin client and allow the emit
          }
        } catch (e) {
          console.error('[SOCKET.IO] HMAC verification error (sendMessage):', e.message || e);
          return callback?.({ success: false, message: 'Signature verification failed.' });
        }
        const { ticketId, receiverId, text, fileData, fileType, originalFileName, replyTo, tempId } = data;
        let fileKeys = {};
        let conversation;
        let room;

        if (fileData && fileType) {
          fileKeys = await uploadToS3(fileData, fileType);
        }
        if (!text && !fileKeys.originalKey) return callback?.({ success: false, message: 'Message has no content.' });

        if (ticketId) {
          const ticket = await Ticket.findById(ticketId);
          if (!ticket) return callback?.({ success: false, message: 'Ticket not found.' });
          // Deny sending if the conversation has been archived (only Admin/NetCovet Manager may send/fetch)
          const convCheck = await Conversation.findOne({ ticketId });
          if (convCheck && convCheck.archived && !['Admin', 'NetCovet Manager'].includes(user.role)) {
            return callback?.({ success: false, message: 'This conversation is archived and read-only.' });
          }
          // Allow sending if user is currently authorized for the ticket OR was a participant in the conversation
          const existingConv = await Conversation.findOne({ ticketId, participants: user._id });
          if (!isUserAuthorizedForTicket(user, ticket) && !existingConv) {
            return callback?.({ success: false, message: 'Not authorized for this ticket.' });
          }
          room = ticketId;
          conversation = await Conversation.findOneAndUpdate(
            { ticketId },
            { $set: { ticketId, lastMessageAt: new Date() }, $addToSet: { participants: user._id } },
            { upsert: true, new: true }
          );
        } else if (receiverId) {
          room = getDirectChatRoomId(user._id, receiverId);
          const participants = [user._id, receiverId].sort();
          conversation = await Conversation.findOneAndUpdate(
            { participants },
            { $set: { lastMessageAt: new Date() }, $addToSet: { participants: { $each: [user._id, receiverId] } } },
            { upsert: true, new: true }
          );
        } else {
          return callback?.({ success: false, message: 'Message requires a ticketId or receiverId.' });
        }

        const messagePayload = {
          conversationId: conversation._id,
          senderId: user._id,
          text: text || '',
          fileKey: fileKeys.originalKey,
          thumbnailKey: fileKeys.thumbnailKey,
          fileType: fileKeys.fileType || fileType, // Use updated fileType from uploadToS3
          originalFileName,
        };
        if (replyTo) {
          const repliedToMessage = await Message.findById(replyTo).populate('senderId', '_id fullName role');
          if (repliedToMessage) {
            messagePayload.replyTo = {
              _id: repliedToMessage._id,
              text: repliedToMessage.text,
              fileType: repliedToMessage.fileType,
              originalFileName: repliedToMessage.originalFileName,
              senderId: repliedToMessage.senderId
            };
          }
        }
        console.log('chat.js: MessagePayload before saving:', messagePayload);

        const newMessage = new Message(messagePayload);
        await newMessage.save();
        
        const populatedMessage = await Message.findById(newMessage._id)
          .populate('senderId', '_id fullName role')
          .populate({
            path: 'replyTo._id',
            model: 'Message',
            populate: { path: 'senderId', select: '_id fullName role' }
          });

        const messageObject = populatedMessage.toObject();

        io.to(room).emit('receiveMessage', { ...messageObject, tempId });
        callback?.({ success: true, message: messageObject });
      } catch (error) {
        console.error('Error sending message:', error);
        // Log upload/message send errors for auditing
        try {
          await logSecurityEvent({
            type: 'MESSAGE_SEND_ERROR',
            error: error.message,
            user: socket.user?.email || 'anonymous',
            userId: socket.user?._id,
            originalFilename: data?.originalFileName,
            route: 'socket/sendMessage',
            socketId: socket.id,
            ip: socket.handshake.address
          });
        } catch (e) {
          // ignore logging failures
        }
        callback?.({ success: false, message: 'Failed to send message.' });
      }
    });

    socket.on('fetchMessages', async (data, callback) => {
      try {
        const { ticketId, receiverId } = data;
        let conversation;

        if (ticketId) {
          const ticket = await Ticket.findById(ticketId);
          if (!ticket) return callback?.({ messages: [], conversationId: null });
          const existingConvForFetch = await Conversation.findOne({ ticketId, participants: user._id });
          if (!isUserAuthorizedForTicket(user, ticket) && !existingConvForFetch) {
            return callback?.({ messages: [], conversationId: null });
          }
          // If conversation is archived, only Admin/NetCovet Manager may fetch its messages
          const convForFetch = await Conversation.findOne({ ticketId });
          if (convForFetch && convForFetch.archived && !['Admin', 'NetCovet Manager'].includes(user.role)) {
            return callback?.({ messages: [], conversationId: null });
          }
          conversation = await Conversation.findOneAndUpdate(
            { ticketId },
            { $addToSet: { participants: user._id } },
            { upsert: true, new: true }
          );
        } else if (receiverId) {
          const participants = [user._id, receiverId].sort();
          conversation = await Conversation.findOneAndUpdate(
            { participants },
            { $addToSet: { participants: { $each: [user._id, receiverId] } } },
            { upsert: true, new: true }
          );
        }

        if (!conversation) {
          return callback?.({ messages: [], conversationId: null });
        }

        const messages = await Message.find({ conversationId: conversation._id })
          .sort({ timestamp: -1 })
          .limit(50)
          .populate('senderId', '_id fullName role')
          .populate({
            path: 'replyTo._id',
            model: 'Message',
            populate: { path: 'senderId', select: '_id fullName role' }
          });

        const messagesWithUrls = messages.map(m => m.toObject());

        callback?.({ messages: messagesWithUrls, conversationId: conversation._id });
      } catch (error) {
        console.error('Error fetching messages:', error);
        callback?.({ messages: [], conversationId: null });
      }
    });

    socket.on('disconnect', () => {
      console.log(`User disconnected: ${socket.id}`);
      try {
        const uid = socket.user?._id?.toString();
        if (uid && userSockets[uid]) {
          userSockets[uid].delete(socket.id);
          if (userSockets[uid].size === 0) {
            // No more active sockets for this user - mark offline and cleanup
            delete userSockets[uid];
            // Remove engineer location if present
            if (engineerLocations && engineerLocations[uid]) {
              delete engineerLocations[uid];
            }
            io.emit('userOffline', { userId: uid });
            console.log(`[SOCKET.IO] User ${uid} fully disconnected, cleaned up state.`);
          } else {
            console.log(`[SOCKET.IO] User ${uid} has ${userSockets[uid].size} remaining socket(s).`);
          }
        }
      } catch (err) {
        console.error('[SOCKET.IO] Error during disconnect cleanup:', err);
      }
    });

    socket.on('send_location', (data) => {
      // Verify HMAC signature if present
      try {
        const { verifySignature } = require('../utils/hmac');
        const sig = data._signature;
        const ts = data._timestamp;
        const payloadCopy = { ...data };
        delete payloadCopy._signature;
        delete payloadCopy._timestamp;
        if (sig && ts) {
          const valid = verifySignature({ method: 'POST', path: '/api/socket/send_location', body: payloadCopy, signature: sig, timestamp: ts });
          if (!valid) {
            console.warn('[SOCKET.IO] Invalid signature for send_location, rejecting. Socket:', socket.id);
            return;
          }
        } else {
          if (socket.deviceId) {
            console.warn('[SOCKET.IO] Missing signature for send_location from device-bound socket, rejecting. Socket:', socket.id);
            return;
          }
          // otherwise allow web/admin clients without signature
        }
      } catch (e) {
        console.error('[SOCKET.IO] HMAC verification error (send_location):', e.message || e);
        return;
      }

      const { ticketId, location } = data;
      if (socket.user.role === 'Engineer') {
        engineerLocations[socket.user._id] = location;
        io.to(ticketId).emit('location_updated', { userId: socket.user._id, location });
      }
    });

    socket.on('get_initial_locations', (ticketId, callback) => {
      // Return current engineer locations for this ticket
      callback?.(engineerLocations || {});
      console.log(`Sent initial locations for ticket ${ticketId}:`, engineerLocations);
    });
  });
};

const getFileExtension = (fileName) => {
 return fileName.split('.').pop();
};