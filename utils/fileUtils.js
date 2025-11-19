const fs = require('fs').promises;

async function deleteFileSafe(filePath) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch (err) {
    // ignore ENOENT (already deleted) but log others
    if (err.code && err.code === 'ENOENT') return;
    console.error('Failed to delete temp file', filePath, err);
  }
}

module.exports = { deleteFileSafe };
