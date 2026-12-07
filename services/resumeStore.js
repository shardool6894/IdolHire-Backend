// Where resume files live. They used to sit inside the user document (up to 5 MB each), which made the busiest
// collection huge and dragged every user read through the database cache. Now the bytes are in GridFS (the
// `resumes.files` / `resumes.chunks` collections of the same database) and the user only keeps the metadata plus
// `fileId`. Resumes uploaded before this change still have `data` inline and keep working until
// scripts/migrateResumesToGridFS.js moves them.
//
// To use object storage (S3, R2, ...) later, change only this file: keep the same four functions.
const { Readable } = require("node:stream");
const mongoose = require("mongoose");

const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "resumes" });

// Writes the bytes and resolves with the new file's id.
function storeResume(buffer, { filename, userId }) {
  return new Promise((resolve, reject) => {
    const upload = bucket().openUploadStream(filename, { metadata: { user: String(userId) } });
    upload.once("error", reject);
    upload.once("finish", () => resolve(upload.id));
    Readable.from([buffer]).pipe(upload);
  });
}

async function readResumeBytes(fileId) {
  const chunks = [];
  for await (const chunk of bucket().openDownloadStream(fileId)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// Best effort: a leftover file wastes space but never breaks anything.
async function deleteResumeFile(fileId) {
  if (!fileId) return;
  try {
    await bucket().delete(fileId);
  } catch (err) {
    if (!/FileNotFound/i.test(`${err.name} ${err.message}`)) console.error(`Could not delete resume file ${fileId}: ${err.message}`);
  }
}

// The user's resume with its bytes, or null. Handles both layouts: a stored file, or the old inline `data`.
async function loadResume(userId) {
  const User = require("../models/user");
  const user = await User.findById(userId).select("profile.resume").lean(); // `data` is select:false, so this is metadata only
  const resume = user?.profile?.resume;
  if (!resume) return null;
  if (resume.fileId) {
    try {
      return { ...resume, data: await readResumeBytes(resume.fileId) };
    } catch (err) {
      console.error(`Resume file ${resume.fileId} could not be read: ${err.message}`);
      return null;
    }
  }
  const legacy = await User.findById(userId).select("+profile.resume.data").lean();
  const inline = legacy?.profile?.resume?.data;
  if (!inline) return null;
  // lean() hands back a BSON Binary, not a Buffer.
  return { ...legacy.profile.resume, data: Buffer.isBuffer(inline) ? inline : Buffer.from(inline.read(0, inline.length())) };
}

module.exports = { storeResume, readResumeBytes, deleteResumeFile, loadResume };
