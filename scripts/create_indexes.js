const mongoose = require('mongoose');
const util = require('util');

require('../models/User');
require('../models/Ticket');
require('../models/Message');
require('../models/Conversation');
require('../models/Company');

const User = mongoose.model('User');
const Ticket = mongoose.model('Ticket');
const Message = mongoose.model('Message');
const Conversation = mongoose.model('Conversation');
const Company = mongoose.model('Company');

async function findDuplicates(model, field) {
  const pipeline = [
    { $match: { [field]: { $exists: true, $ne: null } } },
    { $group: { _id: `$${field}`, count: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $match: { count: { $gt: 1 } } },
    { $sort: { count: -1 } },
  ];
  return model.aggregate(pipeline).exec();
}

async function checkDuplicates() {
  console.log('Checking duplicate-sensitive fields before creating unique indexes...');

  const checks = [
    { model: User, field: 'email', name: 'User.email' },
    { model: User, field: 'employeeId', name: 'User.employeeId' },
    { model: Company, field: 'name', name: 'Company.name' },
    { model: Company, field: 'contactEmail', name: 'Company.contactEmail' },
    { model: Company, field: 'gstNo', name: 'Company.gstNo' },
    { model: Ticket, field: 'ticketId', name: 'Ticket.ticketId' },
    { model: Ticket, field: 'fieldSiteId', name: 'Ticket.fieldSiteId' },
  ];

  const results = {};
  for (const c of checks) {
    try {
      const dups = await findDuplicates(c.model, c.field);
      results[c.name] = dups;
      if (dups.length) {
        console.warn(`Duplicates found for ${c.name}:`, util.inspect(dups.slice(0,5), { depth: 3 }));
      } else {
        console.log(`No duplicates found for ${c.name}`);
      }
    } catch (err) {
      console.error(`Error checking ${c.name}:`, err.message);
      results[c.name] = { error: err.message };
    }
  }
  return results;
}

async function createAllIndexes() {
  console.log('Creating indexes for all models via Model.createIndexes() (one-by-one, resilient)');
  const models = [
    { name: 'User', model: User },
    { name: 'Ticket', model: Ticket },
    { name: 'Message', model: Message },
    { name: 'Conversation', model: Conversation },
    { name: 'Company', model: Company },
  ];

  for (const m of models) {
    try {
      console.log(`Creating indexes for ${m.name}...`);
      await m.model.createIndexes();
      console.log(`Indexes created/requested for ${m.name}`);
    } catch (err) {
      console.warn(`Warning: failed to create indexes for ${m.name}: ${err.message}`);
      console.warn('This may be due to an existing index with the same name but different options.');
      console.warn('Inspect the collection indexes in MongoDB and resolve conflicts before retrying (or use --force).');
    }
  }
  console.log('Index creation attempted for all models. Check MongoDB logs and collection indexes for details.');
}

async function main() {
  const mongoUri = process.env.MONGODB_URI || "mongodb+srv://sharifshaikh3534:sharif%404546@cluster1.dp3b9p8.mongodb.net/field_engineer?retryWrites=true&w=majority&appName=Cluster1" ;
  const force = process.argv.includes('--force') || process.env.FORCE === '1';

  console.log('Connecting to', mongoUri);
  // let Mongoose use default connection options; driver warnings about useNewUrlParser/useUnifiedTopology
  // are non-fatal and those options are no-ops on modern drivers.
  await mongoose.connect(mongoUri);

  const dupResults = await checkDuplicates();

  const anyDups = Object.values(dupResults).some(r => Array.isArray(r) && r.length > 0);
  if (anyDups && !force) {
    console.error('\nDuplicate values detected in one or more unique-index candidate fields.');
    console.error('Resolve duplicates first OR rerun with --force to attempt index creation anyway.');
    await mongoose.disconnect();
    process.exit(2);
  }

  try {
    await createAllIndexes();
  } catch (err) {
    console.error('Error while creating indexes:', err.message);
    process.exitCode = 3;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { findDuplicates, checkDuplicates, createAllIndexes };
