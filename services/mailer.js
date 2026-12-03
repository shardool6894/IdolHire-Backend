// Mail helper. Set SMTP_URL (and install nodemailer) to send real mail; until then the message is only
// printed to the console, and only outside production so reset links never end up in production logs.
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
  if (process.env.NODE_ENV === "production") {
    console.error("Mail not sent: SMTP_URL is not configured.");
    return;
  }
  console.log(`\n[mail:dev] To: ${to}\n[mail:dev] Subject: ${subject}\n${text}\n`);
}

module.exports = { sendMail };
