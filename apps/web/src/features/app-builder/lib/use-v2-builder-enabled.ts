/**
 * React hook for the V2 app-builder switch.
 * The dashboard, the landing hero create hook, and the coding agents menu item call it.
 * Reads the build flag and the public `v2BuilderEnabled` product setting.
 */
import { usePublicSettingsQuery } from "@/features/settings";

/**
 * True when the V2 app builder is open. False while the public settings
 * are still loading, or in a build without V2 (the Vercel production build).
 */
export function useV2BuilderEnabled(): boolean {
	const { data: publicSettings } = usePublicSettingsQuery();

	// Product rule: V2 is open on staging only. The production build has no V2 code to open.
	if (!__V2_BUILDER_IN_BUILD__) {
		return false;
	}
	return publicSettings?.v2BuilderEnabled === true;
}
