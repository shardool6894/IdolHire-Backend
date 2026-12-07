const path = require("path");
const { HttpError } = require("../middleware/errorHandler");

const MAX_RESUME_BYTES = 5 * 1024 * 1024; // 5 MB, same limit the frontend shows

const MIME = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
};

// Decide the type from the file's bytes, never from its name or the Content-Type the client sent.
function detectResumeType(buf, originalName = "") {
  if (!buf || buf.length < 8) return null;
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  // DOCX is a zip. Entry names are stored uncompressed, so a real Word file contains this path.
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return buf.includes("word/document.xml") ? "docx" : null;
  }
  // Legacy .doc is an OLE container. Excel and PowerPoint use the same one, so also require the extension.
  const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  if (buf.subarray(0, 8).equals(OLE) && /\.doc$/i.test(originalName)) return "doc";
  return null;
}

// Safe ASCII name for storage and the Content-Disposition header. The extension comes from the detected type.
function safeFilename(originalName, ext) {
  const base = path
    .basename(String(originalName || ""), path.extname(String(originalName || "")))
    .replace(/[^\w.\- ]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${base || "resume"}.${ext}`;
}

// Takes multer's req.file. Returns the fields to store, or throws a 400.
function validateResumeUpload(file) {
  if (!file) throw new HttpError(400, "Choose a resume file to upload");
  if (file.size > MAX_RESUME_BYTES) throw new HttpError(413, "That file is larger than 5 MB");
  const ext = detectResumeType(file.buffer, file.originalname);
  if (!ext) throw new HttpError(400, "Upload a PDF, DOC or DOCX file");
  return {
    filename: safeFilename(file.originalname, ext),
    mimeType: MIME[ext],
    size: file.size,
    data: file.buffer, // the caller stores these bytes (services/resumeStore.js); only the metadata goes on the user
  };
}

// Streams a stored resume. PDFs open in the browser tab; Word files download.
function sendResume(res, resume) {
  const disposition = resume.mimeType === MIME.pdf ? "inline" : "attachment";
  res.set({
    "Content-Type": resume.mimeType,
    "Content-Length": String(resume.data.length),
    "Content-Disposition": `${disposition}; filename="${resume.filename}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(resume.data);
}

// Absolute URL for the frontend to link to. The frontend runs on another origin, so a relative
// path would point at the frontend host. Set API_PUBLIC_URL if a proxy hides the public host.
function apiUrl(req, pathname) {
  const base = (process.env.API_PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  return `${base}${pathname}`;
}

module.exports = { MAX_RESUME_BYTES, detectResumeType, safeFilename, validateResumeUpload, sendResume, apiUrl };
