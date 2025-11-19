const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
  conversationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Conversation',
    required: true,
    index: true,
  },
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  text: {
    type: String,
    trim: true,
  },
  fileKey: {
    type: String,
  },
  thumbnailKey: {
    type: String,
  },
  fileType: {
    type: String,
  },
  originalFileName: {
    type: String,
  },
  timestamp: {
    type: Date,
    default: Date.now,
  },
  replyTo: {
    _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
    text: { type: String },
    fileType: { type: String },
    originalFileName: { type: String },
    senderId: {
      _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      fullName: { type: String },
      role: { type: String },
    },
  },
});

// Additional indexes to support common queries: messages by sender and time
messageSchema.index({ senderId: 1, timestamp: -1 });


module.exports = mongoose.model('Message', messageSchema);
