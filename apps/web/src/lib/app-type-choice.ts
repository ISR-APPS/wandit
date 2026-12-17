/**
 * The app type a user picks for a new V2 project, and its API values.
 * The prompt box and the dashboard hold the pick, and the V2 create body
 * reads it. Web only: the API has no such value, it gets a target platform
 * and a desktop engine.
 */

import type { DesktopEngine, TargetPlatform } from "@wandit/contracts";

/**
 * The rows of the app type menu: web, mobile, and desktop.
 */
export type AppTypeChoice = TargetPlatform;

/**
 * The create body fields of one pick. Every new desktop app selects the
 * Electron engine; the backend keeps Tauri support for existing projects.
 */
export function toAppTypeTarget(appType: AppTypeChoice): {
	targetPlatform: TargetPlatform;
	desktopEngine?: DesktopEngine;
} {
	if (appType === "desktop") {
		return { targetPlatform: "desktop", desktopEngine: "electron" };
	}
	return { targetPlatform: appType };
}
