/**
 * Provides the shared Postgres Drizzle client to Nest modules.
 * AppModule imports it; it calls `createDb` from `@wandit/db` and closes the pool on shutdown.
 */
import {
	Inject,
	Module,
	type OnModuleDestroy,
	type Provider,
} from "@nestjs/common";
import { createDb } from "@wandit/db";

import { DATABASE, type Database } from "./database.constants";

const databaseProvider: Provider<Database> = {
	provide: DATABASE,
	useFactory: createDb,
};

/** Nest module that provides `DATABASE` and drains its Postgres pool on shutdown. */
@Module({
	exports: [DATABASE],
	providers: [databaseProvider],
})
export class DatabaseModule implements OnModuleDestroy {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	async onModuleDestroy(): Promise<void> {
		await this.db.$client.end();
	}
}
