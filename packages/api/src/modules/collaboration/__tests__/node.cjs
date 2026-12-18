// Loopback-only fixture. Stub identity and resource data, run the actual
// Express router and storage in independent processes.
if (!process.send || !/^redis:\/\/127\.0\.0\.1:\d+$/.test(process.env.REDIS_URL)) process.exit(1);
const express = require("express");
const app = express();
function fixture(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, loaded: true, exports };
}
fixture("../../../middleware/auth.ts", {
  authMiddleware(req, _res, next) {
    req.auth = { tenantId: req.headers.tenant, userId: req.headers.user };
    next();
  },
});
fixture("../../../lib/db.ts", { prisma: { company: { findFirst: async ({ where }) => where.id === "co" ? { id: "co" } : null }, user: { findFirst: async ({ where }) => ({ id: where.id }) } } });
app.use(express.json());
app.use("/api/v1/collaboration", require("../router.ts").collaborationRouter);
app.use((err, _req, res, _next) => res.sendStatus(err.statusCode || 500));
const server = app.listen(0, "127.0.0.1", () => process.send(server.address().port));
process.on("disconnect", () => process.exit());
