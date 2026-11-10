# Moving employee files from MongoDB to Cloudflare R2

Files used to be stored inside MongoDB (`EmployeeFiles.Data`). The server now has two modes, chosen by whether
the `R2_*` variables are set:

- **Not set (staying in MongoDB):** everything works as before, new uploads are stored inside MongoDB, and the
  query, index, size-limit and bug fixes still apply. The 512 MB quota is still the ceiling.
- **Set (object storage):** new uploads go to R2 (or another S3-compatible store) and MongoDB keeps only
  metadata. Files already in MongoDB keep working until you migrate them with `scripts/migrate-files-to-r2.js`.

You can switch from the first mode to the second at any time; files uploaded in the meantime are migrated too.

## 1. One-time Cloudflare setup

1. Cloudflare dashboard → **R2 Object Storage** → create a bucket (e.g. `offer-kts-files`). Keep it **private**.
2. R2 → **Manage API tokens** → **Create API token** → permission **Object Read & Write**, scoped to that bucket.
   Copy the Access Key ID and Secret Access Key (shown once).
3. Your **Account ID** is on the R2 overview page.
4. Add to `backend/.env` (see `.env.example`) **and** to the environment variables of your Render service:

```
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=offer-kts-files
```

Optional: `MAX_UPLOAD_MB=5` (default 5). Uploads above it are rejected with HTTP 413.

### Not using Cloudflare? (no card option)

The storage code speaks the standard S3 API, so any S3-compatible store works. Leave `R2_ACCOUNT_ID` out and set
`R2_ENDPOINT`, `R2_REGION`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` instead (the `R2_` prefix is
just the variable name). Nothing else changes: same migration, same steps.

**Supabase Storage** (free plan: 1 GB storage, 50 MB max file, 5 GB egress; free projects are paused after
1 week of inactivity, which would make files unavailable until you resume the project):

1. Create a project, then Storage -> **New bucket** (name it e.g. `offer-kts-files`, keep it **private**).
2. Storage -> **S3 Connection** (or Storage settings): copy the **endpoint** and **region**, and generate an
   **S3 access key** pair. These keys have full access to every bucket in the project, so treat them like a password.
3. `.env`:
   ```
   R2_ENDPOINT=https://<project-ref>.storage.supabase.co/storage/v1/s3
   R2_REGION=<region shown on that page>
   R2_ACCESS_KEY_ID=...
   R2_SECRET_ACCESS_KEY=...
   R2_BUCKET=offer-kts-files
   ```

**Backblaze B2** (10 GB free storage per their pricing page): create a private bucket and an application key
limited to it; the bucket page shows its S3 endpoint and region. Check at signup whether a card is requested.

## 2. Run the migration (PowerShell)

```powershell
cd "C:\Users\Akhil B\Desktop\offer-kts\backend"
npm install                                   # installs @aws-sdk/client-s3

# 0. Numbers before (read-only)
npm run audit:storage

# 1. Dry run — reads only, writes nothing anywhere
node scripts/migrate-files-to-r2.js

# 2. Try ONE file first: backup -> upload -> verify -> record key
node scripts/migrate-files-to-r2.js --execute --limit 1

# 3. Migrate the rest (safe to re-run; finished files are skipped)
node scripts/migrate-files-to-r2.js --execute

# 4. Verify (deep = downloads every file from R2 and compares sha256)
node scripts/migrate-files-to-r2.js --verify --deep
```

`--execute` never deletes anything. It writes a backup to `backend\backups\EmployeeFiles\`
(one `<id>.pdf` per file, `manifest.json`, and a `metadata-<time>.json` snapshot) before the first upload.
That folder holds employee documents: keep it private, it is already in `.gitignore`.

Recommended order: set the R2 variables on Render -> deploy the new code -> run steps 1-4 -> open a few
files in the app -> only then step 5.

## 3. Reclaim the space (the only destructive step)

```powershell
node scripts/migrate-files-to-r2.js --purge
```

It first re-checks every file (R2 copy re-downloaded and compared by sha256, local backup file compared),
and changes nothing if any check fails. Then it asks you to type `DELETE LOCAL BLOBS`. After that the
inline `Data` is removed from the migrated documents. Copies remain in R2 and in `backups\`.

## 4. Checklist: did Atlas storage drop?

- [ ] `npm run audit:storage` after the purge: "blobs inside MongoDB" is `0`, and "counted" (dataSize + indexSize) is far below the first run.
- [ ] Atlas -> your cluster -> **Collections** tab -> `EmployeeFiles`: data size is a few KB, average document a few hundred bytes (it was ~1 MB per file).
- [ ] Atlas cluster card / metrics: data size is under 512 MB with room to spare. Atlas counts the *logical* data size; the on-disk "storage size" can lag behind after deletes, that is normal.
- [ ] Atlas metrics -> network: outbound transfer per week no longer grows with every file view (files are served from R2 now).
- [ ] Cloudflare R2 dashboard: object count equals the number of file versions, and storage roughly equals the "total size" the dry run reported.
- [ ] In the app: as admin upload, view, download and delete a file; as an employee open your own file; confirm another employee's file is refused (403).
- [ ] `UserSessions` collection (if it exists in Atlas) is unused by the code; drop it to remove its 2 indexes.

## 5. Rolling back

- Before `--purge`: nothing in MongoDB was removed, so reverting the code (`git checkout`) returns you to the old behaviour with all data intact.
- After `--purge`: R2 is the primary copy and `backups\EmployeeFiles\` is the second. Keep that folder somewhere safe until you are confident.
