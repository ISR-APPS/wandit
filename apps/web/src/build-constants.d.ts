/**
 * Types of the build-time constants of the web app. `define` in
 * vite.config.ts and vitest.config.ts sets each value. Vite writes the
 * literal value into the code, so the bundler drops the dead branch.
 */

/**
 * True in the Vercel production build (wandit.dev), false in staging,
 * PR previews, and local dev. True drops staging-only UI such as the
 * chat cost footer and context token counts from the production bundle.
 */
declare const __IS_PRODUCTION_BUILD__: boolean;
