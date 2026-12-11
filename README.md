# Movement Control data

The local system stores people, requests, emergency status, and audit events in a JSON database on this computer. Admin's **Team management** view manages the saved people; adding a member generates a unique four-digit passcode. Single and bulk deletion remove access and release active assignments for automatic reassignment. Completed request history remains saved.

## Start locally

Run `npm run preview` in this directory and `npm run dev` in `../acpc-movement-frontend`. Open `http://localhost:5173`. The preview API listens on port 3002, and its data is saved in `preview-data.json` across restarts. The first run seeds temporary accounts: Admin `3404`, MC Volunteer `2613`, and Usher `2984`. Existing files are never reseeded.

For the separate original dataset, run `npm start` here (port 3001) and `npm run dev:live` in the frontend. That mode uses `data.json`. `DATA_FILE` and `PORT` can override the backend file and port when needed.

Stop the backend before copying its data file for a backup. Keep the file private: it contains the accounts' passcodes. Database changes use a temporary file and atomic replacement; browser state polling never reveals stored passcodes. Only newly generated codes are returned to Admin immediately after creation.

## Production startup

Use Node.js 24 and run `npm ci --omit=dev`, then `npm start`. The start command runs initialization before starting the API. `npm run init` performs initialization alone.

| Variable | Production value or purpose |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATA_FILE` | Required explicit path, such as `/app/data/database.json`, inside a persistent writable volume |
| `INITIAL_ADMIN_NAME` | Registered admin name, required only when the data file does not exist |
| `INITIAL_ADMIN_PASSCODE` | Exactly four digits, required only when the data file does not exist; leading zeroes are retained |
| `FRONTEND_DIR` | Directory containing the built frontend, such as `/app/frontend`; defaults to the sibling frontend's `dist` directory |
| `PORT` | API port; defaults to `3001` |
| `HOST` | Listening interface; defaults to `0.0.0.0` |
| `TRUST_PROXY` | `0` by default. Set `1` only behind exactly one trusted reverse proxy when direct client access to the API is blocked |

A fresh database contains only the configured admin, with no preview accounts or sample requests. Initialization exclusively creates a missing file and never overwrites an existing one. Changing or removing the initial admin environment variables after initialization does not change the saved account or passcode. Invalid initial configuration or an unreadable existing database stops startup with an error. Keep secrets in the deployment's private environment file, never in Git.

Run one backend process against each data file. Data persists in the file; login sessions and sign-in failure counters are process-local, so restarting signs users out. Back up the persistent volume with the backend stopped, and restore the complete database file before restarting. `data.json`, `preview-data.json`, the `data/` and `backups/` folders, environment files, and installed dependencies are excluded from new commits.

In production, ten failed sign-in attempts from the same IP block further sign-in attempts for fifteen minutes, with a `Retry-After` response header. Successful logins do not erase previous failures. The counter has a fixed memory bound. Forwarded IP headers are ignored by default; the deployment's Caddy overlay enables exactly one trusted proxy hop so separate clients do not all share the proxy's counter. Users sharing a public IP still share its limit. Do not enable proxy trust on a directly exposed API. The API closes on `SIGTERM`/`SIGINT`, allowing up to ten seconds for active connections to finish.
