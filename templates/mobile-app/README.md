# Mobile App

Built with [Wandit](https://wandit.dev).

## Stack

Expo, React Native, Expo Router, TanStack Query, HeroUI Native, and Supabase.

## Local development

Requires Node.js 22+, pnpm, and the Expo Go app on iOS or Android.

```sh
pnpm install
pnpm run dev
```

## Environment variables

If the app uses a backend, add these variables to `.env`:

- `EXPO_PUBLIC_SUPABASE_URL`
- `EXPO_PUBLIC_SUPABASE_ANON_KEY`

## Scripts

- `pnpm run dev` — start Metro for iOS, Android, and web
- `pnpm run web` — start Metro and open the web app
- `pnpm run export:web` — export the static web build to `dist/`
- `pnpm run typecheck` — check TypeScript types
- `pnpm run lint` — run Biome checks
