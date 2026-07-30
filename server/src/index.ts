import express from 'express';
import { env } from './env.js';
import { migrate } from './db.js';
import { api } from './routes.js';

const app = express();

app.use(express.json({ limit: '1mb' }));

// Applied on boot so a fresh database — or a new instance pointed at an existing
// one — is usable without a separate migration step.
await migrate();

// No CORS middleware: in dev the Angular dev server proxies /api/* to this process,
// so the browser only ever talks to its own origin.
app.use('/api', api);

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.listen(env.port, () => {
  console.log(`[server] listening on http://localhost:${env.port}`);
  console.log(`[server] generated apps: ${env.projectsDir}`);
});
