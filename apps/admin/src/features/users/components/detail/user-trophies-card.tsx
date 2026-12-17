/**
 * Read-only card with the stored trophies of one user: id, rarity now, stored points, unlock time, seen.
 * The user detail page renders it. It loads its data with useUserTrophiesQuery.
 * The card has no action: an admin cannot grant or revoke a trophy.
 */
import { TROPHIES, type TrophyRarity } from "@wandit/contracts";

import { Badge } from "@/components/ui/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { useUserTrophiesQuery } from "@/features/users/api/users.queries";
import {
	formatAdminDateTime,
	formatWholeNumber,
} from "@/features/users/lib/formatters";

// Rarity in the catalog of this build. A stored id that the catalog dropped has no entry.
const RARITY_BY_TROPHY_ID = new Map<string, TrophyRarity>(
	TROPHIES.map((trophy) => [trophy.id, trophy.rarity]),
);

type UserTrophiesCardProps = {
	/** Id of the user row. The card loads the trophies itself. */
	userId: string;
};

/** Shows the points total, the level, and one row per stored trophy, newest first. */
export function UserTrophiesCard({ userId }: UserTrophiesCardProps) {
	const trophiesQuery = useUserTrophiesQuery(userId);
	const stored = trophiesQuery.data;
	const summary = stored
		? `${formatWholeNumber(stored.points)} points · level ${stored.level.index} (${stored.level.id}) · ${formatWholeNumber(stored.trophies.length)} trophies`
		: "Stored unlocks of this user. Points never give credits.";

	return (
		<Card className="shadow-none">
			<CardHeader>
				<CardTitle>Trophies</CardTitle>
				<CardDescription>{summary}</CardDescription>
			</CardHeader>
			<CardContent>
				{trophiesQuery.isPending ? (
					<div className="flex flex-col gap-2">
						<Skeleton className="h-8 w-full" />
						<Skeleton className="h-8 w-full" />
						<Skeleton className="h-8 w-full" />
					</div>
				) : trophiesQuery.isError ? (
					<p role="alert" className="text-destructive text-sm">
						Could not load the trophies of this user.
					</p>
				) : trophiesQuery.data.trophies.length === 0 ? (
					<p className="text-muted-foreground text-sm">No trophy yet.</p>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Trophy</TableHead>
								<TableHead>Rarity now</TableHead>
								<TableHead className="text-right">Points</TableHead>
								<TableHead>Unlocked</TableHead>
								<TableHead>Seen</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{trophiesQuery.data.trophies.map((trophy) => {
								const rarity = RARITY_BY_TROPHY_ID.get(trophy.trophyId);

								return (
									<TableRow key={trophy.trophyId}>
										<TableCell className="font-mono text-xs">
											{trophy.trophyId}
										</TableCell>
										<TableCell>
											{rarity ? (
												<Badge variant="outline" className="capitalize">
													{rarity}
												</Badge>
											) : (
												<Badge variant="secondary">Not in catalog</Badge>
											)}
										</TableCell>
										{/* The points stored at the unlock. A later catalog edit does not change them. */}
										<TableCell className="text-right tabular-nums">
											{formatWholeNumber(trophy.points)}
										</TableCell>
										<TableCell className="text-muted-foreground text-sm">
											{formatAdminDateTime(trophy.unlockedAt)}
										</TableCell>
										<TableCell className="text-muted-foreground text-sm">
											{trophy.seenAt ? "Yes" : "No"}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}
