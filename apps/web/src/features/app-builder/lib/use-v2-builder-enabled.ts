/**
 * React hook for the V2 app-builder switch.
 * The dashboard, the landing hero create hook, and the coding agents menu item call it.
 * Reads the public `v2BuilderEnabled` product setting.
 */
import { usePublicSettingsQuery } from "@/features/settings";

/**
 * True when the V2 app builder is open. False while the public settings
 * are still loading or when the Admin product setting is off.
 */
export function useV2BuilderEnabled(): boolean {
	const { data: publicSettings } = usePublicSettingsQuery();

	return publicSettings?.v2BuilderEnabled === true;
}
