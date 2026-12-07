// One-off: moves resumes stored inline in user documents (profile.resume.data) into GridFS, then drops the inline bytes.
// Safe to re-run (only touches users that still have inline data). Back up first if the data matters.
//
//   node scripts/migrateResumesToGridFS.js --dry-run     list what would move
//   node scripts/migrateResumesToGridFS.js               move it
//
// Free space: MongoDB keeps freed space for reuse. To give it back to the OS run `compact` on the users collection
// (self-hosted) or let Atlas shrink storage on its own schedule.
require("dotenv").config();
const mongoose = require("mongoose");
const { Readable } = require("node:stream");

const dry = process.argv.includes("--dry-run");

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const users = mongoose.connection.db.collection("users");
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "resumes" });
  const cursor = users.find({ "profile.resume.data": { $exists: true }, "profile.resume.fileId": { $exists: false } });
  let moved = 0;
  let bytes = 0;
  for await (const user of cursor) {
    const { filename, data } = user.profile.resume;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.read(0, data.length())); // BSON Binary -> Buffer
    bytes += buf.length;
    if (dry) {
      console.log(`would move ${filename} (${buf.length} bytes) of ${user._id}`);
      continue;
    }
    const upload = bucket.openUploadStream(filename, { metadata: { user: String(user._id) } });
    await new Promise((resolve, reject) => Readable.from([buf]).pipe(upload).once("finish", resolve).once("error", reject));
    const res = await users.updateOne(
      { _id: user._id, "profile.resume.fileId": { $exists: false } },
      { $set: { "profile.resume.fileId": upload.id }, $unset: { "profile.resume.data": "" } }
    );
    if (!res.modifiedCount) await bucket.delete(upload.id); // changed under us: keep the newer state
    else moved++;
  }
  console.log(dry ? `dry run: ${bytes} bytes would move` : `moved ${moved} resume(s), ${bytes} bytes`);
  await mongoose.disconnect();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
