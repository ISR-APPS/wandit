# Web App

Built with [Wandit](https://wandit.dev).

## Stack

React 19, TanStack Start, TanStack Router, TanStack Query, Tailwind CSS, Cloudflare Workers, and Supabase.

## Local development

Requires Node.js 22+ and pnpm.

```sh
pnpm install
pnpm run dev
```

## Environment variables

If the app uses a backend, add these variables to `.env`:

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`

## Scripts

- `pnpm run dev` — start the local dev server on port 5173
- `pnpm run build` — create the production build in `dist/`
- `pnpm run typecheck` — check TypeScript types
- `pnpm run lint` — run Biome checks
