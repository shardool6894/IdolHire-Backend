const mongoose = require("mongoose");

// One press of "Run" (or "Run sample tests") in the code editor, kept for the recruiter's coding export. These used to be
// an array inside the attempt, which grew the attempt document with every run. Here they are small documents that
// expire on their own (CODE_RUN_TTL_DAYS, default 180). Runs saved inside old attempts are still read by the export.
const codeRunSchema = new mongoose.Schema({
  attempt: { type: mongoose.Schema.Types.ObjectId, ref: "Attempt", required: true },
  stage: { type: Number, required: true },
  language: String,
  status: String,
  error: Boolean,
  exitCode: Number,
  timeMs: Number,
  output: { type: String, maxlength: 2000 },
  at: { type: Date, default: Date.now },
});

codeRunSchema.index({ attempt: 1, at: 1 });
codeRunSchema.index({ at: 1 }, { expireAfterSeconds: (Number(process.env.CODE_RUN_TTL_DAYS) || 180) * 86400 });

module.exports = mongoose.models.CodeRun || mongoose.model("CodeRun", codeRunSchema);
