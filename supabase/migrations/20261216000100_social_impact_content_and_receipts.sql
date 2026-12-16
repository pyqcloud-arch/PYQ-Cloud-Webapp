-- Social Impact content is stored in the existing app_settings table.
-- Donation receipts are kept private and served through short-lived signed URLs.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'social-impact-receipts',
  'social-impact-receipts',
  false,
  4194304,
  array['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

insert into public.app_settings (key, value)
values (
  'social_impact',
  '{
    "instagramUrl": "",
    "sections": {
      "howItWorks": {"title": "How it works", "body": "A portion of app’s revenue goes towards funding the education of underprivileged children."},
      "transparency": {"title": "100% Transparent", "body": "We are committed to publish every transaction and donation receipt on our website."},
      "partners": {"title": "Partner Organizations", "body": "We donate only to government-registered NGOs and Orphanages."}
    },
    "founder": {
      "title": "Note from the Founder",
      "body": "As UPSC aspirants, we all dream of serving the nation someday. But service doesn’t have to wait. For you, it’s simply subscribing to the app and practicing PYQs. Behind the scenes, a portion of our revenue helps fund the education of those who cannot afford it. Please visit our Instagram profile for more information.",
      "signoff": "With love and care,",
      "name": "Vimanyu Chaturvedi."
    },
    "donations": []
  }'::jsonb
)
on conflict (key) do nothing;
