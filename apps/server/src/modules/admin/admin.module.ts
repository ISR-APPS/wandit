/**
 * Nest module for the admin dashboard API under /api/v1/admin.
 * It registers the admin controllers, services, and repositories.
 * AppModule imports it. AdminSecurityModule gives the guard and view grants.
 */
import { Module } from "@nestjs/common";
import { Sentry } from "@wandit/observability/nestjs";

import { DatabaseModule } from "../../infrastructure/database/database.module";
import { AuditEventsService } from "../app-builder/application/services/audit-events.service";
import { AuditEventsRepository } from "../app-builder/infrastructure/persistence/audit-events.repository";
import { DesktopBuildsRepository } from "../app-builder/infrastructure/persistence/desktop-builds.repository";
import { BillingWebhookEventsRepository } from "../billing/infrastructure/persistence/billing-webhook-events.repository";
import { PaidOwnerRepository } from "../billing/infrastructure/persistence/paid-owner.repository";
import { StarterPassesRepository } from "../billing/infrastructure/persistence/starter-passes.repository";
import { TriggerBillingWebhookDispatcherService } from "../billing/infrastructure/trigger/trigger-billing-webhook-dispatcher.service";
import { CreditsModule } from "../credits/credits.module";
import { DomainsModule } from "../domains/domains.module";
import { LeadScrapesModule } from "../lead-scrapes/lead-scrapes.module";
import { LeadsModule } from "../leads/leads.module";
import { MarketingAssetsModule } from "../marketing-assets/marketing-assets.module";
import { PagesModule } from "../pages/pages.module";
import { ProjectAssetsModule } from "../project-assets/project-assets.module";
import { SitesModule } from "../sites/sites.module";
import { AdminSecurityModule } from "./admin-security.module";
import { AdminAnalyticsService } from "./application/services/admin-analytics.service";
import { AdminConversationsService } from "./application/services/admin-conversations.service";
import { AdminCostsService } from "./application/services/admin-costs.service";
import { AdminCreditGrantsService } from "./application/services/admin-credit-grants.service";
import { AdminOrganizationsService } from "./application/services/admin-organizations.service";
import { AdminPagePreviewService } from "./application/services/admin-page-preview.service";
import { AdminProjectsService } from "./application/services/admin-projects.service";
import { AdminPublicationsService } from "./application/services/admin-publications.service";
import { AdminStatsService } from "./application/services/admin-stats.service";
import { AdminUsageService } from "./application/services/admin-usage.service";
import { AdminUsersService } from "./application/services/admin-users.service";
import { AdminWebhookReplayService } from "./application/services/admin-webhook-replay.service";
import {
	DESKTOP_RELEASE_OBJECTS,
	PublicationSuspensionService,
	r2DesktopReleaseObjects,
} from "./application/services/publication-suspension.service";
import { AdminRepository } from "./infrastructure/persistence/admin.repository";
import { AdminAnalyticsRepository } from "./infrastructure/persistence/admin-analytics.repository";
import { AdminAuditRepository } from "./infrastructure/persistence/admin-audit.repository";
import { AdminConversationsRepository } from "./infrastructure/persistence/admin-conversations.repository";
import { AdminCostsRepository } from "./infrastructure/persistence/admin-costs.repository";
import { AdminCreditGrantsRepository } from "./infrastructure/persistence/admin-credit-grants.repository";
import { AdminFunnelContactsRepository } from "./infrastructure/persistence/admin-funnel-contacts.repository";
import { AdminOrganizationsRepository } from "./infrastructure/persistence/admin-organizations.repository";
import { AdminOverviewRepository } from "./infrastructure/persistence/admin-overview.repository";
import { AdminUsageRepository } from "./infrastructure/persistence/admin-usage.repository";
import { AdminAnalyticsController } from "./presentation/http/controllers/admin-analytics.controller";
import { AdminConversationsController } from "./presentation/http/controllers/admin-conversations.controller";
import { AdminCostsController } from "./presentation/http/controllers/admin-costs.controller";
import { AdminCreditGrantsController } from "./presentation/http/controllers/admin-credit-grants.controller";
import { AdminMeController } from "./presentation/http/controllers/admin-me.controller";
import { AdminOrganizationsController } from "./presentation/http/controllers/admin-organizations.controller";
import { AdminProjectsController } from "./presentation/http/controllers/admin-projects.controller";
import { AdminPublicationsController } from "./presentation/http/controllers/admin-publications.controller";
import { AdminStatsController } from "./presentation/http/controllers/admin-stats.controller";
import { AdminUsageController } from "./presentation/http/controllers/admin-usage.controller";
import { AdminUsersController } from "./presentation/http/controllers/admin-users.controller";
import { AdminWebhooksController } from "./presentation/http/controllers/admin-webhooks.controller";

@Module({
	controllers: [
		AdminAnalyticsController,
		AdminConversationsController,
		AdminCostsController,
		AdminCreditGrantsController,
		AdminMeController,
		AdminOrganizationsController,
		AdminProjectsController,
		AdminPublicationsController,
		AdminUsersController,
		AdminStatsController,
		AdminUsageController,
		AdminWebhooksController,
	],
	imports: [
		AdminSecurityModule,
		CreditsModule,
		DatabaseModule,
		DomainsModule,
		LeadScrapesModule,
		LeadsModule,
		MarketingAssetsModule,
		PagesModule,
		ProjectAssetsModule,
		SitesModule,
	],
	providers: [
		AdminAuditRepository,
		AdminAnalyticsRepository,
		AdminAnalyticsService,
		AdminConversationsRepository,
		AdminConversationsService,
		AdminCostsRepository,
		AdminCostsService,
		AdminCreditGrantsRepository,
		AdminCreditGrantsService,
		AdminFunnelContactsRepository,
		AdminOrganizationsRepository,
		AdminOrganizationsService,
		AdminOverviewRepository,
		AdminPagePreviewService,
		AdminRepository,
		AdminProjectsService,
		AdminPublicationsService,
		AdminStatsService,
		AdminUsageRepository,
		AdminUsageService,
		AdminUsersService,
		AdminWebhookReplayService,
		AuditEventsRepository,
		// AppBuilderModule loads only with V2_BUILDER_ENABLED, so the suspend
		// switch builds its own audit writer, with the same factory.
		{
			provide: AuditEventsService,
			useFactory: (repository: AuditEventsRepository) =>
				new AuditEventsService(repository, Sentry.logger),
			inject: [AuditEventsRepository],
		},
		BillingWebhookEventsRepository,
		// The suspend switch withdraws the desktop release: it clears the
		// current build and every installer key, then deletes `desktop/<id>/`
		// on R2. AppBuilderModule may not load, so this module registers the
		// repository itself.
		DesktopBuildsRepository,
		{ provide: DESKTOP_RELEASE_OBJECTS, useValue: r2DesktopReleaseObjects },
		// The organization detail shows the paid state of the pool. BillingModule does not export it.
		PaidOwnerRepository,
		PublicationSuspensionService,
		// The user and organization routes read, grant, and revoke the Starter pass. It needs only DATABASE.
		StarterPassesRepository,
		TriggerBillingWebhookDispatcherService,
	],
})
export class AdminModule {}
