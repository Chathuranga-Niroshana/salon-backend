# Attendance rollout

Attendance is scoped to the existing salon and its branches. Employee actions use `/api/v1/employees/me/attendance`; management uses `/api/v1/admin/attendance`. The OpenAPI document at `/api/v1/openapi.json` includes request/response schemas and authorization requirements.

## Deployment order

1. Use a MongoDB replica set in production. Local development may use standalone MongoDB through the project's explicitly non-atomic development fallback. Attendance writes and audit records remain transactional in production. Back up existing data before enabling new unique indexes.
2. Install backend and admin frontend dependencies. Build both applications. Apply indexes with `npm run db:indexes` (or `npm run db:indexes:dev`). Resolve any existing duplicate employee/branch/date records first.
3. Run `npm run attendance:grant-admin` (or `npm run attendance:grant-admin:prod` after building). If exactly one eligible full-access administrator exists, the script selects it safely. If multiple eligible administrators exist, set `ATTENDANCE_GRANT_ADMIN_EMAIL` explicitly. The script refuses accounts lacking every pre-existing permission or all-branch scope. Remove the variable afterward.
4. Start the existing `worker:operations` process, which includes missed-shift/leave materialization. `worker:attendance` is available if running workers separately. On startup it backfills up to 31 days; thereafter it processes today and yesterday each minute.
5. In the Admin Attendance workspace, grant `view_own_attendance` to employees who should use the feature. Grant management, approval, export, settings and device permissions only as needed. Configure each branch's coordinates, geofence, GPS accuracy and policy; attendance remains disabled until enabled. Enter scheduled shifts and approved leave through the existing scheduling UI.
6. An employee opens My Attendance and enrolls their browser. An authorized administrator approves the pending device if the branch requires approval. The employee then requests a fresh GPS reading, reviews the map and confirms check-in/out.

Use HTTPS for production browser geolocation and set `AUTH_COOKIE_SECURE=true` with the intended `CORS_ORIGIN`. `localhost` may be used for development. OpenStreetMap tiles need client network access; no map API key is required. The server independently validates coordinates and uses server time and `TZ` for attendance dates and shift calculations. Device IDs and GPS are evidence, not infallible identity proof. Keep browser content security and XSS protections in place because browser device credentials are stored locally.

Exports support CSV and XLSX. Matrix export always covers the calendar month containing `from`. The server escapes spreadsheet formula prefixes in user-supplied cells. If an attendance action gets a transient response, retry with the same `Idempotency-Key` and unchanged payload.

No automated tests were created or run for this task, as requested. Before production release, perform device/browser QA, geofence edge cases, permission-scope review and dependency vulnerability remediation.
