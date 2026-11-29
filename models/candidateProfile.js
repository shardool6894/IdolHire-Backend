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

// The file itself lives in MongoDB (max 5 MB, well under the 16 MB document limit) so it works
// on hosts with ephemeral disks. `data` is not returned unless asked for with .select("+resume.data").
const resumeSchema = new mongoose.Schema(
  {
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    uploadedAt: { type: Date, required: true },
    data: { type: Buffer, required: true, select: false },
  },
  { _id: false }
);

// One profile per candidate. Recruiters only ever see the profile of a candidate who joined
// one of their assessments (see controllers/assessments.js).
const profileSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    fullName: { type: String, trim: true, maxlength: 100, default: "" },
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
  },
  { timestamps: true }
);

// Only these fields ever leave the server. `resumeUrl` differs for the candidate and the recruiter.
profileSchema.methods.toPublic = function ({ resumeUrl } = {}) {
  return {
    fullName: this.fullName,
    headline: this.headline,
    location: this.location,
    about: this.about,
    skills: [...this.skills],
    experience: this.experience.map((e) => ({
      title: e.title,
      company: e.company,
      period: e.period,
      description: e.description,
    })),
    education: this.education.map((e) => ({ degree: e.degree, school: e.school, year: e.year })),
    links: {
      linkedin: this.links?.linkedin ?? "",
      github: this.links?.github ?? "",
      portfolio: this.links?.portfolio ?? "",
    },
    resume: this.resume?.filename
      ? {
          name: this.resume.filename,
          url: resumeUrl,
          size: this.resume.size,
          uploadedAt: this.resume.uploadedAt,
        }
      : null,
    updatedAt: this.updatedAt,
  };
};

// What a candidate with no saved profile yet sees: blank, with their account name filled in.
profileSchema.statics.emptyPublic = function (user) {
  return {
    fullName: user.name || "",
    headline: "",
    location: "",
    about: "",
    skills: [],
    experience: [],
    education: [],
    links: { linkedin: "", github: "", portfolio: "" },
    resume: null,
    updatedAt: null,
  };
};

module.exports = mongoose.models.CandidateProfile || mongoose.model("CandidateProfile", profileSchema);
