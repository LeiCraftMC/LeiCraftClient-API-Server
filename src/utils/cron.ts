import type { CronJob as BunCronJob } from "bun";
import { MaintenanceTasks } from "../api/utils/maintenance";
import { CatalogRanking } from "../api/utils/ranking";
import { ReleaseHandler } from "../api/utils/releases";
import { Logger } from "./logger";

class CronJob {
	private _job: BunCronJob | null = null;

	constructor(
		private readonly cronExpression: string,
		private readonly callback: () => Promise<void>,
	) {}

	start() {
		// A rejected Bun.cron callback ends the process, so a failing run is logged instead.
		this._job = Bun.cron(this.cronExpression, async () => {
			try {
				await this.callback();
			} catch (err) {
				Logger.error(`Cron job "${this.cronExpression}" failed:`, err);
			}
		});
	}

	async stop() {
		if (this._job) {
			await this._job.stop();
		}
	}
}

export class CronJobHandler {
	private static jobs: CronJob[] = [];
	private static initialized: boolean = false;

	static async init() {
		if (this.initialized) return;
		this.initialized = true;

		this.jobs.push(
			// expired login states, handshake challenges, link codes and sessions
			new CronJob("*/15 * * * *", async () => {
				await MaintenanceTasks.cleanupExpiredRows();
			}),

			// uploads nothing references any more (after a grace period)
			new CronJob("17 * * * *", async () => {
				await MaintenanceTasks.cleanupOrphanAssets();
			}),

			// likes, wearers, saves and followers → recommendation and trending scores
			new CronJob("*/10 * * * *", async () => {
				await CatalogRanking.recompute();
			}),

			// releases waiting for their GitLab build (and their Modrinth publish) — also picks
			// up work again after a restart, since pending releases live in the DB
			new CronJob("* * * * *", async () => {
				await ReleaseHandler.syncPending();
			}),
		);
	}

	static async startAll() {
		if (!this.initialized) {
			await this.init();
		}
		for (const job of this.jobs) {
			job.start();
		}

		// fresh scores right after a deploy (new columns start at 0) instead of up to 10 minutes later
		CatalogRanking.recompute().catch((err) => {
			Logger.error("Initial ranking recompute failed:", err);
		});
	}

	static async stopAll() {
		for (const job of this.jobs) {
			await job.stop();
		}
	}
}
