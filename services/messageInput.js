// Validation for message bodies. Pure (no database), so it is easy to test.

const LIMITS = { body: 1000, meetingCode: 200 };

const { HttpError } = require("../middleware/errorHandler");

// A 400 the error handler already knows how to answer.
class ValidationError extends HttpError {
  constructor(message) {
    super(400, message);
    this.name = "ValidationError";
  }
}

// Body values must be plain strings, otherwise operators like {"$gt": ""} could reach the database.
function text(value, label, max) {
  const v = value ?? "";
  if (typeof v !== "string") throw new ValidationError(`${label} must be text`);
  const t = v.trim();
  if (t.length > max) throw new ValidationError(`${label} must be ${max} characters or fewer`);
  return t;
}

// Returns exactly the fields we store, or throws a ValidationError.
//   allowCode  true for recruiters; a candidate's reply is text only.
function cleanMessage(input, { allowCode }) {
  const body = text(input?.body, "Message", LIMITS.body);
  const meetingCode = allowCode ? text(input?.meetingCode, "Meeting code", LIMITS.meetingCode) : "";

  if (!body && !meetingCode) {
    throw new ValidationError(allowCode ? "Write a message or add a meeting code" : "Write a message");
  }

  if (meetingCode) {
    // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
    if (/[\u0000-\u001f\u007f]/.test(meetingCode)) {
      throw new ValidationError("Meeting code can't contain line breaks");
    }
    // Candidates click these. A bare code ("abc-defg-hij", "123 4567 8901") is fine, but anything that
    // looks like a URL scheme (javascript:, data:, ...) has to be a plain http(s) link.
    if (/^[a-z][a-z0-9+.-]*:/i.test(meetingCode) && !/^https?:\/\//i.test(meetingCode)) {
      throw new ValidationError("Meeting links must start with https://");
    }
  }

  return { body, meetingCode };
}

module.exports = { LIMITS, ValidationError, cleanMessage };
