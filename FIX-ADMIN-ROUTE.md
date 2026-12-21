# Fix: techservice.ng/admin still shows homepage

## Cause

In `index.mjs` this route matches **every** single-segment path:

```js
app.get("/:location", (req, res) => {
  const slug = (req.params.location || "").toLowerCase();
  const isValid = seo.allNigeriaStates.includes(slug);
  // if slug is NOT a state → still renders homepage (isHome: true)
  ...
});
```

So `/admin` is treated as an unknown “location” and the **homepage HTML** is returned.

That only happens when either:

1. `registerCentralAdmin(app)` was **not** added to the live `index.mjs`, or  
2. Admin is registered but the process was **not restarted**, or  
3. `admin.mjs` failed to load (import/crash) and the host fell back to an old build.

## Fix (do all three)

### 1. Confirm live `index.mjs` has the admin mount

Near the top, after creating `app`:

```js
import { registerCentralAdmin } from "./admin.mjs";

const app = express();
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(express.static("public"));

// MUST run before app.get("/:location", ...)
registerCentralAdmin(app);
```

Files that must exist next to `index.mjs`:

- `admin.mjs`
- `web/admin.html`  (default path used by `admin.mjs`)

If `admin.html` lives elsewhere:

```js
import path from "node:path";
import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

registerCentralAdmin(app, {
  adminHtmlPath: path.join(__dirname, "web", "admin.html")
});
```

### 2. Guard the location route (safety net)

Replace the start of `app.get("/:location", ...)` with:

```js
app.get("/:location", (req, res) => {
  const slug = (req.params.location || "").toLowerCase();
  const reserved = new Set(["admin", "api", "assets", "health", "sample"]);
  if (reserved.has(slug)) {
    return res.status(404).send(ojs.get("web/404.shtml"));
  }
  const isValid = seo.allNigeriaStates.includes(slug);
  // ... rest unchanged
```

With `registerCentralAdmin` registered **above** this route, `/admin` is handled by admin and never reaches here. The guard only protects against mis-ordering.

### 3. Restart Node

cPanel / Passenger / PM2 examples:

```bash
# Passenger
mkdir -p tmp && touch tmp/restart.txt

# or
pkill -f "node.*index" ; npm start

# PM2
pm2 restart techservice
```

### 4. Quick checks

```bash
# Is admin.mjs present?
ls -la admin.mjs web/admin.html

# Does the running file import admin?
grep -n "registerCentralAdmin\|admin.mjs" index.mjs

# After restart, API should not be HTML homepage:
curl -sI https://techservice.ng/admin
# Expect: content-type text/html, and body should contain "Central Admin" not the marketing hero

curl -s https://techservice.ng/admin | head -c 400
```

If `curl` still returns the marketing homepage, the server is still running **old** `index.mjs` (restart failed or wrong app root).

### 5. DB env (after the page loads)

Once `/admin` shows the login card, set:

```env
DB_HOST=localhost
DB_USER=...
DB_PASSWORD=...
CENTRAL_DB_NAME=doksummz_central
```

Login only needs the central DB; cross-product counts need SELECT on school/form/pos DBs.
