// Usage:
//   npm run merge-profiles            -> merge candidateprofiles into users (safe to re-run), keep the old collection
//   npm run merge-profiles -- --drop  -> same, then drop `candidateprofiles` once everything verified
//
// What it does (works on the raw collections, so it doesn't depend on the old model):
//   1. Copies each candidate profile into its user document as `profile` (headline, location, about, skills,
//      experience, education, links, resume, updatedAt). The profile's fullName becomes `user.name` when the
//      user has no name yet; the user's own name wins otherwise.
//   2. Gives every user without a name one (the part of their email before the @), because name is now required.
//   3. Verifies every profile with a matching user landed, and only then (with --drop) removes the old collection.
require("dotenv").config();
const mongoose = require("mongoose");

const PROFILE_FIELDS = ["headline", "location", "about", "skills", "experience", "education", "links", "resume"];

// The `profile` subdocument for a user, built from an old candidateprofiles document.
function buildProfile(old) {
  const profile = {};
  for (const key of PROFILE_FIELDS) if (old[key] !== undefined) profile[key] = old[key];
  profile.updatedAt = old.updatedAt || old.createdAt || new Date();
  return profile;
}

const nameFromEmail = (email) => String(email || "user").split("@")[0].slice(0, 100) || "user";

async function main() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set");
  const drop = process.argv.includes("--drop");
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const users = db.collection("users");

  const hasOld = (await db.listCollections({ name: "candidateprofiles" }).toArray()).length > 0;
  let merged = 0;
  const orphans = [];

  if (hasOld) {
    const old = db.collection("candidateprofiles");
    for await (const doc of old.find()) {
      const user = await users.findOne({ _id: doc.user }, { projection: { name: 1 } });
      if (!user) {
        orphans.push(String(doc._id));
        continue;
      }
      const $set = { profile: buildProfile(doc) };
      if (!user.name?.trim() && doc.fullName?.trim()) $set.name = doc.fullName.trim();
      await users.updateOne({ _id: user._id }, { $set });
      merged++;
    }
  }

  // Name is required now: backfill anyone still missing one.
  let named = 0;
  for await (const u of users.find({ $or: [{ name: { $exists: false } }, { name: null }, { name: "" }] }, { projection: { email: 1 } })) {
    await users.updateOne({ _id: u._id }, { $set: { name: nameFromEmail(u.email) } });
    named++;
  }

  console.log(`Merged ${merged} profile(s) into users. Gave ${named} account(s) a name from their email.`);
  if (orphans.length) console.log(`Skipped ${orphans.length} profile(s) whose user no longer exists: ${orphans.join(", ")}`);

  if (hasOld) {
    const expected = (await db.collection("candidateprofiles").countDocuments()) - orphans.length;
    const actual = await users.countDocuments({ profile: { $exists: true } });
    const ok = actual >= expected;
    console.log(`Check: ${actual} user(s) have a profile, expected at least ${expected}: ${ok ? "OK" : "MISMATCH"}`);
    if (drop) {
      if (!ok) throw new Error("Not dropping candidateprofiles: the check above failed.");
      await db.collection("candidateprofiles").drop();
      console.log("Dropped the old candidateprofiles collection.");
    } else {
      console.log("The old candidateprofiles collection is untouched. Re-run with --drop once you've checked the app.");
    }
  } else {
    console.log("No candidateprofiles collection found (already merged or dropped).");
  }
  await mongoose.connection.close();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
module.exports = { buildProfile, nameFromEmail };
