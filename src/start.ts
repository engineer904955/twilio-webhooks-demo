// Local entry point: `npm start`. (On Vercel, src/server.ts's default export is the handler.)
import { createApp } from "./server.ts";
import { configProblems } from "./config.ts";

const { app, config, services } = createApp();
const server = app.listen(config.port, async () => {
  console.log(`\n  AI Receptionist demo → http://localhost:${config.port}`);
  console.log(`  Database: ${config.databaseUrl ? "Postgres (DATABASE_URL)" : `embedded Postgres in ${config.localDbPath}`}`);
  for (const p of configProblems(config)) console.log(`  ! ${p}`);
  console.log("  Testers enter their own Twilio + Anthropic keys on the setup screen.");
  console.log("  Real calls/texts need a public https URL (deploy, or a tunnel such as cloudflared).\n");
  await services(); // connect + create tables up front
});
const shutdown = () =>
  server.close(async () => {
    const s = await services();
    await s.jobs.idle();
    await s.store.close();
    process.exit(0);
  });
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
