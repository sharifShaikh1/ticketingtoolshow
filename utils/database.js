const mongoose = require('mongoose');
const logger = require('./logger');

/**
 * Database connection configuration with proper pooling and indexes
 */
const connectDB = async () => {
  try {
    const options = {
      // Connection pool settings
      maxPoolSize: 10, // Maximum number of sockets to keep open
      minPoolSize: 5, // Minimum number of sockets to keep open
      socketTimeoutMS: 45000, // Close sockets after 45 seconds of inactivity
      serverSelectionTimeoutMS: 5000, // Keep trying to send operations for 5 seconds
      heartbeatFrequencyMS: 10000, // Check server status every 10 seconds
    };

    const conn = await mongoose.connect(process.env.MONGODB_URI, options);

    logger.info(`MongoDB connected: ${conn.connection.host}`);
    logger.info(`Database: ${conn.connection.name}`);
    
    // Create indexes after connection
    await createIndexes();

    // Handle connection events
    mongoose.connection.on('error', (err) => {
      logger.error('MongoDB connection error:', err);
    });

    mongoose.connection.on('disconnected', () => {
      logger.warn('MongoDB disconnected. Attempting to reconnect...');
    });

    mongoose.connection.on('reconnected', () => {
      logger.info('MongoDB reconnected');
    });

    process.on('SIGINT', async () => {
      await mongoose.connection.close();
      logger.info('MongoDB connection closed due to app termination');
      process.exit(0);
    });

  } catch (err) {
    logger.error('MongoDB connection error:', err);
    process.exit(1);
  }
};

/**
 * Helper function to safely create index
 * Checks if index exists before creating to avoid conflicts
 */
const safeCreateIndex = async (collection, indexSpec, options = {}) => {
  try {
    const indexName = options.name || Object.keys(indexSpec).map(key => `${key}_${indexSpec[key]}`).join('_');
    const existingIndexes = await collection.indexes();
    
    // Check if index already exists with same keys
    const indexExists = existingIndexes.some(idx => {
      const idxKeys = Object.keys(idx.key);
      const specKeys = Object.keys(indexSpec);
      
      if (idxKeys.length !== specKeys.length) return false;
      
      return idxKeys.every((key, i) => {
        return key === specKeys[i] && idx.key[key] === indexSpec[specKeys[i]];
      });
    });

    if (indexExists) {
      logger.debug(`Index already exists: ${indexName}`);
      return;
    }

    await collection.createIndex(indexSpec, options);
    logger.debug(`Created index: ${indexName}`);
  } catch (error) {
    // Ignore if index already exists with different options
    if (error.code === 86 || error.code === 85) {
      logger.debug(`Index already exists with different options: ${error.message}`);
    } else {
      throw error;
    }
  }
};

/**
 * Create database indexes for better query performance
 */
const createIndexes = async () => {
  try {
    const User = require('../models/User');
    const Ticket = require('../models/Ticket');
    const Company = require('../models/Company');
    const Message = require('../models/Message');
    const Conversation = require('../models/Conversation');

    logger.info('Creating database indexes...');

    // User indexes
    await safeCreateIndex(User.collection, { email: 1 }, { unique: true });
    await safeCreateIndex(User.collection, { employeeId: 1 }, { unique: true, sparse: true });
    await safeCreateIndex(User.collection, { role: 1 });
    await safeCreateIndex(User.collection, { companyId: 1 });
    await safeCreateIndex(User.collection, { status: 1 });
    await safeCreateIndex(User.collection, { phoneNumber: 1 });
    await safeCreateIndex(User.collection, { lastLogin: -1 });

    // Ticket indexes
    await safeCreateIndex(Ticket.collection, { ticketId: 1 }, { unique: true });
    await safeCreateIndex(Ticket.collection, { fieldSiteId: 1 }, { unique: true });
    await safeCreateIndex(Ticket.collection, { companyId: 1 });
    await safeCreateIndex(Ticket.collection, { status: 1 });
    await safeCreateIndex(Ticket.collection, { createdAt: -1 });
    await safeCreateIndex(Ticket.collection, { paymentStatus: 1 });
    await safeCreateIndex(Ticket.collection, { 'assignedPersonnel.userId': 1 });
    await safeCreateIndex(Ticket.collection, { 'coordinates.latitude': 1, 'coordinates.longitude': 1 });

    // Company indexes
    await safeCreateIndex(Company.collection, { companyId: 1 }, { unique: true });
    await safeCreateIndex(Company.collection, { name: 1 }, { unique: true });
    await safeCreateIndex(Company.collection, { gstNo: 1 }, { unique: true });
    await safeCreateIndex(Company.collection, { contactEmail: 1 }, { unique: true });

    // Message indexes
    await safeCreateIndex(Message.collection, { conversationId: 1, timestamp: -1 });
    await safeCreateIndex(Message.collection, { senderId: 1 });

    // Conversation indexes
    await safeCreateIndex(Conversation.collection, { ticketId: 1 });
    await safeCreateIndex(Conversation.collection, { participants: 1 });
    await safeCreateIndex(Conversation.collection, { lastMessageAt: -1 });

    logger.info('Database indexes created successfully');
  } catch (error) {
    logger.error('Error creating indexes:', error);
    // Don't exit process, just log the error
  }
};

module.exports = { connectDB, createIndexes };
