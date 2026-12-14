# Vendored browser library

`supabase.js` is `dist/umd/supabase.js` from `@supabase/supabase-js`, unmodified.
It defines the global `supabase` and is served by the relay as `/vendor/supabase.js`.

- Version: 2.120.0 (the `latest` 2.x at the time)
- Tarball: https://registry.npmjs.org/@supabase/supabase-js/-/supabase-js-2.120.0.tgz
- sha256 of `supabase.js`: `41d8bb734a812c41b876a55beb410fe817b5f3910effa2c0cae5199efdd1e474`

To update: `npm pack @supabase/supabase-js@2 --ignore-scripts` in an empty directory,
extract only `package/dist/umd/supabase.js` with `tar`, copy it here, and update this file.
Run nothing from the package.
