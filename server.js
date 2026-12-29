// Hashing and file reads share libuv's thread pool (default 4 threads); give it room before anything uses it.
process.env.UV_THREADPOOL_SIZE ||= "8";

require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const { errorHandler, HttpError } = require("./middleware/errorHandler");
const { requireObjectBody } = require("./middleware/validate");
const { originGuard } = require("./middleware/csrf");
const { startGradingSweeper } = require("./services/gradingSweeper");
const { startCacheBus } = require("./services/cacheBus");
const { gradeStageById } = require("./services/gradingService");
const { startCodingWorker, closeGradingQueue } = require("./services/gradingQueue");
const { warnIfUnshared } = require("./services/redis");
const { allowedOrigins: getAllowedOrigins, trustProxyHops } = require("./config/security");

const required = ["MONGODB_URI", "JWT_SECRET", "GOOGLE_CLIENT_ID", "CLIENT_ORIGIN"];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing required env vars: ${missing.join(", ")}`);
  process.exit(1);
}
if (process.env.JWT_SECRET.length < 32) {
  console.error("JWT_SECRET must be at least 32 characters.");
  process.exit(1);
}

// Routes are required after the env check because the auth controller reads env at load time.
const authRoutes = require("./routes/auth");
const questionSequenceRoutes = require("./routes/questionSequences");
const assessmentRoutes = require("./routes/assessments");
const attemptRoutes = require("./routes/attempts");
const sandboxRoutes = require("./routes/sandbox");
const candidateRoutes = require("./routes/candidates");
const talentRoutes = require("./routes/talent");
const adminRoutes = require("./routes/admin");

const PORT = process.env.PORT || 8000;
const isProd = process.env.NODE_ENV === "production";
// Browsers send origins without a trailing slash, so strip it from the env value.
const allowedOrigins = getAllowedOrigins();

const app = express();

// Behind a proxy/load balancer (Render, Railway, Nginx...) so rate limiting and
// secure cookies see the real client IP / protocol.
// TRUST_PROXY_HOPS = number of proxies in front of the API (1 Render/Railway, 2 Cloudflare + host).
const hops = trustProxyHops();
if (hops > 0) app.set("trust proxy", hops);

// ---------- middleware ----------
app.use(helmet());
// Name slow requests in the log so "it feels slow" can be traced to a route. SLOW_REQUEST_MS=0 turns it off.
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS ?? 500);
if (SLOW_REQUEST_MS > 0) {
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      if (ms >= SLOW_REQUEST_MS) console.warn(`slow request: ${req.method} ${req.originalUrl.split("?")[0]} -> ${res.statusCode} in ${Math.round(ms)} ms`);
    });
    next();
  });
}
app.use(
  cors({
    origin(origin, callback) {
      // No Origin header = same-origin request, curl, Postman, health checks: allow.
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      console.warn(`CORS blocked origin: ${origin} (allowed: ${allowedOrigins.join(", ")})`);
      callback(null, false); // omit CORS headers; the browser then blocks the response
    },
    credentials: true, // required for the auth cookie to be sent cross-origin
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Tab-Id"],
    maxAge: 600, // let browsers cache the preflight (the X-Tab-Id header makes every request preflighted)
  })
);
// CSRF: state-changing requests must come from one of our frontends (Origin/Referer check).
app.use(originGuard);
// 4000 characters of non-ASCII text can be ~12 KB once encoded, so 10kb was too tight for answers.
// A test with many scanned MCQs is a large body; only this route gets the bigger limit.
app.post("/api/assessments", express.json({ limit: "2mb" }));
app.use(express.json({ limit: "32kb" }));
// Express 5 leaves req.body undefined when a request has no JSON body; handlers destructure it.
app.use((req, res, next) => {
  req.body ??= {};
  next();
});
app.use(requireObjectBody);
app.use(cookieParser());

// ---------- routes ----------
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", db: mongoose.connection.readyState === 1 ? "connected" : "disconnected" });
});

// Readiness for a load balancer: 503 while the database is down or this instance is shutting down, so traffic
// moves to another instance. /api/health above stays a plain "process is up" check.
app.get("/api/ready", (req, res) => {
  const dbUp = mongoose.connection.readyState === 1;
  const ready = dbUp && !shuttingDown;
  res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not_ready", db: dbUp, shuttingDown });
});

app.use("/api/auth", authRoutes);
app.use("/api/question-sequences", questionSequenceRoutes);
app.use("/api/assessments", assessmentRoutes);
app.use("/api/attempts", attemptRoutes);
app.use("/api/sandbox", sandboxRoutes);
app.use("/api/candidates", candidateRoutes);
app.use("/api/talent", talentRoutes);
app.use("/api/admin", adminRoutes);

// ---------- 404 + error handling ----------
app.use((req, res, next) => next(new HttpError(404, "Not found")));
app.use(errorHandler);

// ---------- start ----------
let server;
let shuttingDown = false;

async function start() {
  try {
    // Connection pool per API process (mongoose default 100 max). Keep processes x MONGO_MAX_POOL_SIZE under the
    // database tier's connection limit (Atlas M0 allows 500, M10 1500).
    await mongoose.connect(process.env.MONGODB_URI, {
      // MONGO_AUTO_INDEX=false: don't build indexes at boot (a big collection stalls the first instance). Then run
      // `npm run sync-indexes` as a deploy step.
      ...(process.env.MONGO_AUTO_INDEX === "false" && { autoIndex: false }),
      ...(process.env.MONGO_MAX_POOL_SIZE && { maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE) }),
      ...(process.env.MONGO_MIN_POOL_SIZE && { minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE) }),
    });
    console.log("MongoDB connected");
    server = app.listen(PORT, () => console.log(`API running on http://localhost:${PORT}`));
    startGradingSweeper();
    startCodingWorker(gradeStageById).catch((err) => console.error(`Grading queue did not start: ${err.message}`));
    startCacheBus();
    warnIfUnshared();
  } catch (err) {
    console.error("Failed to start:", err.message);
    process.exit(1);
  }
}

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);
  // Keep-alive connections can hold server.close open forever: never wait longer than the timeout.
  setTimeout(() => {
    console.error(`Shutdown did not finish in ${SHUTDOWN_TIMEOUT_MS} ms, forcing exit.`);
    process.exit(exitCode || 1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
  try {
    if (server) {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections?.();
      });
    }
    await closeGradingQueue();
    await mongoose.connection.close();
  } catch (err) {
    console.error("Error during shutdown:", err);
    exitCode = exitCode || 1;
  }
  process.exit(exitCode);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
  shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  shutdown("uncaughtException", 1);
});

start();