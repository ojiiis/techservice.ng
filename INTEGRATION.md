# Central Admin · techservice.ng/admin

Cross-product control plane for TechService:

- **Traffic** on techservice.ng
- **Registered users** from school (enrollments), business (vendors), forms (users)
- **Business follow-ups** with call logs / outcomes / next follow-up (school-style CRM)
- Admins, activity log, dashboard

## Deploy steps

### 1. Database

```bash
mysql -u root -p -e "CREATE DATABASE IF NOT EXISTS doksummz_central CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
mysql -u root -p doksummz_central < schema.sql
```

Use the same MySQL user that can **SELECT** from:

| Product  | Database          |
|----------|-------------------|
| School   | `doksummz_school` |
| Forms    | `doksummz_form`   |
| Business | `doksummz_pos`    |
| Blog     | `doksummz_blog`   |

Grant example:

```sql
GRANT SELECT ON doksummz_school.* TO 'your_user'@'localhost';
GRANT SELECT ON doksummz_form.*   TO 'your_user'@'localhost';
GRANT SELECT ON doksummz_pos.*    TO 'your_user'@'localhost';
GRANT SELECT ON doksummz_blog.*   TO 'your_user'@'localhost';
GRANT ALL ON doksummz_central.*   TO 'your_user'@'localhost';
FLUSH PRIVILEGES;
```

### 2. Files on the techservice.ng host

Copy into the techservice project root (next to `index.mjs`):

```
admin.mjs
web/admin.html          # or public path — see register options
schema.sql              # already applied
```

Or keep the folder layout:

```
central-admin/
  admin.mjs
  schema.sql
  web/admin.html
```

and pass `adminHtmlPath` when registering.

### 3. Dependencies

```bash
npm install mysql2
```

(`express` is already present.)

### 4. Environment

```env
DB_HOST=localhost
DB_PORT=3306
DB_USER=your_user
DB_PASSWORD=secret
CENTRAL_DB_NAME=doksummz_central

# Cross-product (optional; defaults shown)
SCHOOL_DB_NAME=doksummz_school
FORM_DB_NAME=doksummz_form
POS_DB_NAME=doksummz_pos
BLOG_DB_NAME=doksummz_blog

ADMIN_USERNAME=admin
ADMIN_PASSWORD=ChangeMe123!
COOKIE_SECURE=true

SCHOOL_ADMIN_URL=https://school.techservice.ng/admin
FORM_URL=https://forms.techservice.ng
BUSINESS_URL=https://business.techservice.ng
```

### 5. Wire into `index.mjs`

```js
import express from "express";
import { ojs } from "ojs-loader";
import { seo } from "./seo.mjs";
import { registerCentralAdmin } from "./admin.mjs";  // or "./central-admin/admin.mjs"

const app = express();
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(express.static("public"));

// Register BEFORE your catch-all / location routes if any
registerCentralAdmin(app, {
  // adminHtmlPath: path.join(__dirname, "web/admin.html"),
});

// ... existing routes (/, /privacy-policy, state pages, etc.)
```

A ready-to-use patched `index.mjs` is in this folder as `index.patched.mjs`.

### 6. Login

Open **https://techservice.ng/admin**

Default: `admin` / `ChangeMe123!` (change immediately).

## Features map

| Nav item | Source |
|---------|--------|
| Dashboard | Central traffic + counts from school / pos / form / blog |
| Business follow-ups | `vendor_followups` + `vendor_notes` (syncs vendors from POS) |
| School enrollments | Read-only from `doksummz_school.enrollments` |
| Business vendors | Read-only from `doksummz_pos.vendors` |
| Form users | Read-only from `doksummz_form.users` |
| Traffic | Central `traffic` table (logged for public pages) |
| Activity log | Central admin actions |
| Admins | Central `admins` table |

School-specific ops (payments, cohorts, assign support) stay in **school admin**.  
This panel is the overview + business CRM + links into each product.

## Business follow-up outcomes

Same style as school:

`reached` · `no_answer` · `voicemail` · `callback` · `promised_pay` · `paid` · `not_interested` · `other`

Statuses: `new` → `contacted` → `demo` → `trial` → `active` / `churned` / `not_interested`
