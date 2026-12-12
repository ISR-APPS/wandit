/**
 * Types of the admin projects feature: project detail, versions, and vendor infrastructure.
 * The services, the hooks, and the components of this feature import them from @wandit/contracts through this file.
 */
import type {
	AdminProjectAsset,
	AdminProjectDetail,
	AdminProjectDomain,
	AdminProjectInfrastructure,
	AdminProjectLeadScrapeExports,
	AdminProjectLeads,
	AdminProjectMarketingAsset,
	AdminProjectMetadata,
	AdminProjectOwner,
	AdminProjectSheetsIntegration,
	AdminProjectVersionHtmlResponse,
	AdminProjectVersionListItem,
	AdminProjectVersionsQuery,
	AdminProjectVersionsResponse,
	AdminProjectWebsite,
	Lead,
	LeadScrapeAttempt,
} from "@wandit/contracts";

export type {
	AdminProjectAsset,
	AdminProjectDetail,
	AdminProjectDomain,
	AdminProjectInfrastructure,
	AdminProjectLeadScrapeExports,
	AdminProjectLeads,
	AdminProjectMarketingAsset,
	AdminProjectMetadata,
	AdminProjectOwner,
	AdminProjectSheetsIntegration,
	AdminProjectVersionHtmlResponse,
	AdminProjectVersionListItem,
	AdminProjectVersionsQuery,
	AdminProjectVersionsResponse,
	AdminProjectWebsite,
	Lead,
	LeadScrapeAttempt,
};

export type ListAdminProjectVersionsParams = AdminProjectVersionsQuery & {
	projectId: string;
};
