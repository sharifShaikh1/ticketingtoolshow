
const Message = require('../models/Message');
const Conversation = require('../models/Conversation');
const User = require('../models/User');
const Ticket = require('../models/Ticket');
const { uploadToS3 } = require('../s3');
const { getDirectChatRoomId, isUserAuthorizedForTicket } = require('../socket/chat');

module.exports = {
    messages: async ({ conversationId }, req) => {
        if (!req.isAuth) {
            throw new Error('Unauthenticated!');
        }
        const messages = await Message.find({ conversationId }).populate('senderId');
        return messages.map(message => ({
            ...message.toObject(),
            _id: message._id.toString(),
            senderId: {
                ...message.senderId.toObject(),
                _id: message.senderId._id.toString(),
            },
        }));
    },
    conversations: async (_, req) => {
        if (!req.isAuth) {
            throw new Error('Unauthenticated!');
        }
        const conversations = await Conversation.find({ participants: req.userId }).populate('participants');
        return conversations.map(conversation => ({
            ...conversation.toObject(),
            _id: conversation._id.toString(),
        }));
    },
    
    sendMessage: async ({ ticketId, receiverId, text, fileData, fileType }, req) => {
        if (!req.isAuth) {
            throw new Error('Unauthenticated!');
        }

        let uploadedFilePath = null;
        if (fileData && fileType) {
            uploadedFilePath = await uploadToS3(fileData, fileType);
        }

        if (!text && !uploadedFilePath) {
            throw new Error('Message has no content.');
        }

        let conversation;
        if (ticketId) {
            const ticket = await Ticket.findById(ticketId);
            if (!ticket || !isUserAuthorizedForTicket(req.user, ticket)) {
                throw new Error('Not authorized for this ticket.');
            }
            conversation = await Conversation.findOneAndUpdate(
                { ticketId },
                { $set: { ticketId, lastMessageAt: new Date() } },
                { upsert: true, new: true }
            );
        } else if (receiverId) {
            const participants = [req.userId, receiverId].sort();
            conversation = await Conversation.findOneAndUpdate(
                { participants },
                { $set: { participants, lastMessageAt: new Date() } },
                { upsert: true, new: true }
            );
        } else {
            throw new Error('Message requires a ticketId or receiverId.');
        }

        const messagePayload = {
            conversationId: conversation._id,
            senderId: req.userId,
            text: text || '',
            fileUrl: uploadedFilePath,
            fileType,
        };

        const newMessage = new Message(messagePayload);
        await newMessage.save();

        const populatedMessage = await Message.findById(newMessage._id).populate('senderId').populate('replyTo');

        return {
            ...populatedMessage.toObject(),
            _id: populatedMessage._id.toString(),
            senderId: {
                ...populatedMessage.senderId.toObject(),
                _id: populatedMessage.senderId._id.toString(),
            },
        };
    },
};
