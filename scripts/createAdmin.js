// Usage: ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='long password' npm run create-admin
require("dotenv").config();
const mongoose = require("mongoose");
const User = require("../models/user");
const { hashPassword } = require("../services/password");

(async () => {
  const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "";
  if (!email || password.length < 12 || password.length > 72) throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD (12-72 characters).");
  await mongoose.connect(process.env.MONGODB_URI);
  // Never converts an existing account: use an email that isn't registered yet.
  if (await User.exists({ email })) throw new Error("That email already has an account.");
  await User.create({ email, name: "Admin", role: "admin", authProvider: "local", passwordHash: await hashPassword(password, "admin") });
  console.log(`Admin created: ${email}`);
})()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
