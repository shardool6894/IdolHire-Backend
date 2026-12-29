const mongoose = require("mongoose");

const experienceSchema = new mongoose.Schema(
  {
    title: { type: String, trim: true, maxlength: 100, default: "" },
    company: { type: String, trim: true, maxlength: 100, default: "" },
    period: { type: String, trim: true, maxlength: 60, default: "" },
    description: { type: String, trim: true, maxlength: 500, default: "" },
  },
  { _id: false }
);

const educationSchema = new mongoose.Schema(
  {
    degree: { type: String, trim: true, maxlength: 100, default: "" },
    school: { type: String, trim: true, maxlength: 100, default: "" },
    year: { type: String, trim: true, maxlength: 4, default: "" },
  },
  { _id: false }
);

// The file itself lives in GridFS inside MongoDB (see services/resumeStore.js), so it works on hosts with
// ephemeral disks without bloating the user document.
const resumeSchema = new mongoose.Schema(
  {
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    uploadedAt: { type: Date, required: true },
    fileId: { type: mongoose.Schema.Types.ObjectId }, // the file in GridFS (services/resumeStore.js)
    data: { type: Buffer, select: false }, // legacy: bytes stored inline before GridFS; scripts/migrateResumesToGridFS.js moves them
  },
  { _id: false }
);

// A candidate's profile lives inside their user document (one `users` collection, no separate profiles
// collection). Only candidates ever get one. The name is NOT stored here: `user.name` is the single
// source. Recruiters only ever see the profile of a candidate who joined one of their assessments.
const profileSchema = new mongoose.Schema(
  {
    headline: { type: String, trim: true, maxlength: 120, default: "" },
    location: { type: String, trim: true, maxlength: 100, default: "" },
    about: { type: String, trim: true, maxlength: 600, default: "" },
    skills: { type: [String], default: [] },
    experience: { type: [experienceSchema], default: [] },
    education: { type: [educationSchema], default: [] },
    links: {
      linkedin: { type: String, trim: true, maxlength: 300, default: "" },
      github: { type: String, trim: true, maxlength: 300, default: "" },
      portfolio: { type: String, trim: true, maxlength: 300, default: "" },
    },
    resume: { type: resumeSchema },
    updatedAt: { type: Date }, // set by the controllers whenever the profile or resume changes
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    // Not returned by default; use .select("+passwordHash") when you need it.
    passwordHash: { type: String, select: false },
    googleId: { type: String, unique: true, sparse: true },
    // Required for every account (asked at registration). Run scripts/mergeProfilesIntoUsers.js once
    // to backfill accounts created before this was required.
    name: { type: String, required: true, trim: true, maxlength: 100 },
    avatar: { type: String },
    role: { type: String, enum: ["recruiter", "candidate", "admin"], required: true },
    // Recruiters only: an admin must approve a new account. Absent = created before approval existed (allowed).
    recruiterStatus: { type: String, enum: ["pending", "approved", "rejected"] },
    authProvider: { type: String, enum: ["local", "google"], required: true },
    // Candidates only. Absent until they save their profile or upload a resume.
    profile: { type: profileSchema, default: undefined },
    // Candidates may only have one live session. `id` is embedded in the JWT; `lastSeenAt` is bumped on
    // every authenticated request/heartbeat. A session with no activity for a while is considered dead.
    session: {
      id: { type: String },
      lastSeenAt: { type: Date },
      loggedInAt: { type: Date },
      tab: { type: String }, // id of the one browser tab that may use this session (X-Tab-Id)
    },
    // Recruiters may be signed in on several devices: each live login has an id (embedded in its JWT).
    // A token whose id isn't listed here is rejected, so logout / password change / Google linking
    // revoke tokens immediately by removing entries. Capped at 10 (oldest dropped).
    recruiterSessions: {
      type: [{ _id: false, id: { type: String, required: true }, createdAt: { type: Date, default: Date.now } }],
      default: [],
    },
  },
  { timestamps: true }
);

// Every new recruiter starts unapproved, however the account is created.
userSchema.pre("validate", function () {
  if (this.isNew && this.role === "recruiter" && !this.recruiterStatus) this.recruiterStatus = "pending";
});

// Only these fields ever leave the server.
userSchema.methods.toPublic = function () {
  return {
    id: this._id,
    email: this.email,
    name: this.name,
    avatar: this.avatar,
    role: this.role,
    ...(this.role === "recruiter" && { recruiterStatus: this.recruiterStatus || "approved" }),
  };
};

// The profile as the API shows it. Works with or without a saved profile (blank fields then), so callers
// don't need a separate "empty profile" case. `resumeUrl` differs for the candidate and the recruiter.
// `resume.data` is never read here (it is only loaded with .select("+profile.resume.data")).
userSchema.methods.profileToPublic = function ({ resumeUrl } = {}) {
  const p = this.profile;
  return {
    fullName: this.name || "",
    headline: p?.headline ?? "",
    location: p?.location ?? "",
    about: p?.about ?? "",
    skills: [...(p?.skills ?? [])],
    experience: (p?.experience ?? []).map((e) => ({
      title: e.title,
      company: e.company,
      period: e.period,
      description: e.description,
    })),
    education: (p?.education ?? []).map((e) => ({ degree: e.degree, school: e.school, year: e.year })),
    links: {
      linkedin: p?.links?.linkedin ?? "",
      github: p?.links?.github ?? "",
      portfolio: p?.links?.portfolio ?? "",
    },
    resume: p?.resume?.filename
      ? { name: p.resume.filename, url: resumeUrl, size: p.resume.size, uploadedAt: p.resume.uploadedAt }
      : null,
    updatedAt: p?.updatedAt ?? null,
  };
};

module.exports = mongoose.models.User || mongoose.model("User", userSchema);
