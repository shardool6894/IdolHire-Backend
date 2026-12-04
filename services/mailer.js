// Mail helper. Set SMTP_URL to send real mail. Outside production, with no SMTP_URL, the message is only
// printed to the console. In production a missing SMTP_URL is an error: mail is never silently dropped.
const isProduction = () => process.env.NODE_ENV === "production";

// True when sendMail can deliver (or, in development, print) a message.
const isConfigured = () => Boolean(process.env.SMTP_URL) || !isProduction();

async function sendMail({ to, subject, text, html }) {
  if (process.env.SMTP_URL) {
    let nodemailer;
    try {
      nodemailer = require("nodemailer");
    } catch {
      throw new Error("SMTP_URL is set but nodemailer is not installed (npm i nodemailer)");
    }
    const transport = nodemailer.createTransport(process.env.SMTP_URL);
    return transport.sendMail({ from: process.env.MAIL_FROM || "IdolHire <no-reply@localhost>", to, subject, text, html });
  }
  if (isProduction()) throw new Error("SMTP_URL is not configured: cannot send mail in production");
  console.log(`\n[mail:dev] To: ${to}\n[mail:dev] Subject: ${subject}\n${text}\n`);
}

module.exports = { sendMail, isConfigured };
