// A recruiter's own question sheet: read the PDF, hand back its questions for review. Nothing is stored;
// the questions only become part of a test when the recruiter creates the assessment with them.
const multer = require("multer");
const { HttpError } = require("../middleware/errorHandler");
const aiService = require("../services/aiService");

const MAX_PDF_BYTES = 4 * 1024 * 1024; // the AI service's limit

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 0 },
}).single("file");

function receiveQuestionPdf(req, res, next) {
  upload(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") return next(new HttpError(413, "That file is larger than 4 MB"));
    console.warn("Question upload rejected:", err.message);
    next(new HttpError(400, "Upload one PDF file in the \"file\" field"));
  });
}

async function extractFromPdf(req, res) {
  const pdf = req.file?.buffer;
  if (!pdf) throw new HttpError(400, "Choose a PDF to upload");
  // Decided from the bytes, never from the file name or the Content-Type the client sent.
  const head = pdf.subarray(0, 4).toString("hex");
  const type = head === "25504446" ? "application/pdf" : head === "89504e47" ? "image/png" : head.startsWith("ffd8ff") ? "image/jpeg" : null;
  if (!type) throw new HttpError(400, "Upload a PDF, JPG or PNG");
  const result = await aiService.extractQuestions(pdf, type);
  if (!result.questions.length) throw new HttpError(400, "No questions were found in that file");
  res.json(result);
}

module.exports = { receiveQuestionPdf, extractFromPdf, MAX_PDF_BYTES };
