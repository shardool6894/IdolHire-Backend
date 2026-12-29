// Admin only: approve or revoke recruiter accounts.
const express = require("express");
const User = require("../models/user");
const { HttpError } = require("../middleware/errorHandler");
const { validateIdParams } = require("../middleware/validate");
const { requireAuth, requireRole, invalidateUser } = require("../middleware/auth");

const router = express.Router();
validateIdParams(router, "userId");
router.use(requireAuth, requireRole("admin"));

router.get("/recruiters", async (req, res) => {
  const rows = await User.find({ role: "recruiter" }).select("name email recruiterStatus createdAt").sort({ createdAt: -1 }).limit(500).lean();
  res.json({
    recruiters: rows.map((u) => ({ id: u._id, name: u.name, email: u.email, status: u.recruiterStatus || "approved" })),
  });
});

router.post("/recruiters/:userId/status", async (req, res) => {
  const { status } = req.body;
  if (!["approved", "rejected"].includes(status)) throw new HttpError(400, "Status must be approved or rejected");
  const result = await User.updateOne({ _id: req.params.userId, role: "recruiter" }, { $set: { recruiterStatus: status } });
  if (!result.matchedCount) throw new HttpError(404, "Recruiter not found");
  invalidateUser(req.params.userId); // takes effect on their next request
  res.json({ status });
});

module.exports = router;
