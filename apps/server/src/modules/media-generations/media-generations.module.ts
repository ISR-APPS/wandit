/**
 * Feature module of the video director (VideoDirectorService).
 * McpConnectorsModule imports it for the Higgsfield video prompts.
 * It lists PaidOwnerRepository itself, because BillingModule does not export it.
 */
import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../infrastructure/database/database.module";
import { PaidOwnerRepository } from "../billing/infrastructure/persistence/paid-owner.repository";
import { MeteringModule } from "../metering/metering.module";
import { VideoDirectorService } from "./application/services/video-director";

@Module({
	exports: [VideoDirectorService],
	// DatabaseModule gives DATABASE to PaidOwnerRepository.
	imports: [DatabaseModule, MeteringModule],
	// PaidOwnerRepository: a pool that is not a paid owner runs only the standard models.
	providers: [PaidOwnerRepository, VideoDirectorService],
})
export class MediaGenerationsModule {}
