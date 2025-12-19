# FraudOps (Demo)

Minimal demo project for FraudOps flows: authentication, role-based routing, and placeholder dashboards.

Structure:

- `backend/` : Express backend with `/auth/login` (JWT), and example endpoints `/cases`, `/metrics`, `/reports`.
- `frontend/` : Static frontend (login page, modules for ADMIN, ANALYST, SUPERVISOR, VIEWER).

Quick start (Windows PowerShell):

1. Start backend

```powershell
cd "...\fraudops\backend"
npm install
npm start
```

2. Initialize the database (only first time or to reseed demo users)

```powershell
cd "...\fraudops\backend"
npm run init-db
```

3. Start backend (if not running)

```powershell
npm start
```

2. Open the frontend in a browser via the backend server:

Open `http://localhost:3005/index.html` in your browser. (The backend serves the frontend statically.)

Test users (username/password):

- `admin` / `admin` (ADMIN)
- `analyst` / `analyst` (ANALYST)
- `supervisor` / `supervisor` (SUPERVISOR)
- `viewer` / `viewer` (VIEWER)

Notes & next steps:
- `.env` exists at `backend/.env` for `JWT_SECRET`. You can change it and restart the server.
- The backend stores demo users in `backend/data.sqlite3` (created with `npm run init-db`). Passwords are now hashed using `bcryptjs` when seeding the DB. The login credentials remain the same for testing: `admin/admin`, `analyst/analyst`, `supervisor/supervisor`, `viewer/viewer`.
