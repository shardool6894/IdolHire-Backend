const CandidateProfile = require("../models/candidateProfile");
const { validateResumeUpload, sendResume, apiUrl } = require("../services/resume");

const LIMITS = { name: 100, headline: 120, location: 100, about: 600, skill: 40, skills: 20, roles: 20, schools: 10 };

class ValidationError extends Error {}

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
exports.getProfile = async (req, res, next) => {
  try {
    const profile = await CandidateProfile.findOne({ user: req.user._id });
    if (!profile) return res.json({ profile: CandidateProfile.emptyPublic(req.user) });

    const pub = profile.toPublic({ resumeUrl: ownResumeUrl(req) });
    // A profile created by uploading a resume first has no name yet: fall back to the account name.
    if (!pub.fullName) pub.fullName = req.user.name || "";
    res.json({ profile: pub });
  } catch (err) {
    next(err);
  }
};

// PUT /api/candidates/me/profile  { fullName, headline, location, about, skills, experience, education, links }
// Replaces the profile fields. The resume is managed separately and is never touched here.
exports.updateProfile = async (req, res, next) => {
  try {
    let fields;
    try {
      fields = cleanProfile(req.body);
    } catch (err) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }

    // Two first saves at once: the unique index rejects the second upsert, so retry once as an update.
    let profile;
    for (let attempt = 0; attempt < 2 && !profile; attempt++) {
      try {
        profile = await CandidateProfile.findOneAndUpdate(
          { user: req.user._id },
          { $set: fields },
          { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true }
        );
      } catch (err) {
        if (err.code !== 11000 || attempt === 1) throw err;
      }
    }

    // Recruiters see the account name in results, so keep it in step with the profile.
    if (req.user.name !== fields.fullName) {
      req.user.name = fields.fullName;
      await req.user.save();
    }

    res.json({ profile: profile.toPublic({ resumeUrl: ownResumeUrl(req) }) });
  } catch (err) {
    next(err);
  }
};

// POST /api/candidates/me/resume   multipart/form-data, field "resume"
exports.uploadResume = async (req, res, next) => {
  try {
    const checked = validateResumeUpload(req.file);
    if (checked.error) return res.status(400).json({ error: checked.error });

    const uploadedAt = new Date();
    const resume = { ...checked, uploadedAt };

    let profile;
    for (let attempt = 0; attempt < 2 && !profile; attempt++) {
      try {
        profile = await CandidateProfile.findOneAndUpdate(
          { user: req.user._id },
          { $set: { resume } },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
        );
      } catch (err) {
        if (err.code !== 11000 || attempt === 1) throw err;
      }
    }

    res.status(201).json({
      resume: { name: resume.filename, url: ownResumeUrl(req), size: resume.size, uploadedAt },
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/candidates/me/resume
exports.downloadResume = async (req, res, next) => {
  try {
    const profile = await CandidateProfile.findOne({ user: req.user._id }).select("+resume.data");
    if (!profile?.resume?.data) return res.status(404).json({ error: "No resume uploaded" });
    sendResume(res, profile.resume);
  } catch (err) {
    next(err);
  }
};

// DELETE /api/candidates/me/resume
exports.deleteResume = async (req, res, next) => {
  try {
    await CandidateProfile.updateOne({ user: req.user._id }, { $unset: { resume: 1 } });
    res.json({ message: "Resume removed" });
  } catch (err) {
    next(err);
  }
};

exports._internals = { cleanProfile, ValidationError };
