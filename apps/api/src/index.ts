import express from "express";
import cors from "cors";

// Local dev API. Mirrors the route surface of the deployed Netlify
// function (netlify/functions/api.mts) so local testing matches prod.
// If you add a new route, add it in BOTH files until we factor a
// shared mounter — easy to forget and a common source of drift.
import accountsRouter from "./routes/accounts.js";
import friendsRouter from "./routes/friends.js";
import transfersRouter from "./routes/transfers.js";
import queueRouter from "./routes/queue.js";
import storageRouter from "./routes/storage.js";
import waitlistRouter from "./routes/waitlist.js";
import presenceRouter from "./routes/presence.js";
import turnRouter from "./routes/turn.js";
import feedbackRouter from "./routes/feedback.js";
import earlyAccessRouter from "./routes/earlyaccess.js";
import contactRouter from "./routes/contact.js";
import flagsRouter from "./routes/flags.js";
import healthRouter from "./routes/health.js";
import appVersionRouter from "./routes/appversion.js";
import prewarmRouter from "./routes/prewarm.js";
import adminRouter from "./routes/admin.js";
import workspacesRouter from "./routes/workspaces.js";
import { correlationId } from "./middleware/correlationId.js";

const PORT = parseInt(process.env.API_PORT || "3001", 10);

const app = express();

// Same allow-list idea as the Worker (no *.netlify.app), plus local dev.
const ALLOWED_ORIGINS = [
  "https://projectvorp.com",
  "tauri://localhost",
  "https://tauri.localhost",
  "http://tauri.localhost",
];
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) cb(null, true);
    else cb(null, false);
  },
}));

// Register larger limits first so Express skips the 32kb default for them.
app.use(["/workspaces"], express.json({ limit: "15mb" }));
app.use(["/storage"], express.json({ limit: "1mb" }));
app.use(express.json({ limit: "32kb" }));
app.use(correlationId());

// Routes — match the production mount paths (no /api prefix locally).
// Retired (not mounted): groups, share, upload-links, /signal rooms.
app.use("/auth", accountsRouter);
app.use("/users", accountsRouter);
app.use("/friends", friendsRouter);
app.use("/transfers", transfersRouter);
app.use("/queue", queueRouter);
app.use("/storage", storageRouter);
app.use("/waitlist", waitlistRouter);
app.use("/presence", presenceRouter);
app.use("/turn", turnRouter);
app.use("/feedback", feedbackRouter);
app.use("/earlyaccess", earlyAccessRouter);
app.use("/contact", contactRouter);
app.use("/flags", flagsRouter);
app.use("/prewarm", prewarmRouter);
app.use("/admin", adminRouter);
app.use("/health", healthRouter);
app.use("/app-version", appVersionRouter);
app.use("/workspaces", workspacesRouter);

app.listen(PORT, () => {
  console.log(`VORP API running on http://localhost:${PORT}`);
});
