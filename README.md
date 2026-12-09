# Movement Control data

The local system stores people, requests, emergency status, and audit events in a JSON database on this computer. Admin's **Team management** view manages the saved people; adding a member generates a unique four-digit passcode. Single and bulk deletion remove access and release active assignments for automatic reassignment. Completed request history remains saved.

## Start locally

Run `npm run preview` in this directory and `npm run dev` in `../acpc-movement-frontend`. Open `http://localhost:5173`. The preview API listens on port 3002, and its data is saved in `preview-data.json` across restarts. The first run seeds temporary accounts: Admin `3404`, MC Volunteer `2613`, and Usher `2984`. Existing files are never reseeded.

For the separate original dataset, run `npm start` here (port 3001) and `npm run dev:live` in the frontend. That mode uses `data.json`. `DATA_FILE` and `PORT` can override the backend file and port when needed.

Stop the backend before copying its data file for a backup. Keep the file private: it contains the accounts' passcodes. Database changes use a temporary file and atomic replacement; browser state polling never reveals stored passcodes. Only newly generated codes are returned to Admin immediately after creation.
