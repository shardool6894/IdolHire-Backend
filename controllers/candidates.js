const User = require("../models/user");
const { validateResumeUpload, sendResume, apiUrl } = require("../services/resume");
const { storeResume, deleteResumeFile, loadResume } = require("../services/resumeStore");
const { HttpError } = require("../middleware/errorHandler");

const LIMITS = { name: 100, headline: 120, location: 100, about: 600, skill: 40, skills: 20, roles: 20, schools: 10 };

const { ValidationError } = require("../services/messageInput");

const isString = (v) => typeof v === "string";
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Body values must be plain strings and objects, otherwise operators like {"$gt": ""} could reach the database.
function str(value, label, max, { required = false } = {}) {
  const v = value ?? "";
  if (!isString(v)) throw new ValidationError(`${label} must be text`);
  const t = v.trim();
  if (required && !t) throw new ValidationError(`${label} is required`);
  if (t.length > max) throw new ValidationError(`${label} must be ${max} characters or fewer`);
  return t;
}

// Only http(s) links. Recruiters click these, so javascript: and data: URLs are rejected.
function link(value, label) {
  const t = str(value, label, 300);
  if (!t) return "";
  let url;
  try {
    url = new URL(t);
  } catch {
    throw new ValidationError(`${label} must be a full link starting with https://`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError(`${label} must be a full link starting with https://`);
  }
  return t;
}

function list(value, label, max) {
  const v = value ?? [];
  if (!Array.isArray(v)) throw new ValidationError(`${label} must be a list`);
  if (v.length > max) throw new ValidationError(`${label} can have at most ${max} entries`);
  return v;
}

// Turns the request body into exactly the fields we store, or throws a ValidationError.
function cleanProfile(body) {
  const fullName = str(body.fullName, "Full name", LIMITS.name, { required: true });
  const headline = str(body.headline, "Headline", LIMITS.headline);
  const location = str(body.location, "Location", LIMITS.location);
  const about = str(body.about, "Summary", LIMITS.about);

  const seen = new Set();
  const skills = [];
  for (const raw of list(body.skills, "Skills", LIMITS.skills * 5)) {
    const skill = str(raw, "Each skill", LIMITS.skill);
    if (skill && !seen.has(skill.toLowerCase())) {
      seen.add(skill.toLowerCase());
      skills.push(skill);
    }
  }
  if (skills.length > LIMITS.skills) {
    throw new ValidationError(`Add at most ${LIMITS.skills} skills`);
  }

  const experience = list(body.experience, "Experience", LIMITS.roles).map((item) => {
    if (!isObject(item)) throw new ValidationError("Experience entries are invalid");
    const role = {
      title: str(item.title, "Job title", 100),
      company: str(item.company, "Company", 100),
      period: str(item.period, "Dates", 60),
      description: str(item.description, "Role description", 500),
    };
    if (!role.title || !role.company) throw new ValidationError("Each role needs a job title and a company");
    return role;
  });

  const education = list(body.education, "Education", LIMITS.schools).map((item) => {
    if (!isObject(item)) throw new ValidationError("Education entries are invalid");
    const school = {
      degree: str(item.degree, "Degree", 100),
      school: str(item.school, "School", 100),
      year: str(item.year, "Year", 4),
    };
    if (!school.degree || !school.school) throw new ValidationError("Each school needs a degree and a school name");
    if (school.year && !/^\d{4}$/.test(school.year)) throw new ValidationError("Year must be four digits, like 2024");
    return school;
  });

  const rawLinks = body.links ?? {};
  if (!isObject(rawLinks)) throw new ValidationError("Links are invalid");
  const links = {
    linkedin: link(rawLinks.linkedin, "LinkedIn link"),
    github: link(rawLinks.github, "GitHub link"),
    portfolio: link(rawLinks.portfolio, "Portfolio link"),
  };

  return { fullName, headline, location, about, skills, experience, education, links };
}

const ownResumeUrl = (req) => apiUrl(req, "/api/candidates/me/resume");

// ---------- controllers (candidate only) ----------

// GET /api/candidates/me/profile
exports.getProfile = async (req, res) => {
  // The profile is part of the user document, which requireAuth already loaded.
  res.json({ profile: req.user.profileToPublic({ resumeUrl: ownResumeUrl(req) }) });
};

// PUT /api/candidates/me/profile  { fullName, headline, location, about, skills, experience, education, links }
// Replaces the profile fields. The resume is managed separately and is never touched here.
exports.updateProfile = async (req, res) => {
  const fields = cleanProfile(req.body);

  // The name is the account's name (one place, shown to recruiters everywhere); the rest is the profile.
  // Dotted paths so the resume, which is managed separately, is never touched.
  const { fullName, ...rest } = fields;
  const $set = { name: fullName, "profile.updatedAt": new Date() };
  for (const [key, value] of Object.entries(rest)) $set[`profile.${key}`] = value;

  const user = await User.findByIdAndUpdate(req.user._id, { $set }, { returnDocument: "after", runValidators: true });
  res.json({ profile: user.profileToPublic({ resumeUrl: ownResumeUrl(req) }) });
};

// POST /api/candidates/me/resume   multipart/form-data, field "resume"
exports.uploadResume = async (req, res) => {
  const { data, ...checked } = validateResumeUpload(req.file);

  const uploadedAt = new Date();
  const fileId = await storeResume(data, { filename: checked.filename, userId: req.user._id });
  const resume = { ...checked, uploadedAt, fileId };

  let previous;
  try {
    previous = await User.findOneAndUpdate(
      { _id: req.user._id },
      { $set: { "profile.resume": resume, "profile.updatedAt": uploadedAt } },
      { returnDocument: "before", projection: "profile.resume.fileId" }
    ).lean();
  } catch (err) {
    await deleteResumeFile(fileId); // don't leave an unreferenced file behind
    throw err;
  }
  await deleteResumeFile(previous?.profile?.resume?.fileId); // the file this upload replaced

  res.status(201).json({
    resume: { name: resume.filename, url: ownResumeUrl(req), size: resume.size, uploadedAt },
  });
};

// GET /api/candidates/me/resume
exports.downloadResume = async (req, res) => {
  const resume = await loadResume(req.user._id);
  if (!resume) throw new HttpError(404, "No resume uploaded");
  sendResume(res, resume);
};

// DELETE /api/candidates/me/resume
exports.deleteResume = async (req, res) => {
  const previous = await User.findOneAndUpdate(
    { _id: req.user._id },
    { $unset: { "profile.resume": 1 }, $set: { "profile.updatedAt": new Date() } },
    { returnDocument: "before", projection: "profile.resume.fileId" }
  ).lean();
  await deleteResumeFile(previous?.profile?.resume?.fileId);
  res.json({ message: "Resume removed" });
};

exports._internals = { cleanProfile, ValidationError };
