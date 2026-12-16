-- Social Impact records can use a Google Drive URL; uploaded receipts are PDFs only.
-- Keep the existing private bucket and all other storage configuration unchanged.
update storage.buckets
set allowed_mime_types = array['application/pdf']
where id = 'social-impact-receipts';
