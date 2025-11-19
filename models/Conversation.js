const mongoose = require('mongoose');

const conversationSchema = new mongoose.Schema({
  ticketId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Ticket',
    unique: true,
    sparse: true,
  },
  participants: {
    type: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }],
  },
  // Archive metadata: when a ticket is closed we archive the conversation
  archived: {
    type: Boolean,
    default: false
  },
  archivedAt: {
    type: Date
  },
  archivedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  lastMessageAt: {
    type: Date,
    default: Date.now,
  },
}, { timestamps: true });

conversationSchema.index({ participants: 1 });
// NOTE: `ticketId` is declared on the field with `unique: true` - avoid declaring the same index twice
// to prevent duplicate-index warnings from Mongoose. If you need a non-unique index, change the
// schema field or remove the `unique: true` from the field definition.
// Index to quickly sort conversations by recent activity
conversationSchema.index({ lastMessageAt: -1 });

module.exports = mongoose.model('Conversation', conversationSchema);
