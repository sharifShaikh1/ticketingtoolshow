
const express = require('express');
const router = express.Router();
const Company = require('../models/Company');
const { authMiddleware, adminMiddleware } = require('../middleware/authMiddleware');
const pagination = require('../middleware/pagination');
const { validate } = require('../middleware/validate');

// GET all companies with pagination
router.get('/', authMiddleware, pagination, async (req, res) => {
  try {
    const { skip, limit } = req.pagination;
    const companies = await Company.find().skip(skip).limit(limit).lean();
    const total = await Company.countDocuments();
    req.sendPaginated(companies, total);
  } catch (err) {
    res.status(500).json({ message: 'Could not fetch companies.' });
  }
});

// POST create a new company with validation
router.post('/', authMiddleware, adminMiddleware, validate('createCompany'), async (req, res) => {
  try {
    const newCompany = new Company(req.validatedData);
    await newCompany.save();
    res.status(201).json({ message: 'Company created successfully.', company: newCompany });
  } catch (err) {
    res.status(400).json({ message: err.message || 'Company creation failed.' });
  }
});

// PUT update a company with validation
router.put('/:id', authMiddleware, adminMiddleware, validate('updateCompany'), async (req, res) => {
  try {
    const updatedCompany = await Company.findByIdAndUpdate(req.params.id, req.validatedData, { new: true });
    if (!updatedCompany) {
      return res.status(404).json({ message: 'Company not found.' });
    }
    res.json({ message: 'Company updated successfully.', company: updatedCompany });
  } catch (err) {
    res.status(400).json({ message: err.message || 'Company update failed.' });
  }
});

// GET company details with admins
router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const company = await Company.findById(req.params.id).lean();
    if (!company) {
      return res.status(404).json({ message: 'Company not found.' });
    }

    // Get company admins
    const User = require('../models/User');
    const companyAdmins = await User.find({ 
      companyId: req.params.id,
      role: 'Company Admin' 
    }).select('-password').lean();

    res.json({
      ...company,
      admins: companyAdmins
    });
  } catch (err) {
    console.error('Error fetching company details:', err);
    res.status(500).json({ message: 'Could not fetch company details.' });
  }
});

// DELETE a company
router.delete('/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const deletedCompany = await Company.findByIdAndDelete(req.params.id);
    if (!deletedCompany) {
      return res.status(404).json({ message: 'Company not found.' });
    }
    res.json({ message: 'Company deleted successfully.' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete company.' });
  }
});

module.exports = router;
