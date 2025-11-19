/*
Utility script to add expertise tags to existing Service Provider users.

Usage:
  # Add expertise to a single user by email
  node addExpertiseToServiceProviders.js --email=sp@example.com --expertise="Networking,CCTV"

  # Copy serviceAreas -> expertise for all Service Providers that have empty expertise
  node addExpertiseToServiceProviders.js --all --copyServiceAreas

  # Set a default expertise for all Service Providers (overwrites empty only)
  node addExpertiseToServiceProviders.js --all --expertise="General"

Notes:
 - This script connects to the same MongoDB as the backend using MONGODB_URI env var.
 - Always run in staging or take a DB backup before mass updates.
*/

const mongoose = require('mongoose');
const User = require('../models/User');
const yargs = require('yargs');
const { hideBin } = require('yargs/helpers');

const argv = yargs(hideBin(process.argv))
  .option('email', { type: 'string', describe: 'Email of a single Service Provider to update' })
  .option('all', { type: 'boolean', describe: 'Update all Service Providers' })
  .option('expertise', { type: 'string', describe: 'Comma-separated expertise values to set (e.g. "Networking,CCTV")' })
  .option('copyServiceAreas', { type: 'boolean', describe: 'Copy serviceAreas -> expertise for matching users where expertise is empty' })
  .option('dryRun', { type: 'boolean', default: true, describe: 'Perform a dry-run (no DB changes). Set --dryRun=false to apply changes.' })
  .help()
  .argv;


const parseExpertise = (str) => {
  if (!str) return [];
  return str.split(',').map(s => s.trim()).filter(Boolean);
};

(async function main(){
  try {
    await mongoose.connect('mongodb+srv://sharifshaikh3534:sharif%404546@cluster1.dp3b9p8.mongodb.net/field_engineer?retryWrites=true&w=majority&appName=Cluster1', { useNewUrlParser: true, useUnifiedTopology: true });
    console.log('Connected to MongoDB');

    const filter = { role: 'Service Provider' };
    let users = [];

    if (argv.email) {
      users = await User.find({ email: argv.email.toLowerCase().trim() });
      if (!users || users.length === 0) {
        console.log(`No Service Provider found with email ${argv.email}`);
        process.exit(0);
      }
    } else if (argv.all) {
      users = await User.find(filter);
    } else {
      console.error('Please pass --email or --all');
      process.exit(1);
    }

    console.log(`Found ${users.length} Service Provider user(s) to inspect`);

    const expertiseToSet = parseExpertise(argv.expertise);
    const ops = [];

    for (const u of users) {
      const current = Array.isArray(u.expertise) ? u.expertise : (u.expertise ? [u.expertise] : []);
      let newExpertise = current.slice();

      if (argv.copyServiceAreas) {
        const from = Array.isArray(u.serviceAreas) ? u.serviceAreas : (u.serviceAreas ? [u.serviceAreas] : []);
        // Merge unique values
        newExpertise = Array.from(new Set([...newExpertise, ...from.map(s => s.trim()).filter(Boolean)]));
      }

      if (expertiseToSet.length) {
        // If updating a single user with explicit expertise, replace their expertise array
        if (argv.email && !argv.all) {
          newExpertise = expertiseToSet;
        } else {
          // For bulk update, append unique values
          newExpertise = Array.from(new Set([...newExpertise, ...expertiseToSet]));
        }
      }

      // Normalize empty -> undefined
      if (!newExpertise || newExpertise.length === 0) newExpertise = [];

      // Decide whether to update: only if newExpertise differs from current
      const same = (current.length === newExpertise.length) && current.every((v, i) => v === newExpertise[i]);
      if (!same) {
        console.log(`Will update user ${u.email} (id=${u._id}) from [${current.join(',')}] -> [${newExpertise.join(',')}]`);
        if (!argv.dryRun) {
          ops.push(User.updateOne({ _id: u._id }, { $set: { expertise: newExpertise } }));
        }
      } else {
        console.log(`No change for ${u.email}`);
      }
    }

    if (!argv.dryRun) {
      const res = await Promise.all(ops);
      console.log('Applied updates:', res.length);
    } else {
      console.log('Dry run mode - no changes applied. Rerun with --dryRun=false to apply changes.');
    }

    process.exit(0);
  } catch (err) {
    console.error('Error:', err);
    process.exit(1);
  }
})();
