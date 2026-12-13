/**
 * TanStack query of the trophies feature. The unlock toaster, the summary card, the trophies page,
 * and the level pill of the credits chip read it. It calls trophies.services.ts.
 * Other features invalidate `trophiesKeys` when an action ends, so the unlock toast shows at once.
 */
import { useQuery } from "@tanstack/react-query";

import { getTrophies } from "./trophies.services";

/** Query keys of this feature. Trophies belong to the user, not to a workspace, so no key holds a workspace id. */
export const trophiesKeys = {
	all: ["trophies"] as const,
	list: () => [...trophiesKeys.all, "list"] as const,
};

// LIMIT: a turn end, a publish, a project create, a top-up, and a mobile or desktop build end refresh this query.
// A lead, a referral, a feedback, a domain, a GitHub link, and a team member show on the next mount or after 2 minutes.
// Upgrade: invalidate trophiesKeys at these actions too.
const TROPHIES_STALE_TIME_MS = 2 * 60_000;

/** The trophies of the signed-in user. The answer is the same in every workspace. */
export function useTrophiesQuery(
	options: {
		/** "always" reads again on each mount, for the views whose job is to show the newest state. */
		refetchOnMount?: "always";
	} = {},
) {
	return useQuery({
		queryKey: trophiesKeys.list(),
		queryFn: getTrophies,
		staleTime: TROPHIES_STALE_TIME_MS,
		refetchOnMount: options.refetchOnMount,
	});
}
